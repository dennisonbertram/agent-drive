import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  normalizeVerificationCode,
  verificationCode,
} from '../../../../packages/agent-drive/src/verification.ts';
import { getPool, withTransaction } from '../db/client';
import { billingOrigin } from '../billing/policy';
import { enforceWriteBudget, lockBillingAccount } from '../billing/ledger';
import { ApiError } from './errors';
import { hitRateWindow } from './rate-window';
import { exchangeAuthorizationCode, mcpSecret, OAuthError, registerClient } from './oauth';
import {
  addressBudget,
  assertDelegation,
  canonicalPath,
  jsonBody,
  objectBody,
  readBoundedBodyBytes,
  sealedSlotField,
  secureTransportAllowed,
  stringField,
  trustedClientAddress,
  uuid,
  writePaths,
  CONSOLE_AGENT_NAME,
  hasDisguisingCharacters,
  isReservedAgentName,
  RESERVED_AGENT_NAME_MESSAGE,
} from './validation';

// RFC 8628 device authorization for agent login. Contract: docs/agent-login.md section 2.

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_PATTERN = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/u;
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{87}$/u;
const EXPIRES_IN_SECONDS = 600;
const STARTS_PER_HOUR = 20;
const USER_SCOPES = new Set(['read', 'write', 'delete', 'share', 'delegate']);
const DEFAULT_SCOPES = ['read', 'write', 'delete', 'share'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_KNOWN_DRIVES = 20;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const noStore = { 'Cache-Control': 'no-store' };
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: noStore });
// Browser-based MCP clients call register and token cross-origin. No cookies are read, so `*` is safe.
export const OAUTH_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '600',
};

// The CLI's current key, if valid and unrevoked (same lookup as handler.ts authenticate). An
// invalid key is ignored; the token is never logged or stored.
async function previousKeyId(request: Request) {
  const value = request.headers.get('authorization');
  if (!value?.startsWith('Bearer ') || value.length <= 7) return null;
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT k.id FROM api_keys k
       JOIN accounts a ON a.id = k.account_id AND a.deleting_at IS NULL
      WHERE k.token_hash = $1 AND k.revoked_at IS NULL`,
    [sha256(value.slice(7))],
  );
  return rows[0]?.id ?? null;
}

export function generateUserCode() {
  const pick = () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!;
  return `${Array.from({ length: 4 }, pick).join('')}-${Array.from({ length: 4 }, pick).join('')}`;
}

type StartInput = {
  clientName: string;
  machine: string | null;
  publicKey: string;
  knownDriveIds?: string[];
  previousApiKeyId?: string | null;
};

export async function startDeviceAuthorization(
  input: StartInput,
  context: { ip: string; origin: string },
  newUserCode: () => string = generateUserCode,
) {
  const ipHash = sha256(context.ip);
  const deviceCode = randomBytes(32).toString('base64url');
  const userCode = await withTransaction(async (client) => {
    // Serialize starts per IP (rate limit) and globally (user code uniqueness among live rows).
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `device-start:${ipHash}`,
    ]);
    const recent = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM device_authorizations
        WHERE ip_hash = $1 AND created_at > now() - interval '1 hour'`,
      [ipHash],
    );
    if (recent.rows[0]!.n >= addressBudget(context.ip, STARTS_PER_HOUR))
      throw new OAuthError('slow_down', undefined, 429);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      'device-user-code',
    ]);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = newUserCode();
      const taken = await client.query(
        'SELECT 1 FROM device_authorizations WHERE user_code = $1 AND expires_at > now()',
        [candidate],
      );
      if (taken.rowCount) continue;
      await client.query(
        `INSERT INTO device_authorizations
           (device_code_hash, user_code, client_name, machine, public_key, ip_hash, expires_at,
            requested_drive_ids, previous_api_key_id)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), $8::uuid[], $9)`,
        [
          sha256(deviceCode),
          candidate,
          input.clientName,
          input.machine,
          input.publicKey,
          ipHash,
          EXPIRES_IN_SECONDS,
          input.knownDriveIds ?? [],
          input.previousApiKeyId ?? null,
        ],
      );
      return candidate;
    }
    throw new ApiError('internal_error', 'A user code could not be allocated.');
  });
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${context.origin}/connect`,
    verification_uri_complete: `${context.origin}/connect?code=${userCode}`,
    expires_in: EXPIRES_IN_SECONDS,
    interval: 5,
  };
}

type OfferRow = {
  id: string;
  api_key_id: string;
  account_id: string;
  drive_id: string;
  scopes: string[];
  write_paths: string[];
  sealed_key: Record<string, unknown>;
  revision: number;
};

// The offering key must still be unrevoked, in the same account, and still allow exactly what it
// offered (delegate, the drive, the scopes, the write paths). Locks the key row; callers hold the
// account, agent and request locks first.
async function offeringKeyAllows(client: Queryable, offer: OfferRow) {
  const { rows } = await client.query<{
    drive_ids: string[];
    scopes: string[];
    write_paths: string[];
  }>(
    `SELECT drive_ids, scopes, write_paths FROM api_keys
      WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL FOR UPDATE`,
    [offer.api_key_id, offer.account_id],
  );
  const key = rows[0];
  if (!key) return false;
  try {
    assertDelegation(
      { driveIds: key.drive_ids, scopes: key.scopes, writePaths: key.write_paths },
      { driveIds: [offer.drive_id], scopes: offer.scopes, writePaths: offer.write_paths },
    );
    return true;
  } catch {
    return false;
  }
}

type Issued = {
  body: Record<string, unknown>;
  accountId: string;
  agentId: string;
};

async function exchangeDeviceCode(deviceCode: string, origin: string): Promise<Issued> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await withTransaction(
      async (client): Promise<Issued | OAuthError | 'retry'> => {
        // Lock order is account, agent, then request row. agents.revoke and approval take the agent
        // lock before touching requests, so a revoke either lands first (the request is denied) or
        // waits until this key exists and revokes it.
        const owner = await client.query(
          'SELECT account_id, agent_id FROM device_authorizations WHERE device_code_hash = $1',
          [sha256(deviceCode)],
        );
        const lockedAccountId = owner.rows[0]?.account_id ?? null;
        if (lockedAccountId) {
          try {
            await lockBillingAccount(client, lockedAccountId);
          } catch (error) {
            if (error instanceof ApiError) return new OAuthError('invalid_grant');
            throw error;
          }
          await client.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [
            owner.rows[0].agent_id,
          ]);
        }
        const found = await client.query(
          `SELECT *,
                  (last_polled_at IS NOT NULL
                     AND last_polled_at + make_interval(secs => interval_seconds) > now()) AS too_fast
             FROM device_authorizations WHERE device_code_hash = $1 FOR UPDATE`,
          [sha256(deviceCode)],
        );
        const row = found.rows[0];
        if (!row || row.status === 'consumed') return new OAuthError('invalid_grant');
        if (row.account_id && !lockedAccountId) {
          // Approved concurrently between the unlocked owner lookup and FOR UPDATE; retry so
          // account and agent locks are acquired in canonical order before minting a key.
          return 'retry';
        }
        // Judge expiry by the wall clock after the lock waits, in a separate query: a
        // FOR UPDATE select computes its columns before it waits for the row lock.
        const expiry = await client.query<{ expired: boolean }>(
          'SELECT $1::timestamptz <= clock_timestamp() AS expired',
          [row.expires_at],
        );
        if (expiry.rows[0]!.expired) return new OAuthError('expired_token');
        if (row.too_fast) {
          await client.query(
            `UPDATE device_authorizations
                SET interval_seconds = interval_seconds + 5, last_polled_at = now() WHERE id = $1`,
            [row.id],
          );
          return new OAuthError('slow_down');
        }
        await client.query(
          'UPDATE device_authorizations SET last_polled_at = now() WHERE id = $1',
          [row.id],
        );
        if (row.status === 'pending') return new OAuthError('authorization_pending');
        if (row.status === 'denied') return new OAuthError('access_denied');

        const agent = await client.query(
          `SELECT g.name FROM agents g JOIN accounts a ON a.id = g.account_id AND a.deleting_at IS NULL
            WHERE g.id = $1 AND g.account_id = $2`,
          [row.agent_id, row.account_id],
        );
        if (!agent.rows[0]) return new OAuthError('invalid_grant');
        // A request approved before reserved names were refused must not yield a console key.
        if (agent.rows[0].name === CONSOLE_AGENT_NAME) {
          await client.query("UPDATE device_authorizations SET status = 'denied' WHERE id = $1", [
            row.id,
          ]);
          return new OAuthError(
            'access_denied',
            'This agent name is reserved; run agent-drive login again with another --name.',
          );
        }
        const drives = await client.query(
          `SELECT id FROM drives WHERE account_id = $1 AND deleting_at IS NULL AND id = ANY($2::uuid[])`,
          [row.account_id, row.drive_ids],
        );
        const driveIds = drives.rows.map((drive) => drive.id as string);
        // Sealed keys are returned only for the live drive_ids actually issued; a
        // drive that started deleting after approval must not leak its sealed key —
        // the CLI requires sealed_drive_keys to be a strict subset of drive_ids.
        // The stored map key is the exact AAD identity the agent sealed under, so
        // only an exact match to the canonical drive id may be re-emitted: a
        // case variant binds the ciphertext to a different AAD and can never
        // unseal under the canonical id. Rows persisted before key
        // canonicalization or hand-edited may hold such entries; each emitted
        // value is also revalidated, and bad stored state must fail closed
        // rather than issue an unusable token.
        const approvedSealed = (row.sealed_drive_keys ?? {}) as Record<string, unknown>;
        const storedKeyVariants = new Set(
          Object.keys(approvedSealed).map((key) => key.toLowerCase()),
        );
        const denyStoredSeal = async () => {
          await client.query("UPDATE device_authorizations SET status = 'denied' WHERE id = $1", [
            row.id,
          ]);
          return new OAuthError(
            'access_denied',
            'The stored sealed key is invalid; run agent-drive login again.',
          );
        };
        const liveSealedKeys: Record<string, unknown> = {};
        for (const id of driveIds) {
          const stored = approvedSealed[id];
          if (stored === undefined) {
            if (storedKeyVariants.has(id)) return denyStoredSeal();
            continue;
          }
          try {
            liveSealedKeys[id] = sealedSlotField(stored);
          } catch {
            return denyStoredSeal();
          }
        }
        const label = row.machine ? `${row.client_name} on ${row.machine}` : row.client_name;
        // An approved offer is revalidated against the key that made it, which may have been revoked
        // or narrowed since approval. Nothing is issued then.
        if (row.approved_from_offer) {
          const offered = row.approved_offer_id
            ? await client.query<OfferRow>('SELECT * FROM device_offers WHERE id = $1', [
                row.approved_offer_id,
              ])
            : { rows: [] };
          // A missing offer or key row counts as withdrawn.
          if (!offered.rows[0] || !(await offeringKeyAllows(client, offered.rows[0]))) {
            await client.query("UPDATE device_authorizations SET status = 'denied' WHERE id = $1", [
              row.id,
            ]);
            return new OAuthError(
              'access_denied',
              'The offer was withdrawn; run agent-drive login again.',
            );
          }
        }
        // A reconnect replaces exactly the key the CLI proved it held, if it is this agent's. Lock
        // order: account, agent, request, then this key (handler.ts key revoke locks only the key row).
        // Re-check it here: it may have been revoked, or used by another approved request, since approval.
        if (row.previous_api_key_id) {
          const previous = await client.query(
            `SELECT 1 FROM api_keys
              WHERE id = $1 AND account_id = $2 AND agent_id = $3 AND revoked_at IS NULL FOR UPDATE`,
            [row.previous_api_key_id, row.account_id, row.agent_id],
          );
          // That key lock can wait: judge expiry again before revoking or minting anything.
          const expiredNow = await client.query<{ expired: boolean }>(
            'SELECT $1::timestamptz <= clock_timestamp() AS expired',
            [row.expires_at],
          );
          if (expiredNow.rows[0]!.expired) return new OAuthError('expired_token');
          if (!previous.rowCount && !row.new_drive_id) {
            await client.query("UPDATE device_authorizations SET status = 'denied' WHERE id = $1", [
              row.id,
            ]);
            return new OAuthError(
              'access_denied',
              'The previous key was revoked; run agent-drive login again.',
            );
          }
          if (previous.rowCount) {
            const revoked = await client.query(
              'UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
              [row.previous_api_key_id],
            );
            if (revoked.rowCount !== 1) throw new Error('Previous key revocation did not apply.');
          }
        }
        const token = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
        const key = await client.query(
          `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, write_paths)
           VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7::text[]) RETURNING id`,
          [
            row.account_id,
            row.agent_id,
            label,
            sha256(token),
            driveIds,
            row.scopes,
            row.write_paths,
          ],
        );
        await client.query(
          `UPDATE device_authorizations
              SET status = 'consumed', consumed_at = now(), api_key_id = $2 WHERE id = $1`,
          [row.id, key.rows[0].id],
        );
        // Same transaction as the key: if this insert fails, nothing commits and the client retries.
        await client.query(
          `INSERT INTO audit_events (account_id, agent_id, action, outcome, http_status)
           VALUES ($1, $2, 'device.token', 'success', 200)`,
          [row.account_id, row.agent_id],
        );
        return {
          accountId: row.account_id,
          agentId: row.agent_id,
          body: {
            access_token: token,
            token_type: 'Bearer',
            scope: (row.scopes as string[]).join(' '),
            write_paths: row.write_paths,
            api_url: `${origin}/api`,
            account_id: row.account_id,
            agent_id: row.agent_id,
            agent_name: agent.rows[0].name,
            drive_ids: driveIds,
            new_drive_id: driveIds.includes(row.new_drive_id) ? row.new_drive_id : null,
            sealed_drive_keys: liveSealedKeys,
          },
        };
      },
    );
    if (outcome === 'retry') continue;
    if (outcome instanceof OAuthError) throw outcome;
    return outcome;
  }
  throw new OAuthError('slow_down', undefined, 429);
}

async function publicBody(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get('content-type') ?? '';
  if (!type.includes('application/x-www-form-urlencoded')) {
    try {
      return await jsonBody(request);
    } catch (error) {
      throw new OAuthError('invalid_request', error instanceof Error ? error.message : undefined);
    }
  }
  let text: string;
  try {
    const bytes = await readBoundedBodyBytes(
      request,
      'The body is too large.',
      'The request body could not be read.',
    );
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new OAuthError(
      'invalid_request',
      error instanceof Error ? error.message : 'The request body could not be read.',
    );
  }
  const params = new URLSearchParams(text);
  const body: Record<string, unknown> = Object.fromEntries(params);
  if (params.has('known_drive_ids')) body.known_drive_ids = params.getAll('known_drive_ids');
  return body;
}

// Array, or comma-separated string (form fields). At most 20 distinct UUIDs.
function knownDriveIds(value: unknown): string[] {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  const ids = items.flatMap((item) => {
    if (typeof item !== 'string')
      throw new OAuthError('invalid_request', 'known_drive_ids is invalid.');
    return item
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  });
  if (ids.some((id) => !UUID_PATTERN.test(id)))
    throw new OAuthError('invalid_request', 'known_drive_ids must be UUIDs.');
  const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
  if (unique.length > MAX_KNOWN_DRIVES)
    throw new OAuthError('invalid_request', 'known_drive_ids may hold at most 20 ids.');
  return unique;
}

function field(body: Record<string, unknown>, name: string, max: number, required: boolean) {
  try {
    return stringField(body, name, { required, max });
  } catch {
    throw new OAuthError('invalid_request', `${name} is missing, too long, or invalid.`);
  }
}

function clientIp(request: Request) {
  return trustedClientAddress(request.headers);
}

async function recordAudit(action: string, status: number, errorCode: string | null) {
  await getPool().query(
    `INSERT INTO audit_events (account_id, agent_id, action, outcome, error_code, http_status)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [null, null, action, status >= 400 ? 'failure' : 'success', errorCode, status],
  );
}

// Unreserved anonymous failures and rate-limit rejections get a safe structured
// log instead of one audit_events row per request. Only action, status, and the
// error code are logged — never tokens, device codes, or request bodies.
function logUnaudited(action: string, status: number, errorCode: string | null) {
  console.warn(
    JSON.stringify({ event: 'oauth.unaudited', action, status, errorCode: errorCode ?? null }),
  );
}

// Per-source-IP burst guard for POST /api/oauth/token, ahead of body parsing so
// malformed or hostile grant floods are refused cheaply. Independent of the
// per-device polling slow_down, which stays inside exchangeDeviceCode. The
// limiter key is a hash of the trusted client address, never the raw header.
async function enforceTokenRateLimit(request: Request) {
  const raw = process.env.OAUTH_TOKEN_REQUESTS_PER_MINUTE ?? '600';
  if (!/^\d{1,5}$/u.test(raw) || Number(raw) < 1 || Number(raw) > 10000)
    throw new OAuthError('server_error', 'The token rate limit is not configured correctly.', 500);
  const ip = clientIp(request);
  if (await hitRateWindow(`oauth-token:${sha256(ip)}`, addressBudget(ip, Number(raw))))
    throw new OAuthError('slow_down', undefined, 429);
}

// CORS preflight for the remote MCP endpoints (register, token); 404 when remote MCP is off.
export function oauthPreflight(request: Request) {
  const endpoint = new URL(request.url).pathname;
  if (!mcpSecret() || !['/api/oauth/register', '/api/oauth/token'].includes(endpoint))
    return new Response(null, { status: 404 });
  return new Response(null, { status: 204, headers: OAUTH_CORS });
}

// Public endpoints under /api/oauth/. Not subject to API-key auth; every call is audited.
export async function handleOAuthRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const endpoint = url.pathname.startsWith('/api/oauth/')
    ? url.pathname.slice('/api/oauth/'.length)
    : '';
  // Remote MCP endpoints exist only when AGENT_DRIVE_MCP_SECRET is set.
  const remote = mcpSecret() !== null;
  let action =
    endpoint === 'device_authorization'
      ? 'device.authorize'
      : endpoint === 'token'
        ? 'device.token'
        : endpoint === 'register' && remote
          ? 'oauth.register'
          : 'unknown';
  let output: Response;
  let errorCode: string | null = null;
  let audited = false;
  try {
    if (!secureTransportAllowed(url.protocol, process.env.NODE_ENV))
      throw new OAuthError('invalid_request', 'HTTPS is required in production.', 403);
    if (action === 'unknown' || request.method !== 'POST')
      throw new OAuthError('invalid_request', 'Endpoint not found.', 404);
    const origin = billingOrigin();
    // The per-IP burst guard runs before the body is parsed or either grant is
    // dispatched; it covers device_code and authorization_code alike.
    if (endpoint === 'token') await enforceTokenRateLimit(request);
    const body = await publicBody(request);
    if (action === 'device.authorize') {
      const publicKey = field(body, 'public_key', 128, true)!;
      if (!PUBLIC_KEY_PATTERN.test(publicKey))
        throw new OAuthError('invalid_request', 'public_key must be a base64url P-256 point.');
      const clientName = field(body, 'client_name', 64, true)!;
      if (!clientName.trim() || hasDisguisingCharacters(clientName))
        throw new OAuthError('invalid_request', 'client_name is invalid.');
      if (isReservedAgentName(clientName))
        throw new OAuthError(
          'invalid_request',
          `client_name is invalid. ${RESERVED_AGENT_NAME_MESSAGE}`,
        );
      output = reply(
        await startDeviceAuthorization(
          {
            clientName,
            machine: field(body, 'machine', 128, false) ?? null,
            publicKey,
            knownDriveIds: knownDriveIds(body.known_drive_ids),
            previousApiKeyId: await previousKeyId(request),
          },
          { ip: clientIp(request), origin },
        ),
      );
    } else if (action === 'oauth.register') {
      output = reply(await registerClient(body, clientIp(request)), 201);
    } else if (body.grant_type === 'authorization_code' && remote) {
      action = 'oauth.token';
      output = reply(await exchangeAuthorizationCode(body, origin));
      audited = true;
    } else {
      if (body.grant_type !== DEVICE_GRANT) throw new OAuthError('unsupported_grant_type');
      const deviceCode = field(body, 'device_code', 256, true)!;
      const issued = await exchangeDeviceCode(deviceCode, origin);
      audited = true;
      output = reply(issued.body);
    }
  } catch (error) {
    const oauth =
      error instanceof OAuthError ? error : new OAuthError('server_error', undefined, 500);
    errorCode = oauth.oauthCode;
    output = reply(
      oauth.description
        ? { error: oauth.oauthCode, error_description: oauth.description }
        : { error: oauth.oauthCode },
      oauth.status,
    );
  }
  // Only successful public issuance (device authorize, client register) earns an
  // audit row here; grant exchanges write their own receipt inside the
  // transaction (`audited`). Anonymous failures and rate-limit rejections are
  // logged instead of persisted — one row per request would be unbounded.
  try {
    if (!audited) {
      if (output.status < 400 && (action === 'device.authorize' || action === 'oauth.register'))
        await recordAudit(action, output.status, errorCode);
      else logUnaudited(action, output.status, errorCode);
    }
  } catch {
    output = reply({ error: 'server_error' }, 500);
  }
  if (remote && (action === 'oauth.register' || endpoint === 'token'))
    for (const [name, value] of Object.entries(OAUTH_CORS)) output.headers.set(name, value);
  return output;
}

// Console endpoints (/api/console/device/...). The caller has already authenticated the Clerk user.

function userCodeFrom(value: string | undefined) {
  const code = value?.toUpperCase() ?? '';
  if (!USER_CODE_PATTERN.test(code)) throw new ApiError('not_found', 'Device request not found.');
  return code;
}

// clock_timestamp(), not now(): the approve transaction can wait on row locks
// past the request's expiry, and the pending check must judge the wall clock
// after the lock is granted, not the transaction's start time.
const pendingRequest = `user_code = $1 AND status = 'pending' AND expires_at > clock_timestamp()`;

const DEFAULTS_KEYS = new Set([
  'delegate',
  'offerRevision',
  'deviceVerification',
  'shownDrives',
  'shownScopes',
  'shownWritePaths',
]);

// What a reconnect may inherit from the previous key. Device-issued keys never hold manage
// (docs/agent-login.md section 2) and delegate is only ever added by the human's explicit tick,
// so both are dropped here; a previous key that held nothing else reconnects with the defaults.
function inheritedScopes(scopes: string[]) {
  const kept = scopes.filter((scope) => scope !== 'manage' && scope !== 'delegate');
  return kept.length ? kept : [...DEFAULT_SCOPES];
}

function approvalInput(body: Record<string, unknown>) {
  // Defaults body: only these keys, so the one-click page can send them. Anything else is explicit.
  const isDefaults = Object.keys(body).every((key) => DEFAULTS_KEYS.has(key));
  if (body.delegate !== undefined && typeof body.delegate !== 'boolean')
    throw new ApiError('validation_error', 'delegate must be true or false.');
  if (
    body.offerRevision !== undefined &&
    (!Number.isSafeInteger(body.offerRevision) || (body.offerRevision as number) < 0)
  )
    throw new ApiError('validation_error', 'offerRevision must be a non-negative integer.');
  // The human-typed commitment to the requesting device's public key. Required on every
  // approval shape; the server recomputes it before anything is granted.
  const deviceVerification =
    typeof body.deviceVerification === 'string'
      ? normalizeVerificationCode(body.deviceVerification)
      : undefined;
  if (!deviceVerification)
    throw new ApiError(
      'validation_error',
      'deviceVerification must be the verification code the agent printed.',
    );
  const delegate = isDefaults && body.delegate === true;
  const driveIds = body.driveIds === undefined ? [] : body.driveIds;
  if (!Array.isArray(driveIds) || driveIds.length > 100)
    throw new ApiError('validation_error', 'driveIds must be an array of UUIDs.');
  const drives = [
    ...new Set(
      driveIds.map((value) => uuid(typeof value === 'string' ? value : undefined, 'driveId')),
    ),
  ];
  const newDriveName =
    body.newDriveName === undefined ? undefined : stringField(body, 'newDriveName', { max: 128 });
  if (
    (body.scopes !== undefined || !isDefaults) &&
    (!Array.isArray(body.scopes) ||
      body.scopes.length === 0 ||
      body.scopes.some((value) => typeof value !== 'string' || !USER_SCOPES.has(value)))
  )
    throw new ApiError(
      'validation_error',
      'scopes must be a non-empty list of read, write, delete, or share.',
    );
  const scopes = isDefaults ? DEFAULT_SCOPES : [...new Set(body.scopes as string[])];
  const paths = writePaths(body);
  const agentId =
    body.agentId === undefined
      ? undefined
      : uuid(typeof body.agentId === 'string' ? body.agentId : undefined, 'agentId');
  const sealed: Record<string, unknown> = {};
  if (body.sealedDriveKeys !== undefined) {
    const submitted = objectBody(body.sealedDriveKeys);
    // The sealed blob binds the exact drive id string as AES-GCM AAD, and
    // Postgres returns drive ids in canonical lowercase form. A noncanonical
    // map key can never unseal under the id the token later emits, so it is
    // rejected here rather than silently stored lowercased — the client must
    // canonicalize the id before it seals.
    const canonicalDrives = new Set(drives.map((id) => id.toLowerCase()));
    for (const [id, value] of Object.entries(submitted)) {
      if (id !== id.toLowerCase() || !canonicalDrives.has(id))
        throw new ApiError(
          'validation_error',
          'sealedDriveKeys must only name canonical lowercase driveIds.',
        );
      if (Object.hasOwn(sealed, id))
        throw new ApiError('validation_error', 'sealedDriveKeys names a drive twice.');
      sealed[id] = sealedSlotField(value);
    }
  }
  // What the page displayed, taken from its GET response, sent with a defaults approval so the
  // server can refuse when what it is about to grant no longer matches. All three together or
  // none; they only ever narrow (force a refusal), never widen the grant.
  const shownPresent =
    body.shownDrives !== undefined ||
    body.shownScopes !== undefined ||
    body.shownWritePaths !== undefined;
  let shown: { drives: string[]; scopes: string[]; writePaths: string[] } | undefined;
  if (shownPresent) {
    if (
      body.shownDrives === undefined ||
      body.shownScopes === undefined ||
      body.shownWritePaths === undefined ||
      !Array.isArray(body.shownDrives) ||
      body.shownDrives.length > 100 ||
      !Array.isArray(body.shownScopes) ||
      body.shownScopes.length === 0 ||
      body.shownScopes.some((value) => typeof value !== 'string' || !USER_SCOPES.has(value)) ||
      !Array.isArray(body.shownWritePaths) ||
      body.shownWritePaths.length > 16
    )
      throw new ApiError(
        'validation_error',
        'shownDrives, shownScopes and shownWritePaths must be sent together and be valid.',
      );
    shown = {
      drives: [
        ...new Set(
          body.shownDrives.map((value) =>
            uuid(typeof value === 'string' ? value : undefined, 'shownDrives'),
          ),
        ),
      ],
      scopes: [...new Set(body.shownScopes as string[])],
      writePaths: [
        ...new Set(body.shownWritePaths.map((item) => canonicalPath(item, 'shownWritePaths'))),
      ],
    };
  }
  return {
    drives,
    newDriveName,
    scopes,
    writePaths: paths,
    agentId,
    sealed,
    isDefaults,
    delegate,
    shown,
    offerRevision: body.offerRevision as number | undefined,
    deviceVerification,
  };
}

type Queryable = Pick<PoolClient, 'query'>;

// Reconnect drives (contract v2.1): requested ids that the previous key holds and that are live
// drives of the approving account. The previous key must be unrevoked, belong to this account,
// and belong to the agent named client_name. Otherwise there are none.
async function reconnectDrives(
  db: Queryable,
  accountId: string,
  row: { client_name: string; previous_api_key_id: string | null; requested_drive_ids: string[] },
) {
  if (!row.previous_api_key_id) return [];
  const { rows } = await db.query<{
    id: string;
    name: string;
    scopes: string[];
    write_paths: string[];
  }>(
    `SELECT d.id, d.name, k.scopes, k.write_paths FROM drives d
       JOIN api_keys k ON k.id = $2 AND k.account_id = $1 AND k.revoked_at IS NULL
                      AND d.id = ANY(k.drive_ids)
       JOIN agents g ON g.id = k.agent_id AND g.account_id = $1 AND g.name = $3
      WHERE d.account_id = $1 AND d.deleting_at IS NULL AND d.id = ANY($4::uuid[])
      ORDER BY d.name, d.id`,
    [accountId, row.previous_api_key_id, row.client_name, row.requested_drive_ids],
  );
  return rows;
}

// The previous key's permissions, when it is valid proof (unrevoked, same account, and the agent
// named client_name). An empty-body approve grants exactly these, whether or not any drive is
// reconnected; only an explicit body can widen them.
async function previousPermissions(
  db: Queryable,
  accountId: string,
  row: { client_name: string; previous_api_key_id: string | null },
) {
  if (!row.previous_api_key_id) return null;
  const { rows } = await db.query<{ scopes: string[]; write_paths: string[] }>(
    `SELECT k.scopes, k.write_paths FROM api_keys k
       JOIN agents g ON g.id = k.agent_id AND g.account_id = $1 AND g.name = $3
      WHERE k.id = $2 AND k.account_id = $1 AND k.revoked_at IS NULL`,
    [accountId, row.previous_api_key_id, row.client_name],
  );
  return rows[0] ?? null;
}

// True when the request names a previous key of this very agent and that key has been revoked
// (or deleted). A key of another agent or account was never reconnect proof, so it is not this.
async function previousKeyRevoked(
  db: Queryable,
  accountId: string,
  row: { client_name: string; previous_api_key_id: string | null },
) {
  if (!row.previous_api_key_id) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM api_keys k
       JOIN agents g ON g.id = k.agent_id AND g.account_id = $1 AND g.name = $2
      WHERE k.id = $3 AND k.account_id = $1 AND k.revoked_at IS NOT NULL`,
    [accountId, row.client_name, row.previous_api_key_id],
  );
  return rows.length > 0;
}

// client_name, then "client_name (machine)", then "client_name 2", "client_name 3", ...
async function freeDriveName(
  client: PoolClient,
  accountId: string,
  row: { client_name: string; machine: string | null },
) {
  const base = row.client_name;
  const candidates = [base, ...(row.machine ? [`${base} (${row.machine})`.slice(0, 128)] : [])];
  const { rows } = await client.query<{ name: string }>(
    'SELECT name FROM drives WHERE account_id = $1 AND name LIKE $2',
    [accountId, `${base.replace(/[\\%_]/gu, '\\$&')}%`],
  );
  const taken = new Set(rows.map((drive) => drive.name));
  for (const name of candidates) if (!taken.has(name)) return name;
  for (let n = 2; ; n += 1) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
}

async function approve(
  client: PoolClient,
  accountId: string,
  code: string,
  input: ReturnType<typeof approvalInput>,
) {
  await lockBillingAccount(client, accountId);
  // Canonical lock order everywhere: billing account -> agent -> request row ->
  // key rows. The agent must be locked before the request row, so the request is
  // first located without a lock for its stable owner fields (client_name,
  // public_key never change while pending), then re-read FOR UPDATE below.
  // The peek fixes the exact candidate id: "newest pending" is re-evaluated
  // under the lock, so a second newest-pending scan could silently approve a
  // different request — and a different identity — than the one whose key the
  // human verified.
  const peek = await client.query(
    `SELECT id, client_name, public_key FROM device_authorizations
      WHERE ${pendingRequest}
      ORDER BY created_at DESC LIMIT 1`,
    [code],
  );
  const candidate = peek.rows[0];
  if (!candidate) throw new ApiError('not_found', 'Device request not found.');
  // Requests stored before reserved names were refused must never become the console's agent.
  if (isReservedAgentName(candidate.client_name))
    throw new ApiError('validation_error', RESERVED_AGENT_NAME_MESSAGE);

  // Recipient binding: the typed code is the human's commitment to the requesting device's
  // public key, carried through the terminal rather than the service. A request whose stored
  // key does not match is not the one the human verified — refuse before granting anything.
  if (input.deviceVerification !== (await verificationCode(candidate.public_key)))
    throw new ApiError(
      'conflict',
      'The verification code does not match this device request; check the code the agent printed.',
    );

  if (input.drives.length) {
    const owned = await client.query(
      `SELECT count(*)::int AS n FROM drives
        WHERE account_id = $1 AND deleting_at IS NULL AND id = ANY($2::uuid[])`,
      [accountId, input.drives],
    );
    if (owned.rows[0].n !== input.drives.length)
      throw new ApiError('not_found', 'One or more drives were not found.');
  }
  let agentId = input.agentId;
  if (agentId) {
    const agent = await client.query(
      'SELECT id, name FROM agents WHERE id = $1 AND account_id = $2 FOR UPDATE',
      [agentId, accountId],
    );
    if (!agent.rows[0]) throw new ApiError('not_found', 'Agent not found.');
    if (agent.rows[0].name === CONSOLE_AGENT_NAME)
      throw new ApiError('validation_error', RESERVED_AGENT_NAME_MESSAGE);
  } else {
    agentId = (
      await client.query(
        `INSERT INTO agents (account_id, name) VALUES ($1, $2)
         ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [accountId, candidate.client_name],
      )
    ).rows[0].id as string;
  }
  // Lock and re-read the exact peeked row: if it was decided or expired since
  // the peek, refuse rather than fall through to a different pending request.
  const found = await client.query(
    `SELECT id, client_name, machine, requested_drive_ids, previous_api_key_id, public_key,
            expires_at
      FROM device_authorizations
      WHERE id = $2 AND ${pendingRequest}
      FOR UPDATE`,
    [code, candidate.id],
  );
  const row = found.rows[0];
  if (!row) throw new ApiError('not_found', 'Device request not found.');
  // The expiry inside the lock qual is evaluated before the row lock is
  // granted; a request that expires while this transaction waits must still be
  // refused, so judge the wall clock again now that the lock is held — the same
  // post-lock clock_timestamp() check the OAuth code path uses.
  const fresh = await client.query<{ expired: boolean }>(
    'SELECT $1::timestamptz <= clock_timestamp() AS expired',
    [row.expires_at],
  );
  if (fresh.rows[0]!.expired) throw new ApiError('not_found', 'Device request not found.');
  let drives = input.drives;
  let newDriveName = input.newDriveName;
  let scopes = input.scopes;
  let paths = input.writePaths;
  let sealed = input.sealed;
  let offerId: string | null = null;
  // What this approval is about to grant must still be what the page displayed. A previous key
  // revoked or narrowed since the page's GET must not turn a reviewed reconnect into a new drive
  // with the default scopes, and an offer must not be swapped for another account's.
  const sameSet = (granted: readonly string[], displayed: readonly string[]) => {
    const left = new Set(granted);
    const right = new Set(displayed);
    return left.size === right.size && [...left].every((value) => right.has(value));
  };
  const previous = await previousPermissions(client, accountId, row);
  // A reconnect whose proven key is gone can never reach the token exchange: that exchange
  // refuses a request that names a revoked previous key and creates no new drive. Refuse here
  // with a message that tells the human what to do instead of reporting a doomed approval.
  const reconnectLost =
    row.previous_api_key_id !== null &&
    !previous &&
    (await previousKeyRevoked(client, accountId, row));
  // The page sends the offer revision it showed (0 when it showed none). A change since then,
  // including an offer that arrived after the page loaded, must be reviewed again. An offer whose
  // drive is being deleted is absent, exactly as the console GET reports it (revision 0).
  const offer = (
    await client.query<OfferRow>(
      `SELECT o.* FROM device_offers o
         JOIN drives d ON d.id = o.drive_id AND d.deleting_at IS NULL
        WHERE o.device_authorization_id = $1 AND o.account_id = $2`,
      [row.id, accountId],
    )
  ).rows[0];
  if ((input.offerRevision ?? 0) !== (offer?.revision ?? 0))
    throw new ApiError('conflict', 'The request changed; reload the page.');
  if (input.isDefaults && offer) {
    if (!(await offeringKeyAllows(client, offer)))
      throw new ApiError(
        'conflict',
        "The offering agent's key no longer allows this; ask it to grant again, or deny.",
      );
    // delegate is never taken from an offer; only the human's tick adds it.
    drives = [offer.drive_id];
    scopes = input.delegate ? [...offer.scopes, 'delegate'] : offer.scopes;
    paths = offer.write_paths;
    // Offers are per (request, account), so two accounts can both hold revision 1. The page
    // sends what it displayed for the offer; a mismatch means the browser is no longer the
    // account whose offer it reviewed, or the offer changed under it.
    if (
      input.shown &&
      (!sameSet(drives, input.shown.drives) ||
        !sameSet(scopes, input.shown.scopes) ||
        !sameSet(paths, input.shown.writePaths))
    )
      throw new ApiError('conflict', 'The request changed; reload the page.');
    // Offers written before the strict validator may hold malformed sealed keys;
    // revalidate at this consumption boundary so bad persisted state fails closed
    // (the transaction rolls back and the request stays pending for a retry).
    sealed = { [offer.drive_id]: sealedSlotField(offer.sealed_key) };
    offerId = offer.id;
  } else if (input.isDefaults) {
    // Defaults (contract v2.1): reconnect with proof, else create one named for the agent.
    // A reconnect keeps the previous key's scopes and write paths; widening needs an explicit body.
    const known = await reconnectDrives(client, accountId, row);
    drives = known.map((drive) => drive.id);
    // delegate is never inherited; only an explicit tick (below) grants it. manage is never
    // inherited either: the device flow must not issue it, even when the previous key held it.
    if (previous)
      ({ scopes, write_paths: paths } = {
        scopes: inheritedScopes(previous.scopes),
        write_paths: previous.write_paths,
      });
    if (input.delegate && !scopes.includes('delegate')) scopes = [...scopes, 'delegate'];
    if (input.shown) {
      if (
        !sameSet(drives, input.shown.drives) ||
        !sameSet(scopes, input.shown.scopes) ||
        !sameSet(paths, input.shown.writePaths)
      )
        throw new ApiError('conflict', 'The request changed; reload the page.');
    } else if (reconnectLost) {
      // A page from before this check sends nothing it displayed. When the request named a
      // previous key of this very agent and that key has since been revoked, the page reviewed a
      // reconnect that no longer exists, so what would be granted was never reviewed: fail
      // closed instead of granting the defaults. A key that was never this agent's (a foreign
      // bearer) showed a fresh first login, and the defaults still apply.
      throw new ApiError('conflict', 'The request changed; reload the page.');
    }
    if (!drives.length) newDriveName = await freeDriveName(client, accountId, row);
  }
  // Explicit bodies (a held drive, or an existing drive with a recovery file) are approved
  // without the defaults comparison, but they cannot survive the exchange when the reconnect
  // proof is gone either. Refuse now rather than show an approval the exchange will deny.
  if (reconnectLost && !newDriveName)
    throw new ApiError(
      'conflict',
      'The previous key was revoked; start the login again from the agent.',
    );
  let newDriveId: string | null = null;
  if (newDriveName) {
    const exists = await client.query('SELECT 1 FROM drives WHERE account_id = $1 AND name = $2', [
      accountId,
      newDriveName,
    ]);
    if (exists.rowCount) throw new ApiError('conflict', 'A drive with this name already exists.');
    await enforceWriteBudget(client, accountId, { drives: 1n });
    newDriveId = (
      await client.query('INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id', [
        accountId,
        newDriveName,
      ])
    ).rows[0].id as string;
  }
  await client.query(
    `UPDATE device_authorizations
        SET status = 'approved', account_id = $2, agent_id = $3, drive_ids = $4::uuid[],
            scopes = $5::text[], new_drive_id = $6, sealed_drive_keys = $7::jsonb,
            write_paths = $8::text[], approved_offer_id = $9, approved_from_offer = $10,
            decided_at = now()
      WHERE id = $1`,
    [
      row.id,
      accountId,
      agentId,
      newDriveId ? [...drives, newDriveId] : drives,
      scopes,
      newDriveId,
      Object.keys(sealed).length ? JSON.stringify(sealed) : null,
      paths,
      offerId,
      offerId !== null,
    ],
  );
  // The receipt describes what was just committed, not what the page showed earlier.
  const ids = newDriveId ? [...drives, newDriveId] : drives;
  const named = await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM drives WHERE account_id = $1 AND id = ANY($2::uuid[]) ORDER BY name, id',
    [accountId, ids],
  );
  return {
    drives: named.rows,
    scopes,
    write_paths: paths,
    created_drive: newDriveId ? (named.rows.find((d) => d.id === newDriveId)?.name ?? null) : null,
  };
}

const CONSOLE_WINDOW = '10 minutes';
const CONSOLE_MAX_ATTEMPTS = 30;
const CONSOLE_MAX_FAILURES = 10;

// Bounds user-code guessing: 30 calls and 10 not-found results per account per 10 minutes.
// Once either is spent, every device call (even for a real code) returns 429 until the window ends.
export async function takeConsoleAttempt(accountId: string) {
  const { rows } = await getPool().query<{ attempts: number; failures: number }>(
    `INSERT INTO device_console_limits (account_id, window_start, attempts, failures)
     VALUES ($1, now(), 1, 0)
     ON CONFLICT (account_id) DO UPDATE SET
       attempts = CASE WHEN device_console_limits.window_start <= now() - interval '${CONSOLE_WINDOW}'
                       THEN 1 ELSE device_console_limits.attempts + 1 END,
       failures = CASE WHEN device_console_limits.window_start <= now() - interval '${CONSOLE_WINDOW}'
                       THEN 0 ELSE device_console_limits.failures END,
       window_start = CASE WHEN device_console_limits.window_start <= now() - interval '${CONSOLE_WINDOW}'
                           THEN now() ELSE device_console_limits.window_start END
     RETURNING attempts, failures`,
    [accountId],
  );
  const { attempts, failures } = rows[0]!;
  if (attempts > CONSOLE_MAX_ATTEMPTS || failures >= CONSOLE_MAX_FAILURES)
    throw new ApiError(
      'rate_limited',
      'Too many device code attempts. Wait 10 minutes and try again.',
    );
}

export async function consoleDeviceEndpoint(
  request: Request,
  accountId: string,
  parts: string[],
): Promise<Response | undefined> {
  if (parts[0] !== 'device' || parts.length < 2 || parts.length > 3) return undefined;
  return budgeted(accountId, () => consoleDeviceAction(request, accountId, parts));
}

// Takes one attempt from the account's budget; a not_found result also counts as a failure.
async function budgeted<T>(accountId: string, action: () => Promise<T>) {
  await takeConsoleAttempt(accountId);
  try {
    return await action();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_found')
      await getPool().query(
        'UPDATE device_console_limits SET failures = failures + 1 WHERE account_id = $1',
        [accountId],
      );
    throw error;
  }
}

type BearerAuth = {
  keyId: string | null;
  accountId: string;
  agentId: string;
  scopes: string[];
  writePaths: string[];
  driveIds: string[];
};

// Bearer routes for an existing agent that holds `delegate` (docs/agent-login.md section 14):
// GET device/:code shows the pending request, POST device/:code/grant records an offer. They share
// the console's attempt and failure budget per account.
export async function bearerDeviceEndpoint(
  request: Request,
  auth: BearerAuth,
  parts: string[],
): Promise<Response | undefined> {
  const read = parts.length === 2 && request.method === 'GET';
  const grant = parts.length === 3 && parts[2] === 'grant' && request.method === 'POST';
  if (parts[0] !== 'device' || !(read || grant) || !auth.keyId) return undefined;
  if (!auth.scopes.includes('delegate'))
    throw new ApiError('permission_denied', 'The API key needs the delegate scope.');
  return budgeted(auth.accountId, async () => {
    const code = userCodeFrom(parts[1]);
    if (read) {
      const found = await getPool().query(
        `SELECT user_code, client_name, machine, created_at, expires_at, public_key
           FROM device_authorizations WHERE ${pendingRequest} ORDER BY created_at DESC LIMIT 1`,
        [code],
      );
      if (!found.rows[0]) throw new ApiError('not_found', 'Device request not found.');
      return reply(found.rows[0]);
    }
    const body = await jsonBody(request);
    const driveId = uuid(typeof body.driveId === 'string' ? body.driveId : undefined, 'driveId');
    if (
      !Array.isArray(body.scopes) ||
      body.scopes.length === 0 ||
      body.scopes.some((value) => typeof value !== 'string' || !USER_SCOPES.has(value))
    )
      throw new ApiError('validation_error', 'scopes must be a non-empty list of valid scopes.');
    const scopes = [...new Set(body.scopes as string[])];
    const paths = writePaths(body);
    const sealedKey = sealedSlotField(body.sealedDriveKey);
    assertDelegation(auth, { driveIds: [driveId], scopes, writePaths: paths });
    const revision = await withTransaction(async (client) => {
      // Canonical lock order is account -> agent -> request -> keys; this path
      // locks the account then the request and touches no agent rows.
      await lockBillingAccount(client, auth.accountId);
      const pending = await client.query(
        `SELECT id FROM device_authorizations WHERE ${pendingRequest}
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [code],
      );
      if (!pending.rows[0]) throw new ApiError('not_found', 'Device request not found.');
      const drive = await client.query(
        'SELECT 1 FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL',
        [driveId, auth.accountId],
      );
      if (!drive.rowCount) throw new ApiError('not_found', 'Drive not found.');
      const offer = await client.query<{ revision: number }>(
        `INSERT INTO device_offers
           (device_authorization_id, account_id, api_key_id, offered_by_agent_id, drive_id,
            scopes, write_paths, sealed_key, revision)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8::jsonb, 1)
         ON CONFLICT (device_authorization_id, account_id) DO UPDATE SET
           api_key_id = EXCLUDED.api_key_id, offered_by_agent_id = EXCLUDED.offered_by_agent_id,
           drive_id = EXCLUDED.drive_id, scopes = EXCLUDED.scopes,
           write_paths = EXCLUDED.write_paths, sealed_key = EXCLUDED.sealed_key,
           revision = device_offers.revision + 1
         RETURNING revision`,
        [
          pending.rows[0].id,
          auth.accountId,
          auth.keyId,
          auth.agentId,
          driveId,
          scopes,
          paths,
          JSON.stringify(sealedKey),
        ],
      );
      return offer.rows[0]!.revision;
    });
    return reply({ status: 'offered', revision });
  });
}

async function consoleDeviceAction(
  request: Request,
  accountId: string,
  parts: string[],
): Promise<Response | undefined> {
  const code = userCodeFrom(parts[1]);
  if (parts.length === 2 && request.method === 'GET') {
    const found = await getPool().query(
      `SELECT id, user_code, client_name, machine, created_at, expires_at, public_key,
              requested_drive_ids, previous_api_key_id
         FROM device_authorizations WHERE ${pendingRequest} ORDER BY created_at DESC LIMIT 1`,
      [code],
    );
    const row = found.rows[0];
    if (!row) throw new ApiError('not_found', 'Device request not found.');
    const known = { rows: await reconnectDrives(getPool(), accountId, row) };
    const previous = await previousPermissions(getPool(), accountId, row);
    // The reconnect proof is gone (its key was revoked). The page must not offer the drives it
    // named as ones the agent already holds: the exchange is certain to refuse such an approval.
    const reconnectLost =
      row.previous_api_key_id !== null &&
      !previous &&
      (await previousKeyRevoked(getPool(), accountId, row));
    // For the approval warnings: an agent already registered under the requested name, and
    // whether approving would add yet another drive to an account that already has some.
    const named = await getPool().query(
      'SELECT 1 FROM agents WHERE account_id = $1 AND name = $2 LIMIT 1',
      [accountId, row.client_name],
    );
    const hasDrives = await getPool().query(
      'SELECT 1 FROM drives WHERE account_id = $1 AND deleting_at IS NULL LIMIT 1',
      [accountId],
    );
    const offered = (
      await getPool().query(
        `SELECT o.revision, o.scopes, o.write_paths, o.drive_id, d.name AS drive_name,
                g.name AS agent_name
           FROM device_offers o
           JOIN drives d ON d.id = o.drive_id AND d.deleting_at IS NULL
           JOIN agents g ON g.id = o.offered_by_agent_id
          WHERE o.device_authorization_id = $1 AND o.account_id = $2`,
        [row.id, accountId],
      )
    ).rows[0];
    // A recovery-file agent has no previous key to prove it, but it names the drive keys it holds.
    // Those that are live drives of this account are shown, and the page approves them explicitly
    // (no sealed key needed: the agent keeps its own).
    const held =
      !reconnectLost && known.rows.length === 0 && !offered && row.requested_drive_ids.length > 0
        ? (
            await getPool().query<{ id: string; name: string }>(
              `SELECT id, name FROM drives
                WHERE account_id = $1 AND deleting_at IS NULL AND id = ANY($2::uuid[])
                ORDER BY name, id`,
              [accountId, row.requested_drive_ids],
            )
          ).rows
        : [];
    return reply({
      held_drives: held,
      previous_key_revoked: reconnectLost,
      offer: offered
        ? {
            agentName: offered.agent_name,
            drive: { id: offered.drive_id, name: offered.drive_name },
            scopes: offered.scopes,
            writePaths: offered.write_paths,
            revision: offered.revision,
          }
        : null,
      offerRevision: offered?.revision ?? 0,
      drives: known.rows.map(({ id, name }) => ({ id, name })),
      creates_drive: known.rows.length === 0,
      existing_agent_name: named.rows.length > 0,
      account_has_drives: hasDrives.rows.length > 0,
      scopes: previous ? inheritedScopes(previous.scopes) : null,
      write_paths: previous?.write_paths ?? null,
      user_code: row.user_code,
      client_name: row.client_name,
      machine: row.machine,
      created_at: row.created_at,
      expires_at: row.expires_at,
      public_key: row.public_key,
    });
  }
  if (parts.length === 3 && parts[2] === 'approve' && request.method === 'POST') {
    const input = approvalInput(await jsonBody(request));
    const receipt = await withTransaction((client) => approve(client, accountId, code, input));
    return reply({ status: 'approved', ...receipt });
  }
  if (parts.length === 3 && parts[2] === 'deny' && request.method === 'POST') {
    // Canonical lock order is account -> request row, same as approve. The
    // account lock also serializes the FK check the UPDATE performs on
    // account_id, so deny cannot deadlock against an in-flight approval.
    const denied = await withTransaction(async (client) => {
      await lockBillingAccount(client, accountId);
      return client.query(
        `UPDATE device_authorizations SET status = 'denied', account_id = $2, decided_at = now()
          WHERE ${pendingRequest}`,
        [code, accountId],
      );
    });
    if (!denied.rowCount) throw new ApiError('not_found', 'Device request not found.');
    return reply({ status: 'denied' });
  }
  return undefined;
}
