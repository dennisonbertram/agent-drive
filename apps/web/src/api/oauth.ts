import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import type { PoolClient } from 'pg';
import { unwrapFileKey } from '../../../../packages/agent-drive/src/crypto.ts';
import { getPool, withTransaction } from '../db/client';
import { billingOrigin } from '../billing/policy';
import { enforceKeyRateLimit, enforceWriteBudget, lockBillingAccount } from '../billing/ledger';
import { ApiError } from './errors';
import { jsonBody, objectBody, stringField, uuid } from './validation';

// Remote MCP over OAuth 2.1 (docs/remote-mcp.md): dynamic client registration, the authorization
// code grant with PKCE S256, and server-side escrow of the drive keys the owner connects.

export class OAuthError extends Error {
  constructor(
    readonly oauthCode: string,
    readonly description?: string,
    readonly status = 400,
  ) {
    super(oauthCode);
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const CODE_TTL_SECONDS = 600;
const REGISTRATIONS_PER_HOUR = 20;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const TOKEN_SCOPES = ['read', 'write', 'delete', 'share'];
const DRIVE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/u;
// Schemes a browser would run or read in its own context; never a redirect target.
const BLOCKED_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'about:',
  'filesystem:',
  'view-source:',
  'ws:',
  'wss:',
  'ftp:',
]);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The escrow secret, or null when remote MCP is switched off (every endpoint then 404s). */
export function mcpSecret() {
  const secret = process.env.AGENT_DRIVE_MCP_SECRET;
  return secret && secret.length >= 32 ? secret : null;
}

function requireSecret() {
  const secret = mcpSecret();
  if (!secret) throw new ApiError('not_found', 'Endpoint not found.');
  return secret;
}

export const mcpResource = (origin: string) => `${origin}/mcp`;

// ---- Drive key escrow (docs/crypto.md, "Remote MCP key escrow") ----
// v1 (legacy, read-only): wrapped under the server secret alone, one row per drive in
// mcp_drive_keys. v2: wrapped under the server secret AND a credential only the client holds
// (its access token, its authorization code, or its recovery code), so the stored rows and the
// secret alone cannot open it.

export type KeyLock = { kind: 'token' | 'code' | 'recovery'; credential: string };

function escrowKey(secret: string, lock?: KeyLock) {
  return Buffer.from(
    lock
      ? hkdfSync('sha256', lock.credential, secret, `agent-drive:mcp-${lock.kind}-kek:v2`, 32)
      : hkdfSync('sha256', secret, 'agent-drive-mcp-escrow', 'agent-drive:mcp-escrow-kek:v1', 32),
  );
}

const escrowAad = (accountId: string, driveId: string, lock?: KeyLock) =>
  Buffer.from(
    lock
      ? `agent-drive:mcp-drive-key:v2:${lock.kind}:${accountId}:${driveId}`
      : `agent-drive:mcp-drive-key:v1:${accountId}:${driveId}`,
    'utf8',
  );

function driveKeyBytes(driveKey: string) {
  const bytes = Buffer.from(driveKey, 'base64url');
  if (
    !DRIVE_KEY_PATTERN.test(driveKey) ||
    bytes.length !== 32 ||
    bytes.toString('base64url') !== driveKey
  )
    throw new ApiError('validation_error', 'driveKey must be a 43-character base64url drive key.');
  return bytes;
}

/** base64url(version || iv(12) || ciphertext(32) || tag(16)), 61 bytes; version 2 when locked. */
export function wrapDriveKey(
  driveKey: string,
  accountId: string,
  driveId: string,
  secret: string,
  lock?: KeyLock,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', escrowKey(secret, lock), iv);
  cipher.setAAD(escrowAad(accountId, driveId, lock));
  const body = Buffer.concat([cipher.update(driveKeyBytes(driveKey)), cipher.final()]);
  return Buffer.concat([Buffer.from([lock ? 2 : 1]), iv, body, cipher.getAuthTag()]).toString(
    'base64url',
  );
}

export function unwrapDriveKey(
  wrapped: string,
  accountId: string,
  driveId: string,
  secret: string,
  lock?: KeyLock,
) {
  const bytes = Buffer.from(wrapped, 'base64url');
  if (bytes.length !== 61 || bytes[0] !== (lock ? 2 : 1)) throw new Error('Invalid escrow record.');
  const decipher = createDecipheriv('aes-256-gcm', escrowKey(secret, lock), bytes.subarray(1, 13));
  decipher.setAAD(escrowAad(accountId, driveId, lock));
  decipher.setAuthTag(bytes.subarray(45));
  return Buffer.concat([decipher.update(bytes.subarray(13, 45)), decipher.final()]).toString(
    'base64url',
  );
}

/**
 * The agent's recovery code for a drive: derived from the drive key and a stored random salt, so
 * an open connection can show the same code again but the stored rows and secret cannot make it.
 */
export function recoveryCode(driveKey: string, accountId: string, driveId: string, salt: string) {
  const mac = createHmac('sha256', driveKeyBytes(driveKey))
    .update(`agent-drive:mcp-recovery-code:v1:${accountId}:${driveId}:${salt}`)
    .digest('base64url');
  return `adr_${mac}`;
}

/**
 * Deletes legacy v1 rows (openable with the secret alone) once the drive's connections have
 * upgraded: at least one live OAuth key for the drive has its own wrap, no live OAuth key lacks
 * one, and no pending authorization code lacks one. A drive whose connections are all revoked
 * keeps its row (owner decision). One statement, so a concurrent token exchange is seen either
 * as its pending code or as its new key, never as neither.
 */
export async function deleteSpentLegacyKeys(driveId?: string) {
  const result = await getPool().query(
    `DELETE FROM mcp_drive_keys k
      WHERE ($1::uuid IS NULL OR k.drive_id = $1)
        AND EXISTS (
          SELECT 1 FROM api_keys a
           WHERE a.account_id = k.account_id AND k.drive_id = ANY(a.drive_ids)
             AND a.oauth_client_id IS NOT NULL AND a.revoked_at IS NULL
             AND a.mcp_wrapped IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM api_keys a
           WHERE a.account_id = k.account_id AND k.drive_id = ANY(a.drive_ids)
             AND a.oauth_client_id IS NOT NULL AND a.revoked_at IS NULL AND a.mcp_wrapped IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM oauth_codes c
           WHERE c.drive_id = k.drive_id AND c.consumed_at IS NULL
             AND c.expires_at > now() AND c.mcp_wrapped IS NULL)`,
    [driveId ?? null],
  );
  return result.rowCount ?? 0;
}

// ---- Metadata (RFC 9728, RFC 8414) ----

export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResource(origin),
    authorization_servers: [origin],
    scopes_supported: ['drive'],
    bearer_methods_supported: ['header'],
    resource_name: 'Agent Drive',
    resource_documentation: `${origin}/docs/remote-mcp`,
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['drive'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${origin}/docs/remote-mcp`,
  };
}

// ---- Redirect URIs ----

/** Returns the URI if it is an acceptable redirect target, else null. */
export function validRedirectUri(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH)
    return null;
  if (/[\u0000- \u007f-\u009f#\\]/u.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  const scheme = url.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme)) return null;
  if (scheme === 'https:') return url.hostname ? value : null;
  if (scheme === 'http:') return LOOPBACK.has(url.hostname) ? value : null;
  // Private-use scheme (RFC 8252 section 7.1), e.g. cursor://anysphere.cursor-mcp/oauth/callback.
  return /^[a-z][a-z0-9+.-]*:$/u.test(scheme) ? value : null;
}

function redirectTarget(uri: string) {
  const url = new URL(uri);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : `${url.protocol}//`;
}

function redirectWith(uri: string, params: Record<string, string | null>) {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(name, value);
  return url.toString();
}

// ---- Registration (RFC 7591) ----

export async function registerClient(body: Record<string, unknown>, ip: string) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_REDIRECT_URIS)
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must list 1 to 10 URIs.');
  const redirectUris = uris.map((value) => {
    const valid = validRedirectUri(value);
    if (!valid) throw new OAuthError('invalid_redirect_uri', 'A redirect URI is not allowed.');
    return valid;
  });
  let clientName = 'MCP client';
  if (body.client_name !== undefined) {
    if (
      typeof body.client_name !== 'string' ||
      !body.client_name.trim() ||
      body.client_name.length > 64 ||
      // Control characters, and format characters such as bidi overrides that disguise the name.
      /[\p{Cc}\p{Cf}]/u.test(body.client_name) ||
      body.client_name.trim().startsWith('__')
    )
      throw new OAuthError('invalid_client_metadata', 'client_name is invalid.');
    clientName = body.client_name.trim();
  }
  for (const [name, required] of [
    ['grant_types', 'authorization_code'],
    ['response_types', 'code'],
  ] as const) {
    const value = body[name];
    if (value !== undefined && (!Array.isArray(value) || !value.includes(required)))
      throw new OAuthError('invalid_client_metadata', `${name} must include ${required}.`);
  }
  const ipHash = sha256(ip);
  const row = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `oauth-register:${ipHash}`,
    ]);
    const recent = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oauth_clients
        WHERE ip_hash = $1 AND created_at > now() - interval '1 hour'`,
      [ipHash],
    );
    if (recent.rows[0]!.n >= REGISTRATIONS_PER_HOUR)
      throw new OAuthError('slow_down', undefined, 429);
    return (
      await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO oauth_clients (client_name, redirect_uris, ip_hash)
         VALUES ($1, $2::text[], $3) RETURNING id, created_at`,
        [clientName, redirectUris, ipHash],
      )
    ).rows[0]!;
  });
  return {
    client_id: row.id,
    client_id_issued_at: Math.floor(row.created_at.getTime() / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ['authorization_code'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

// ---- Authorization request (validated for the consent page and again on approve) ----

const REQUEST_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'resource',
  'scope',
];

function resourceMatches(value: string, origin: string) {
  const want = mcpResource(origin);
  return value === want || value === `${want}/`;
}

type AuthorizationRequest = {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
};

async function authorizationRequest(
  params: Record<string, unknown>,
  origin: string,
): Promise<AuthorizationRequest> {
  const text = (name: string, max: number, required = false) => {
    const value = params[name];
    if (value === undefined || value === '') {
      if (required) throw new ApiError('validation_error', `${name} is required.`);
      return undefined;
    }
    return stringField(params, name, { max });
  };
  const clientId = uuid(text('client_id', 64, true), 'client_id');
  const found = await getPool().query<{ client_name: string; redirect_uris: string[] }>(
    'SELECT client_name, redirect_uris FROM oauth_clients WHERE id = $1',
    [clientId],
  );
  const client = found.rows[0];
  if (!client) throw new ApiError('validation_error', 'The client is not registered.');
  const redirectUri = text('redirect_uri', MAX_REDIRECT_URI_LENGTH, true)!;
  if (!client.redirect_uris.includes(redirectUri))
    throw new ApiError('validation_error', 'redirect_uri is not registered for this client.');
  if (params.response_type !== 'code')
    throw new ApiError('validation_error', 'response_type must be code.');
  if (params.code_challenge_method !== 'S256')
    throw new ApiError('validation_error', 'code_challenge_method must be S256.');
  const codeChallenge = text('code_challenge', 43, true)!;
  if (!CHALLENGE_PATTERN.test(codeChallenge))
    throw new ApiError('validation_error', 'code_challenge must be a base64url SHA-256 digest.');
  const resource = text('resource', 2048);
  if (resource !== undefined && !resourceMatches(resource, origin))
    throw new ApiError('validation_error', 'resource must be this server’s /mcp endpoint.');
  // Any requested scope gets the one grant this server makes (one drive, read/write/delete/share).
  text('scope', 1024);
  const state = text('state', 1024) ?? null;
  return { clientId, clientName: client.client_name, redirectUri, codeChallenge, state };
}

function queryParams(url: URL) {
  const params: Record<string, string> = {};
  for (const name of REQUEST_PARAMS) {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) throw new ApiError('validation_error', `${name} is repeated.`);
    if (values.length === 1) params[name] = values[0]!;
  }
  return params;
}

// ---- Approval ----

/** Rejects a key that cannot open the newest drive-key-wrapped file key in the drive. */
async function assertKeyOpensDrive(client: PoolClient, driveId: string, driveKey: string) {
  const sample = await client.query<{ wrapped_key: string }>(
    `SELECT wrapped_key FROM versions
      WHERE drive_id = $1 AND length(wrapped_key) = 82
      ORDER BY created_at DESC LIMIT 1`,
    [driveId],
  );
  const wrapped = sample.rows[0]?.wrapped_key;
  if (!wrapped) return; // ponytail: an empty drive cannot be checked; the page verifies too.
  try {
    await unwrapFileKey(wrapped, driveKey);
  } catch {
    throw new ApiError('validation_error', 'The drive key does not open this drive.');
  }
}

type ApprovalInput = { driveId?: string; newDriveName?: string; driveKey?: string };

async function approve(
  client: PoolClient,
  accountId: string,
  request: AuthorizationRequest,
  input: ApprovalInput,
  origin: string,
  secret: string,
) {
  await lockBillingAccount(client, accountId);
  let drive: { id: string; name: string };
  // The key this connection gets, or undefined: it starts locked and the assistant unlocks it.
  let driveKey = input.driveKey;
  if (input.newDriveName !== undefined) {
    if (!driveKey) throw new ApiError('validation_error', 'driveKey is required for a new drive.');
    const exists = await client.query('SELECT 1 FROM drives WHERE account_id = $1 AND name = $2', [
      accountId,
      input.newDriveName,
    ]);
    if (exists.rowCount) throw new ApiError('conflict', 'A drive with this name already exists.');
    await enforceWriteBudget(client, accountId, { drives: 1n });
    drive = (
      await client.query<{ id: string; name: string }>(
        'INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id, name',
        [accountId, input.newDriveName],
      )
    ).rows[0]!;
  } else {
    const found = await client.query<{
      id: string;
      name: string;
      wrapped: string | null;
      recoverable: boolean;
    }>(
      `SELECT d.id, d.name, k.wrapped,
              EXISTS (SELECT 1 FROM mcp_recovery_keys r WHERE r.drive_id = d.id) AS recoverable
         FROM drives d
         LEFT JOIN mcp_drive_keys k ON k.drive_id = d.id AND k.account_id = d.account_id
        WHERE d.id = $1 AND d.account_id = $2 AND d.deleting_at IS NULL AND NOT d.agent_only
        FOR UPDATE OF d`,
      [input.driveId, accountId],
    );
    const row = found.rows[0];
    if (!row) throw new ApiError('not_found', 'Drive not found.');
    drive = { id: row.id, name: row.name };
    const legacy = row.wrapped ? unwrapDriveKey(row.wrapped, accountId, row.id, secret) : null;
    if (driveKey !== undefined) {
      // A different key is a mistake the person should see, not a second key for one drive.
      if (legacy !== null && driveKey !== legacy)
        throw new ApiError('conflict', 'This drive is already connected with a different key.');
      await assertKeyOpensDrive(client, row.id, driveKey);
    } else if (legacy !== null) driveKey = legacy;
    else if (!row.recoverable)
      throw new ApiError('validation_error', 'driveKey is required to connect this drive.');
  }
  const agentId = (
    await client.query<{ id: string }>(
      `INSERT INTO agents (account_id, name) VALUES ($1, $2)
       ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [accountId, request.clientName],
    )
  ).rows[0]!.id;
  const code = randomBytes(32).toString('base64url');
  await client.query(
    `INSERT INTO oauth_codes
       (code_hash, client_id, account_id, agent_id, drive_id, redirect_uri, code_challenge,
        expires_at, mcp_wrapped)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8), $9)`,
    [
      sha256(code),
      request.clientId,
      accountId,
      agentId,
      drive.id,
      request.redirectUri,
      request.codeChallenge,
      CODE_TTL_SECONDS,
      driveKey
        ? wrapDriveKey(driveKey, accountId, drive.id, secret, { kind: 'code', credential: code })
        : null,
    ],
  );
  return {
    redirectUrl: redirectWith(request.redirectUri, { code, state: request.state, iss: origin }),
    driveId: drive.id,
    driveName: drive.name,
  };
}

function approvalInput(body: Record<string, unknown>): ApprovalInput {
  const hasDrive = body.driveId !== undefined;
  const hasName = body.newDriveName !== undefined;
  if (hasDrive === hasName)
    throw new ApiError('validation_error', 'Send exactly one of driveId or newDriveName.');
  const input: ApprovalInput = {};
  if (hasDrive)
    input.driveId = uuid(typeof body.driveId === 'string' ? body.driveId : undefined, 'driveId');
  if (hasName)
    input.newDriveName = stringField(body, 'newDriveName', { required: true, max: 128 })!;
  if (body.driveKey !== undefined) {
    if (typeof body.driveKey !== 'string')
      throw new ApiError('validation_error', 'driveKey must be a string.');
    driveKeyBytes(body.driveKey);
    input.driveKey = body.driveKey;
  }
  return input;
}

const reply = (data: unknown) => Response.json(data, { headers: { 'Cache-Control': 'no-store' } });

/** Console routes /api/console/oauth/{request,approve}; the caller already authenticated the user. */
export async function consoleOAuthEndpoint(
  request: Request,
  accountId: string,
  parts: string[],
  url: URL,
): Promise<Response | undefined> {
  if (parts[0] !== 'oauth') return undefined;
  const secret = requireSecret();
  const origin = billingOrigin();
  if (parts.length === 2 && parts[1] === 'request' && request.method === 'GET') {
    const authz = await authorizationRequest(queryParams(url), origin);
    const drives = await getPool().query<{
      id: string;
      name: string;
      enabled: boolean;
      legacy: boolean;
    }>(
      `SELECT id, name, legacy OR recoverable AS enabled, legacy FROM (
         SELECT d.id, d.name,
                EXISTS (SELECT 1 FROM mcp_drive_keys k WHERE k.drive_id = d.id) AS legacy,
                EXISTS (SELECT 1 FROM mcp_recovery_keys r WHERE r.drive_id = d.id) AS recoverable
           FROM drives d
          WHERE d.account_id = $1 AND d.deleting_at IS NULL AND NOT d.agent_only) listed
        ORDER BY name, id`,
      [accountId],
    );
    return reply({
      clientName: authz.clientName,
      redirectTarget: redirectTarget(authz.redirectUri),
      denyUrl: redirectWith(authz.redirectUri, {
        error: 'access_denied',
        state: authz.state,
        iss: origin,
      }),
      drives: drives.rows,
    });
  }
  if (parts.length === 2 && parts[1] === 'approve' && request.method === 'POST') {
    const body = await jsonBody(request);
    const params = objectBody(body.params);
    const authz = await authorizationRequest(
      Object.fromEntries(REQUEST_PARAMS.map((name) => [name, params[name]])),
      origin,
    );
    const input = approvalInput(body);
    return reply(
      await withTransaction((client) => approve(client, accountId, authz, input, origin, secret)),
    );
  }
  throw new ApiError('not_found', 'Endpoint not found.');
}

// ---- Token exchange (grant_type=authorization_code) ----

function tokenField(body: Record<string, unknown>, name: string, max: number) {
  const value = body[name];
  if (typeof value !== 'string' || !value || value.length > max)
    throw new OAuthError('invalid_request', `${name} is missing or invalid.`);
  return value;
}

export async function exchangeAuthorizationCode(body: Record<string, unknown>, origin: string) {
  const secret = requireSecret();
  const code = tokenField(body, 'code', 256);
  const clientId = tokenField(body, 'client_id', 64).toLowerCase();
  const redirectUri = tokenField(body, 'redirect_uri', MAX_REDIRECT_URI_LENGTH);
  const verifier = tokenField(body, 'code_verifier', 128);
  if (!VERIFIER_PATTERN.test(verifier))
    throw new OAuthError('invalid_request', 'code_verifier is invalid.');
  const resource = body.resource;
  if (
    resource !== undefined &&
    (typeof resource !== 'string' || !resourceMatches(resource, origin))
  )
    throw new OAuthError('invalid_target');
  const codeHash = sha256(code);
  // A code's account and agent never change, so this unlocked read is safe to lock by.
  const owner = await getPool().query<{ account_id: string; agent_id: string }>(
    'SELECT account_id, agent_id FROM oauth_codes WHERE code_hash = $1',
    [codeHash],
  );
  const accountId = owner.rows[0]?.account_id;
  if (!accountId) throw new OAuthError('invalid_grant');
  const outcome = await withTransaction(async (client) => {
    // Lock order is account, agent, then code row, as in device.ts. agents.revoke takes the agent
    // lock before it cancels codes, so a revoke either lands first (the code is refused below) or
    // waits until this key exists and revokes it. approve locks the account, then the agent.
    try {
      await lockBillingAccount(client, accountId);
    } catch (error) {
      if (error instanceof ApiError) return new OAuthError('invalid_grant');
      throw error;
    }
    await client.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [owner.rows[0]!.agent_id]);
    const found = await client.query(
      `SELECT c.*, oc.client_name
         FROM oauth_codes c JOIN oauth_clients oc ON oc.id = c.client_id
        WHERE c.code_hash = $1 FOR UPDATE OF c`,
      [codeHash],
    );
    const row = found.rows[0];
    if (!row) return new OAuthError('invalid_grant');
    if (row.consumed_at) {
      // A replayed code: revoke what it issued (RFC 6749 section 4.1.2), then refuse.
      // The revocation commits with this transaction; the attributable failure
      // receipt is written best-effort afterwards so a receipt failure can never
      // roll the security revocation back. Only the replay that actually revokes
      // a still-live key earns a receipt, so later replays add nothing.
      if (row.api_key_id) {
        const revoked = await client.query(
          'UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
          [row.api_key_id],
        );
        if (revoked.rowCount === 1)
          return {
            replayReceipt: {
              apiKeyId: row.api_key_id as string,
              agentId: row.agent_id as string,
            },
          };
      }
      return new OAuthError('invalid_grant');
    }
    // One attempt per code: any failure below still burns it, and its key wrap goes with it.
    await client.query(
      'UPDATE oauth_codes SET consumed_at = now(), mcp_wrapped = NULL WHERE code_hash = $1',
      [codeHash],
    );
    // Lock the legacy row first, then judge expiry by the clock after that lock. The legacy
    // cleanup counts this code as pending only until it expires, so either the cleanup saw it
    // pending (and the row is still here), or it deleted the row before the code expired by
    // this clock (and the code is refused below). Never a token that silently lost its key.
    const legacyRow = await client.query<{ wrapped: string }>(
      'SELECT wrapped FROM mcp_drive_keys WHERE drive_id = $1 AND account_id = $2 FOR SHARE',
      [row.drive_id, accountId],
    );
    const expired = await client.query<{ expired: boolean }>(
      'SELECT $1::timestamptz <= clock_timestamp() AS expired',
      [row.expires_at],
    );
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    if (
      expired.rows[0]!.expired ||
      row.client_id !== clientId ||
      row.redirect_uri !== redirectUri ||
      row.code_challenge !== challenge
    )
      return new OAuthError('invalid_grant');
    const live = await client.query(
      `SELECT 1 FROM drives d
         JOIN agents g ON g.id = $3 AND g.account_id = d.account_id
        WHERE d.id = $1 AND d.account_id = $2 AND d.deleting_at IS NULL`,
      [row.drive_id, accountId, row.agent_id],
    );
    if (!live.rowCount) return new OAuthError('invalid_grant');
    // Rewrap the code's key under the token. A code approved before key locking has no wrap and
    // uses the legacy row; with neither, the connection starts locked.
    const legacy = legacyRow.rows[0]?.wrapped;
    const driveKey = row.mcp_wrapped
      ? unwrapDriveKey(row.mcp_wrapped, accountId, row.drive_id, secret, {
          kind: 'code',
          credential: code,
        })
      : legacy
        ? unwrapDriveKey(legacy, accountId, row.drive_id, secret)
        : undefined;
    const token = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    const key = await client.query<{ id: string }>(
      `INSERT INTO api_keys
         (account_id, agent_id, label, token_hash, drive_ids, scopes, oauth_client_id, mcp_wrapped)
       VALUES ($1, $2, $3, $4, ARRAY[$5]::uuid[], $6::text[], $7, $8) RETURNING id`,
      [
        accountId,
        row.agent_id,
        `${row.client_name} (remote MCP)`.slice(0, 128),
        sha256(token),
        row.drive_id,
        TOKEN_SCOPES,
        row.client_id,
        driveKey
          ? wrapDriveKey(driveKey, accountId, row.drive_id, secret, {
              kind: 'token',
              credential: token,
            })
          : null,
      ],
    );
    await client.query('UPDATE oauth_codes SET api_key_id = $2 WHERE code_hash = $1', [
      codeHash,
      key.rows[0]!.id,
    ]);
    await client.query(
      `INSERT INTO audit_events (api_key_id, account_id, agent_id, action, outcome, http_status)
       VALUES ($1, $2, $3, 'oauth.token', 'success', 200)`,
      [key.rows[0]!.id, accountId, row.agent_id],
    );
    return { access_token: token, token_type: 'Bearer', scope: 'drive' };
  });
  if (outcome instanceof OAuthError) throw outcome;
  if ('replayReceipt' in outcome) {
    // Best-effort durable receipt for the bounded replay failure; the key
    // revocation already committed in the transaction above.
    try {
      await getPool().query(
        `INSERT INTO audit_events
          (api_key_id, account_id, agent_id, action, outcome, error_code, http_status)
         VALUES ($1, $2, $3, 'oauth.token', 'failure', 'invalid_grant', 400)`,
        [outcome.replayReceipt.apiKeyId, accountId, outcome.replayReceipt.agentId],
      );
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'oauth.receipt_failed',
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
    }
    throw new OAuthError('invalid_grant');
  }
  return outcome;
}

// ---- /mcp bearer authentication and key unlocking ----

export type McpCaller = {
  token: string;
  keyId: string;
  accountId: string;
  agentId: string;
  driveId: string;
  /** Undefined while the connection is locked. */
  driveKey: string | undefined;
};

/** Only unrevoked keys issued by this OAuth flow (oauth_client_id set) are accepted at /mcp. */
export async function authenticateMcp(request: Request): Promise<McpCaller | null> {
  const secret = mcpSecret();
  const header = request.headers.get('authorization');
  if (!secret || !header?.startsWith('Bearer ') || header.length <= 7 || header.length > 512)
    return null;
  const token = header.slice(7);
  const found = await getPool().query<{
    id: string;
    account_id: string;
    agent_id: string;
    drive_ids: string[];
    mcp_wrapped: string | null;
  }>(
    `SELECT k.id, k.account_id, k.agent_id, k.drive_ids, k.mcp_wrapped FROM api_keys k
       JOIN accounts a ON a.id = k.account_id AND a.deleting_at IS NULL
      WHERE k.token_hash = $1 AND k.revoked_at IS NULL AND k.oauth_client_id IS NOT NULL`,
    [sha256(token)],
  );
  const row = found.rows[0];
  const driveId = row?.drive_ids[0];
  if (!row || !driveId) return null;
  const caller = {
    token,
    keyId: row.id,
    accountId: row.account_id,
    agentId: row.agent_id,
    driveId,
  };
  if (row.mcp_wrapped)
    return {
      ...caller,
      driveKey: unwrapDriveKey(row.mcp_wrapped, row.account_id, driveId, secret, {
        kind: 'token',
        credential: token,
      }),
    };
  // A connection made before key locking: lock the legacy key to this token, then drop the
  // legacy row if no other connection still needs it.
  const legacy = await getPool().query<{ wrapped: string }>(
    'SELECT wrapped FROM mcp_drive_keys WHERE drive_id = $1 AND account_id = $2',
    [driveId, row.account_id],
  );
  const wrapped = legacy.rows[0]?.wrapped;
  if (!wrapped) return { ...caller, driveKey: undefined };
  const driveKey = unwrapDriveKey(wrapped, row.account_id, driveId, secret);
  await lockToToken(caller, driveKey, secret);
  await deleteSpentLegacyKeys(driveId);
  return { ...caller, driveKey };
}

async function lockToToken(caller: Omit<McpCaller, 'driveKey'>, driveKey: string, secret: string) {
  await getPool().query(
    `UPDATE api_keys SET mcp_wrapped = $2
      WHERE id = $1 AND revoked_at IS NULL AND mcp_wrapped IS NULL`,
    [
      caller.keyId,
      wrapDriveKey(driveKey, caller.accountId, caller.driveId, secret, {
        kind: 'token',
        credential: caller.token,
      }),
    ],
  );
}

/** Opens a locked connection with a recovery code issued for the same account and drive. */
export async function unlockWithRecoveryCode(caller: McpCaller, code: string) {
  const secret = requireSecret();
  if (caller.driveKey) return true;
  if (!/^adr_[A-Za-z0-9_-]{43}$/u.test(code)) return false;
  const rows = await getPool().query<{ wrapped: string }>(
    `SELECT wrapped FROM mcp_recovery_keys
      WHERE drive_id = $1 AND account_id = $2 ORDER BY created_at DESC LIMIT 50`,
    [caller.driveId, caller.accountId],
  );
  for (const { wrapped } of rows.rows) {
    let driveKey: string;
    try {
      driveKey = unwrapDriveKey(wrapped, caller.accountId, caller.driveId, secret, {
        kind: 'recovery',
        credential: code,
      });
    } catch {
      continue;
    }
    await lockToToken(caller, driveKey, secret);
    return true;
  }
  return false;
}

/**
 * The raw drive key, for the hosted recovery_kit tool. null while locked; 'denied' unless the
 * key has exactly the scopes an OAuth connection gets, no write-path limit, and only this drive.
 * Counts against the key's rate limit like any API call. Records that a kit was exported, never
 * the key.
 */
export async function recoveryKitFor(caller: McpCaller) {
  await enforceKeyRateLimit(caller.keyId);
  const key = caller.driveKey;
  if (!key) return null;
  const found = await getPool().query<{ name: string }>(
    `SELECT d.name FROM api_keys k
       JOIN drives d ON d.id = $2 AND d.account_id = k.account_id AND d.deleting_at IS NULL
      WHERE k.id = $1 AND k.revoked_at IS NULL AND k.drive_ids = ARRAY[$2]::uuid[]
        AND k.scopes @> $3::text[] AND k.scopes <@ $3::text[] AND cardinality(k.write_paths) = 0`,
    [caller.keyId, caller.driveId, TOKEN_SCOPES],
  );
  const driveName = found.rows[0]?.name;
  if (driveName === undefined) return 'denied' as const;
  await getPool().query(
    `INSERT INTO audit_events (api_key_id, account_id, agent_id, action, outcome, http_status)
     VALUES ($1, $2, $3, 'mcp.recovery_kit', 'success', 200)`,
    [caller.keyId, caller.accountId, caller.agentId],
  );
  return { driveName, driveId: caller.driveId, key };
}

/**
 * This agent's recovery code for the open drive. The first call stores a wrap under it; later
 * calls return the same code, so nothing (a second connection, an injected prompt) can replace
 * or invalidate a code the assistant already saved. Revoking the agent deletes it.
 */
export async function issueRecoveryCode(caller: McpCaller) {
  const secret = requireSecret();
  const driveKey = caller.driveKey;
  if (!driveKey) return null;
  const salt = randomBytes(16).toString('base64url');
  const code = recoveryCode(driveKey, caller.accountId, caller.driveId, salt);
  await getPool().query(
    // Share locks wait out a concurrent drive deletion or key revoke, which then removes the row.
    `INSERT INTO mcp_recovery_keys (drive_id, account_id, agent_id, salt, wrapped)
     SELECT $1, $2, $3, $4, $5 FROM drives d
       JOIN api_keys k ON k.id = $6 AND k.revoked_at IS NULL
      WHERE d.id = $1 AND d.account_id = $2 AND d.deleting_at IS NULL FOR SHARE
     ON CONFLICT (drive_id, agent_id) DO NOTHING`,
    [
      caller.driveId,
      caller.accountId,
      caller.agentId,
      salt,
      wrapDriveKey(driveKey, caller.accountId, caller.driveId, secret, {
        kind: 'recovery',
        credential: code,
      }),
      caller.keyId,
    ],
  );
  const stored = await getPool().query<{ salt: string }>(
    'SELECT salt FROM mcp_recovery_keys WHERE drive_id = $1 AND agent_id = $2',
    [caller.driveId, caller.agentId],
  );
  const kept = stored.rows[0]?.salt;
  return kept ? recoveryCode(driveKey, caller.accountId, caller.driveId, kept) : null;
}
