import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPool } from '../db/client';
import { handleApiRequest, handleConsoleApiRequest } from './handler';
import { handleOAuthRequest } from './device';
import { handleMcpRequest, metadataResponse } from './remote-mcp';
import { unwrapDriveKey, wrapDriveKey, type KeyLock } from './oauth';
import { cleanupDeviceAuthorizations } from './upload-cleanup';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const origin = 'http://localhost:3100';
process.env.AGENT_DRIVE_PUBLIC_URL = origin;
const SECRET = randomBytes(32).toString('base64url');
process.env.AGENT_DRIVE_MCP_SECRET = SECRET;
const suffix = randomUUID().replaceAll('-', '_');
const ownerUser = `oauth_owner_${suffix}`;
const accountIds: string[] = [];
let accountId = '';
let ipCounter = 0;
const nextIp = () => `198.51.100.${(ipCounter += 1)}`;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (response: Response) => (await response.json()) as Record<string, any>;
const newDriveKey = () => randomBytes(32).toString('base64url');

function oauthPost(path: string, body: Record<string, unknown>, form = false) {
  return handleOAuthRequest(
    new Request(`${origin}/api/oauth/${path}`, {
      method: 'POST',
      headers: {
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'x-forwarded-for': nextIp(),
      },
      body: form
        ? new URLSearchParams(body as Record<string, string>).toString()
        : JSON.stringify(body),
    }),
  );
}

function consoleCall(
  path: string,
  method = 'GET',
  body?: unknown,
  reverified = false,
  user = ownerUser,
) {
  const headers = new Headers();
  if (method !== 'GET') headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleConsoleApiRequest(
    new Request(`${origin}/api/console${path}`, init),
    user,
    reverified,
  );
}

const clientIds: string[] = [];
async function register(redirectUris: unknown = [REDIRECT], clientName = 'Claude') {
  const response = await oauthPost('register', {
    client_name: clientName,
    redirect_uris: redirectUris,
  });
  if (response.status === 201) clientIds.push((await response.clone().json()).client_id);
  return response;
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authParams(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return {
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    resource: `${origin}/mcp`,
    scope: 'drive',
    ...extra,
  };
}

async function approve(
  clientId: string,
  challenge: string,
  target: { driveId?: string; newDriveName?: string; driveKey?: string },
  user = ownerUser,
) {
  return consoleCall(
    '/oauth/approve',
    'POST',
    { params: authParams(clientId, challenge), ...target },
    false,
    user,
  );
}

const codeOf = (redirectUrl: string) => new URL(redirectUrl).searchParams.get('code')!;

function token(
  clientId: string,
  code: string,
  verifier: string,
  extra: Record<string, string> = {},
) {
  return oauthPost(
    'token',
    {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: `${origin}/mcp`,
      ...extra,
    },
    true,
  );
}

const mcp = (init: RequestInit = {}) =>
  handleMcpRequest(new Request(`${origin}/mcp`, { method: 'POST', ...init }));

// Dedicated account + console user for tests that must not leak drives,
// escrowed keys, agents, or billing state into the shared owner fixture.
async function dedicatedAccount(tag: string) {
  const userId = `oauth_${tag}_${suffix}`;
  const account = await json(await consoleCall('/session', 'GET', undefined, false, userId));
  const id = account.account.id as string;
  // Backstop for afterAll if the test dies before its finally runs.
  accountIds.push(id);
  return { userId, accountId: id };
}

// FK-safe teardown mirroring afterAll: file_events reference drives without a
// cascade; everything else cascades from drives/accounts.
async function purgeDedicatedAccount(id: string) {
  await pool.query('DELETE FROM deletion_jobs WHERE account_id = $1', [id]);
  await pool.query(
    'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
    [id],
  );
  await pool.query('DELETE FROM drives WHERE account_id = $1', [id]);
  await pool.query('DELETE FROM accounts WHERE id = $1', [id]);
}

async function accountRowCount(id: string) {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT
       (SELECT count(*) FROM accounts WHERE id = $1) +
       (SELECT count(*) FROM drives WHERE account_id = $1) +
       (SELECT count(*) FROM agents WHERE account_id = $1) +
       (SELECT count(*) FROM api_keys WHERE account_id = $1) +
       (SELECT count(*) FROM oauth_codes WHERE account_id = $1) +
       (SELECT count(*) FROM mcp_drive_keys WHERE account_id = $1) +
       (SELECT count(*) FROM billing_accounts WHERE account_id = $1) +
       (SELECT count(*) FROM deletion_jobs WHERE account_id = $1) AS n`,
    [id],
  );
  return Number(rows[0]!.n);
}

let clientId = '';
let driveA = '';
let keyA = '';
let driveL = '';

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  accountId = (await json(await consoleCall('/session'))).account.id;
  accountIds.push(accountId);
  clientId = (await json(await register())).client_id;
});

afterAll(async () => {
  await pool.query('DELETE FROM deletion_jobs WHERE account_id = ANY($1::uuid[])', [accountIds]);
  // Drives first: versions reference agents without a cascade.
  await pool.query(
    'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))',
    [accountIds],
  );
  await pool.query('DELETE FROM drives WHERE account_id = ANY($1::uuid[])', [accountIds]);
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  await pool.query('DELETE FROM oauth_clients WHERE id = ANY($1::uuid[])', [clientIds]);
  await pool.end();
});

// The suite runs off-Vercel, where x-forwarded-for is untrusted; the helpers
// send distinct addresses to exercise per-IP buckets, so stub the signal.
beforeEach(() => {
  vi.stubEnv('VERCEL', '1');
});

describe('remote MCP off', () => {
  it('404s every endpoint without AGENT_DRIVE_MCP_SECRET', async () => {
    delete process.env.AGENT_DRIVE_MCP_SECRET;
    try {
      expect((await register()).status).toBe(404);
      expect(metadataResponse('resource', 'GET').status).toBe(404);
      expect(metadataResponse('server', 'GET').status).toBe(404);
      expect((await mcp()).status).toBe(404);
      const { challenge } = pkce();
      const query = new URLSearchParams(authParams(clientId, challenge));
      expect((await consoleCall(`/oauth/request?${query}`)).status).toBe(404);
    } finally {
      process.env.AGENT_DRIVE_MCP_SECRET = SECRET;
    }
  });
});

describe('metadata', () => {
  it('serves RFC 9728 and RFC 8414 documents', async () => {
    const resource = await json(metadataResponse('resource', 'GET'));
    expect(resource).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    const server = metadataResponse('server', 'GET');
    expect(server.headers.get('access-control-allow-origin')).toBe('*');
    expect(await json(server)).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe('registration', () => {
  it.each([
    'javascript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    'http://evil.example/cb',
    'https://claude.ai/cb#x',
  ])('rejects redirect %s', async (uri) => {
    const response = await register([uri]);
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBe('invalid_redirect_uri');
  });

  it('accepts a private-use scheme and returns a public client', async () => {
    const response = await register(
      ['cursor://anysphere.cursor-mcp/oauth/callback'],
      'oauth-test-grok',
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(await json(response)).toMatchObject({
      token_endpoint_auth_method: 'none',
      redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
    });
  });

  it('rejects a reserved client name', async () => {
    expect((await register([REDIRECT], '__console__')).status).toBe(400);
  });

  it('rejects bidi and other format characters in the client name', async () => {
    expect((await register([REDIRECT], 'Claude\u202Eedoc')).status).toBe(400);
    expect((await register([REDIRECT], 'Cla\u200Bude')).status).toBe(400);
  });
});

describe('consent request', () => {
  it('describes the client and refuses an unregistered redirect without a redirect URL', async () => {
    const { challenge } = pkce();
    const ok = await consoleCall(
      `/oauth/request?${new URLSearchParams(authParams(clientId, challenge))}`,
    );
    expect(ok.status).toBe(200);
    const body = await json(ok);
    expect(body).toMatchObject({ clientName: 'Claude', redirectTarget: 'claude.ai', drives: [] });
    const deny = new URL(body.denyUrl);
    expect(deny.searchParams.get('error')).toBe('access_denied');
    expect(deny.searchParams.get('state')).toBe('st-123');
    expect(deny.searchParams.get('iss')).toBe(origin);

    for (const extra of [
      { redirect_uri: 'https://evil.example/cb' },
      { code_challenge_method: 'plain' },
      { resource: 'https://evil.example/mcp' },
      { client_id: randomUUID() },
    ]) {
      const bad = await consoleCall(
        `/oauth/request?${new URLSearchParams(authParams(clientId, challenge, extra))}`,
      );
      expect(bad.status).toBe(400);
      expect(JSON.stringify(await json(bad))).not.toContain('evil.example/cb?');
    }
  });
});

describe('authorization code grant', () => {
  it('creates a drive, escrows its key, and issues an OAuth-bound key once', async () => {
    const { verifier, challenge } = pkce();
    keyA = newDriveKey();
    const approved = await approve(clientId, challenge, {
      newDriveName: 'Assistant',
      driveKey: keyA,
    });
    expect(approved.status).toBe(200);
    const body = await json(approved);
    driveA = body.driveId;
    expect(body.driveName).toBe('Assistant');
    const redirect = new URL(body.redirectUrl);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('st-123');
    expect(redirect.searchParams.get('iss')).toBe(origin);
    // No server-openable row: the key waits wrapped under the code.
    expect(
      (await pool.query('SELECT 1 FROM mcp_drive_keys WHERE drive_id = $1', [driveA])).rowCount,
    ).toBe(0);
    const code = codeOf(body.redirectUrl);
    const pending = await pool.query('SELECT mcp_wrapped FROM oauth_codes WHERE code_hash = $1', [
      createHash('sha256').update(code).digest('hex'),
    ]);
    expect(
      unwrapDriveKey(pending.rows[0].mcp_wrapped, accountId, driveA, SECRET, {
        kind: 'code',
        credential: code,
      }),
    ).toBe(keyA);
    const stored = await pool.query('SELECT code_hash FROM oauth_codes WHERE drive_id = $1', [
      driveA,
    ]);
    expect(stored.rows.map((row) => row.code_hash)).toContain(
      createHash('sha256').update(code).digest('hex'),
    );

    const issued = await token(clientId, code, verifier);
    expect(issued.status).toBe(200);
    const tokenBody = await json(issued);
    expect(tokenBody).toMatchObject({ token_type: 'Bearer', scope: 'drive' });
    expect(tokenBody).not.toHaveProperty('refresh_token');
    const key = await pool.query(
      'SELECT scopes, drive_ids, oauth_client_id, revoked_at, mcp_wrapped FROM api_keys WHERE token_hash = $1',
      [createHash('sha256').update(tokenBody.access_token).digest('hex')],
    );
    // Rewrapped under the token at exchange; the code's wrap is gone.
    expect(
      unwrapDriveKey(key.rows[0].mcp_wrapped, accountId, driveA, SECRET, {
        kind: 'token',
        credential: tokenBody.access_token,
      }),
    ).toBe(keyA);
    expect(
      (
        await pool.query('SELECT mcp_wrapped FROM oauth_codes WHERE code_hash = $1', [
          createHash('sha256').update(code).digest('hex'),
        ])
      ).rows[0].mcp_wrapped,
    ).toBeNull();
    expect(key.rows[0]).toMatchObject({
      scopes: ['read', 'write', 'delete', 'share'],
      drive_ids: [driveA],
      oauth_client_id: clientId,
      revoked_at: null,
    });

    // Reuse fails and revokes the key the code issued.
    const replay = await token(clientId, code, verifier);
    expect(replay.status).toBe(400);
    expect((await json(replay)).error).toBe('invalid_grant');
    const revoked = await pool.query(
      'SELECT revoked_at, mcp_wrapped FROM api_keys WHERE token_hash = $1',
      [createHash('sha256').update(tokenBody.access_token).digest('hex')],
    );
    expect(revoked.rows[0].revoked_at).not.toBeNull();
    expect(revoked.rows[0].mcp_wrapped).toBeNull();
  });

  it('writes one attributable failure receipt for a replayed grant and none for an unknown one', async () => {
    const { verifier, challenge } = pkce();
    const approvedBody = await json(
      await approve(clientId, challenge, {
        newDriveName: `replay-${suffix}`,
        driveKey: newDriveKey(),
      }),
    );
    const replayDriveId = approvedBody.driveId as string;
    try {
      const code = codeOf(approvedBody.redirectUrl);
      const agentId = (
        await pool.query<{ agent_id: string }>(
          'SELECT agent_id FROM oauth_codes WHERE code_hash = $1',
          [createHash('sha256').update(code).digest('hex')],
        )
      ).rows[0]!.agent_id as string;
      const failureCount = async () =>
        Number(
          (
            await pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM audit_events WHERE outcome = 'failure'`,
            )
          ).rows[0]!.n,
        );
      const attributable = async () =>
        Number(
          (
            await pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM audit_events
                WHERE outcome = 'failure' AND account_id = $1 AND agent_id = $2`,
              [accountId, agentId],
            )
          ).rows[0]!.n,
        );
      const base = await failureCount();
      const baseForAgent = await attributable();

      const issued = await token(clientId, code, verifier);
      expect(issued.status).toBe(200);
      // The first replay revokes the minted key and leaves exactly one durable,
      // account/agent-attributed failure receipt.
      const replay = await token(clientId, code, verifier);
      expect(replay.status).toBe(400);
      expect((await json(replay)).error).toBe('invalid_grant');
      expect(await attributable()).toBe(baseForAgent + 1);
      expect(await failureCount()).toBe(base + 1);

      // Replaying the same grant again adds no further failure rows.
      expect((await token(clientId, code, verifier)).status).toBe(400);
      expect(await attributable()).toBe(baseForAgent + 1);
      expect(await failureCount()).toBe(base + 1);

      // A grant that resolves to no account writes nothing at all.
      const unknown = await token(clientId, `unknown-${randomUUID()}`, verifier);
      expect(unknown.status).toBe(400);
      expect((await json(unknown)).error).toBe('invalid_grant');
      expect(await failureCount()).toBe(base + 1);
    } finally {
      // The minted drive and its escrowed key must not leak into
      // shared-account drive/key counts for later tests.
      await pool.query('DELETE FROM drives WHERE id = $1', [replayDriveId]);
    }
  });

  it('commits the replay revocation and its receipt together', async () => {
    const { verifier, challenge } = pkce();
    const approvedBody = await json(
      await approve(clientId, challenge, {
        newDriveName: `receipt-fail-${suffix}`,
        driveKey: newDriveKey(),
      }),
    );
    const receiptDriveId = approvedBody.driveId as string;
    const code = codeOf(approvedBody.redirectUrl);
    const codeHash = createHash('sha256').update(code).digest('hex');
    const revokedAt = async () =>
      (
        await pool.query<{ revoked_at: Date | null }>(
          `SELECT k.revoked_at FROM api_keys k
             JOIN oauth_codes c ON c.api_key_id = k.id
            WHERE c.code_hash = $1`,
          [codeHash],
        )
      ).rows[0]!.revoked_at;
    try {
      expect((await token(clientId, code, verifier)).status).toBe(200);

      // Fail the receipt insert inside the exchange transaction: the revocation
      // must roll back with it rather than commit without its record.
      const sourcePool = getPool();
      const originalConnect = sourcePool.connect.bind(sourcePool);
      const patched: Array<{ client: { query: unknown }; query: unknown }> = [];
      const connectSpy = vi.spyOn(sourcePool, 'connect').mockImplementation(((
        callback?: unknown,
      ) => {
        // pool.query() connects with a callback; pass those through untouched.
        if (typeof callback === 'function') return originalConnect(callback as never);
        return wrap();
      }) as never);
      async function wrap() {
        const client = await originalConnect();
        const query = client.query;
        patched.push({ client, query });
        // Forward every argument: pool.query() calls client.query with a callback.
        client.query = ((...args: unknown[]) => {
          const sql = args[0];
          if (typeof sql !== 'string' || !sql.includes('audit_events') || !sql.includes('failure'))
            return (query as (...rest: unknown[]) => unknown).apply(client, args);
          const error = new Error('injected receipt failure');
          const callback = args.at(-1);
          if (typeof callback === 'function') return void callback(error);
          return Promise.reject(error);
        }) as never;
        return client;
      }
      try {
        const replay = await token(clientId, code, verifier);
        expect(replay.status).toBe(500);
      } finally {
        connectSpy.mockRestore();
        for (const entry of patched) entry.client.query = entry.query;
      }
      expect(await revokedAt()).toBeNull();

      // The next replay revokes the key and records it in one commit.
      const replay = await token(clientId, code, verifier);
      expect(replay.status).toBe(400);
      expect((await json(replay)).error).toBe('invalid_grant');
      expect(await revokedAt()).not.toBeNull();
      const receipts = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_events a
           JOIN oauth_codes c ON c.api_key_id = a.api_key_id
          WHERE c.code_hash = $1 AND a.outcome = 'failure'`,
        [codeHash],
      );
      expect(receipts.rows[0]!.n).toBe(1);
    } finally {
      // The minted drive and its escrowed key must not leak into
      // shared-account drive/key counts for later tests.
      await pool.query('DELETE FROM drives WHERE id = $1', [receiptDriveId]);
    }
  });

  it('rejects a PKCE mismatch, burns the code and records one attributable failure', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    const agentId = (
      await pool.query<{ agent_id: string }>(
        'SELECT agent_id FROM oauth_codes WHERE code_hash = $1',
        [createHash('sha256').update(code).digest('hex')],
      )
    ).rows[0]!.agent_id;
    const failures = async () =>
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit_events
            WHERE outcome = 'failure' AND action = 'oauth.token'
              AND account_id = $1 AND agent_id = $2 AND api_key_id IS NULL`,
          [accountId, agentId],
        )
      ).rows[0]!.n;
    const base = await failures();
    const wrong = await token(clientId, code, pkce().verifier);
    expect((await json(wrong)).error).toBe('invalid_grant');
    expect(await failures()).toBe(base + 1);
    // The burned code is refused without another row.
    expect((await json(await token(clientId, code, verifier))).error).toBe('invalid_grant');
    expect(await failures()).toBe(base + 1);
  });

  it('rejects a wrong redirect_uri, a wrong client and a wrong resource', async () => {
    for (const extra of [
      { redirect_uri: 'https://claude.ai/other' },
      { client_id: (await json(await register([REDIRECT], 'oauth-test-other'))).client_id },
    ]) {
      const { verifier, challenge } = pkce();
      const code = codeOf(
        (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
          .redirectUrl,
      );
      expect((await json(await token(clientId, code, verifier, extra))).error).toBe(
        'invalid_grant',
      );
    }
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    const target = await token(clientId, code, verifier, { resource: 'https://evil.example/mcp' });
    expect((await json(target)).error).toBe('invalid_target');
  });

  it('rejects an expired code', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    await pool.query(
      "UPDATE oauth_codes SET expires_at = now() - interval '1 second' WHERE code_hash = $1",
      [createHash('sha256').update(code).digest('hex')],
    );
    expect((await json(await token(clientId, code, verifier))).error).toBe('invalid_grant');
  });

  it('cancels unredeemed codes for that app when its key is revoked', async () => {
    const first = pkce();
    const issued = await token(
      clientId,
      codeOf(
        (await json(await approve(clientId, first.challenge, { driveId: driveA, driveKey: keyA })))
          .redirectUrl,
      ),
      first.verifier,
    );
    const key = await pool.query('SELECT id FROM api_keys WHERE token_hash = $1', [
      createHash('sha256')
        .update((await json(issued)).access_token)
        .digest('hex'),
    ]);
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    expect((await consoleCall(`/keys/${key.rows[0].id}`, 'DELETE')).status).toBe(200);
    expect((await json(await token(clientId, code, verifier))).error).toBe('invalid_grant');
  });

  it('cancels unredeemed codes when the agent is revoked', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    const agent = await pool.query(
      "SELECT id FROM agents WHERE account_id = $1 AND name = 'Claude'",
      [accountId],
    );
    const agentId = agent.rows[0].id as string;
    expect((await consoleCall(`/agents/${agentId}/revoke`, 'POST')).status).toBe(200);
    expect((await json(await token(clientId, code, verifier))).error).toBe('invalid_grant');
    const live = await pool.query(
      'SELECT 1 FROM api_keys WHERE agent_id = $1 AND revoked_at IS NULL',
      [agentId],
    );
    expect(live.rowCount).toBe(0);
  });

  it('keeps the device grant working', async () => {
    const response = await oauthPost('token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'nope',
    });
    expect((await json(response)).error).toBe('invalid_grant');
  });
});

describe('/mcp', () => {
  it('answers 401 with the resource metadata challenge', async () => {
    const missing = await mcp();
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="drive"`,
    );
  });

  it('rejects a normal API key (audience binding)', async () => {
    const agent = await pool.query(
      "INSERT INTO agents (account_id, name) VALUES ($1, 'oauth-test-cli') RETURNING id",
      [accountId],
    );
    const plain = `adk_${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
       VALUES ($1, $2, 'cli', $3, ARRAY[$4]::uuid[], ARRAY['read','write'])`,
      [accountId, agent.rows[0].id, createHash('sha256').update(plain).digest('hex'), driveA],
    );
    const response = await mcp({ headers: { authorization: `Bearer ${plain}` } });
    expect(response.status).toBe(401);
  });

  it('runs put, get and list through the real MCP client and stores only ciphertext', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    const accessToken = (await json(await token(clientId, code, verifier))).access_token as string;
    const client = new Client({ name: 'oauth-integration', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      fetch: (input, init) => handleMcpRequest(new Request(input, init)),
    });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).not.toContain('download');
      const text = (result: unknown) =>
        JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
      const put = await client.callTool({
        name: 'put',
        arguments: { path: '/notes/hello.txt', text: 'hello from a remote assistant' },
      });
      expect(put.isError).toBeFalsy();
      const got = text(
        await client.callTool({ name: 'get', arguments: { path: '/notes/hello.txt' } }),
      );
      expect(got.data.text).toBe('hello from a remote assistant');
      const listed = text(
        await client.callTool({ name: 'list', arguments: { prefix: '/notes/' } }),
      );
      expect(JSON.stringify(listed)).toContain('/notes/hello.txt');
      const local = await client.callTool({
        name: 'put',
        arguments: { path: '/x', localPath: '/etc/passwd' },
      });
      expect(local.isError).toBe(true);
    } finally {
      await client.close();
    }

    // The stored object is ciphertext, not the plaintext.
    const meta = await json(
      await handleApiRequest(
        new Request(
          `${origin}/api/v1/drives/${driveA}/get?${new URLSearchParams({ path: '/notes/hello.txt' })}`,
          { headers: { authorization: `Bearer ${accessToken}` } },
        ),
      ),
    );
    const stored = Buffer.from(await (await fetch(meta.downloadUrl)).arrayBuffer());
    expect(stored.subarray(0, 4).toString()).toBe('ADRV');
    expect(stored.toString('latin1')).not.toContain('hello from a remote assistant');
  });

  it('verifies a key for a drive that has files before using it', async () => {
    const { challenge } = pkce();
    expect((await approve(clientId, challenge, { driveId: driveA })).status).toBe(400);
    expect(
      (await approve(clientId, challenge, { driveId: driveA, driveKey: newDriveKey() })).status,
    ).toBe(400);
    expect((await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })).status).toBe(
      200,
    );
  });
});

describe('account limits over /mcp', () => {
  const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;
  async function connected() {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })))
        .redirectUrl,
    );
    const accessToken = (await json(await token(clientId, code, verifier))).access_token as string;
    const client = new Client({ name: 'oauth-account', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
        fetch: (input, init) => handleMcpRequest(new Request(input, init)),
      }),
    );
    return { client, accessToken };
  }
  const setBilling = (sql: string, params: unknown[] = []) =>
    pool.query(`UPDATE billing_accounts SET ${sql} WHERE account_id = $1`, [accountId, ...params]);

  afterAll(() =>
    setBilling(
      "plan = 'free', subscription_status = NULL, stripe_customer_id = NULL, stripe_subscription_id = NULL, storage_limit_bytes = NULL",
    ),
  );

  it('reports the free plan, real limits and an unlimited drive quota', async () => {
    const { client } = await connected();
    try {
      expect(client.getInstructions()).toMatch(/account tool/);
      const raw = text(await client.callTool({ name: 'account', arguments: {} }));
      expect(raw).not.toContain(String(Number.MAX_SAFE_INTEGER));
      const account = JSON.parse(raw);
      expect(account).toMatchObject({
        plan: 'free',
        subscriptionStatus: null,
        overAllowance: 'blocked until upgrade or reset',
        allowances: {
          drives: { limit: 3 },
          storageBytes: { limit: 5 * 1024 ** 3 },
          operationsThisMonth: { limit: 1_000_000 },
          downloadBytesThisMonth: { limit: 5 * 1024 ** 3 },
        },
        billingUrl: `${origin}/console/billing`,
        consoleUrl: `${origin}/console`,
      });
      expect(account.allowances.storageBytes.used).toBeGreaterThan(0);
      expect(account.allowances.operationsThisMonth.used).toBeGreaterThan(0);
      expect(account.drives).toEqual([
        expect.objectContaining({ id: driveA, quotaBytes: 'unlimited', files: 1 }),
      ]);
      const drives = text(await client.callTool({ name: 'list_drives', arguments: {} }));
      expect(drives).not.toContain(String(Number.MAX_SAFE_INTEGER));
      expect(JSON.parse(drives).items[0].quota_bytes).toBe('unlimited');
    } finally {
      await client.close();
    }
  });

  it('reports a paid plan without exposing Stripe ids', async () => {
    await setBilling(
      "plan = 'developer', subscription_status = 'active', stripe_customer_id = 'cus_hidden', stripe_subscription_id = 'sub_hidden'",
    );
    const { client } = await connected();
    try {
      const raw = text(await client.callTool({ name: 'account', arguments: {} }));
      expect(raw).not.toMatch(/cus_hidden|sub_hidden|Cents/);
      expect(JSON.parse(raw)).toMatchObject({
        plan: 'developer',
        subscriptionStatus: 'active',
        allowances: { drives: { limit: 25 }, storageBytes: { limit: 100 * 1024 ** 3 } },
      });
    } finally {
      await client.close();
    }
  });

  it('names the limit and the billing page when the plan refuses a write', async () => {
    await setBilling(
      "plan = 'free', subscription_status = NULL, stripe_customer_id = NULL, stripe_subscription_id = NULL, storage_limit_bytes = 1",
    );
    const { client } = await connected();
    try {
      const result = await client.callTool({
        name: 'put',
        arguments: { path: '/notes/too-much.txt', text: 'over the limit' },
      });
      expect(result.isError).toBe(true);
      const { error } = JSON.parse(text(result));
      expect(error.code).toBe('payment_required');
      expect(error.message).toMatch(/storage/);
      expect(error.message).toContain(`${origin}/console/billing`);
    } finally {
      await client.close();
      await setBilling('storage_limit_bytes = NULL');
    }
  });

  it('still refuses manage endpoints to the OAuth key', async () => {
    const { client, accessToken } = await connected();
    await client.close();
    const call = (path: string, method = 'GET', body?: unknown) =>
      handleApiRequest(
        new Request(`${origin}/api/v1/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${accessToken}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    expect((await call('agents')).status).toBe(403);
    expect((await call('keys')).status).toBe(403);
    expect((await call('drives', 'POST', { name: 'Not allowed' })).status).toBe(403);
    const usage = await json(await call('usage'));
    // Only this connection's drive is listed, and no money or Stripe fields.
    expect(usage.drives.map((drive: { id: string }) => drive.id)).toEqual([driveA]);
    expect(usage.cost).toBeNull();
    expect(JSON.stringify(usage)).not.toMatch(/stripe|email|Cents/i);
  });

  it('shows account-wide totals to the OAuth key but not to other scoped keys', async () => {
    const { client, accessToken } = await connected();
    await client.close();
    const agent = await pool.query(
      "INSERT INTO agents (account_id, name) VALUES ($1, 'oauth-test-delegated') RETURNING id",
      [accountId],
    );
    const scoped = `adk_${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, issued_by_agent_id)
       VALUES ($1, $2, 'delegated', $3, ARRAY[$4]::uuid[], ARRAY['read','write'], $2)`,
      [accountId, agent.rows[0].id, createHash('sha256').update(scoped).digest('hex'), driveA],
    );
    const usageFor = async (bearer: string) =>
      json(
        await handleApiRequest(
          new Request(`${origin}/api/v1/usage`, { headers: { authorization: `Bearer ${bearer}` } }),
        ),
      );
    const oauthUsage = await usageFor(accessToken);
    expect(oauthUsage.subscriptionStatus).toBeNull(); // free plan: no subscription
    expect(typeof oauthUsage.overageBilled).toBe('boolean');
    expect(oauthUsage.allowanceUsage).toMatchObject({ drives: 1 });
    expect(Number(oauthUsage.allowanceUsage.storageBytes)).toBeGreaterThan(0);
    expect(Number(oauthUsage.allowanceUsage.operations)).toBeGreaterThan(0);

    await pool.query(
      "UPDATE billing_accounts SET plan = 'developer', subscription_status = 'active' WHERE account_id = $1",
      [accountId],
    );
    try {
      expect((await usageFor(accessToken)).subscriptionStatus).toBe('active');
      const scopedUsage = await usageFor(scoped);
      expect(scopedUsage).toMatchObject({
        plan: 'developer',
        subscriptionStatus: null,
        overageBilled: null,
        allowanceUsage: null,
        operations: null,
      });
      expect(scopedUsage.periodEnd).toEqual(expect.any(String));
    } finally {
      await pool.query(
        "UPDATE billing_accounts SET plan = 'free', subscription_status = NULL WHERE account_id = $1",
        [accountId],
      );
    }
  });
});

describe('key locking', () => {
  const hashOf = (value: string) => createHash('sha256').update(value).digest('hex');
  const otherUser = `oauth_other_${suffix}`;
  let keyL = '';
  let claudeCode = '';
  let otherClientId = '';

  type Call = (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<{
    isError: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body: Record<string, any>;
  }>;
  async function session<T>(accessToken: string, run: (call: Call) => Promise<T>) {
    const client = new Client({ name: 'oauth-keys', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
        fetch: (input, init) => handleMcpRequest(new Request(input, init)),
      }),
    );
    try {
      return await run(async (name, args = {}) => {
        const result = (await client.callTool({ name, arguments: args })) as {
          isError?: boolean;
          content: { text: string }[];
        };
        return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) };
      });
    } finally {
      await client.close();
    }
  }

  async function connect(
    target: { driveId?: string; newDriveName?: string; driveKey?: string },
    client = clientId,
    user = ownerUser,
  ) {
    const { verifier, challenge } = pkce();
    const approved = await approve(client, challenge, target, user);
    expect(approved.status).toBe(200);
    const issued = await token(client, codeOf((await json(approved)).redirectUrl), verifier);
    expect(issued.status).toBe(200);
    return (await json(issued)).access_token as string;
  }

  const newToken = () =>
    `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;

  // An access token issued before key locking: no wrap of its own.
  async function legacyToken(driveId: string) {
    const agent = await pool.query(
      "SELECT id FROM agents WHERE account_id = $1 AND name = 'Claude'",
      [accountId],
    );
    const value = newToken();
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, oauth_client_id)
       VALUES ($1, $2, 'Claude (remote MCP)', $3, ARRAY[$4]::uuid[], ARRAY['read','write','delete','share'], $5)`,
      [accountId, agent.rows[0].id, hashOf(value), driveId, clientId],
    );
    return value;
  }

  const legacyRows = async (driveId: string) =>
    (await pool.query('SELECT 1 FROM mcp_drive_keys WHERE drive_id = $1', [driveId])).rowCount;
  const wrapOf = async (accessToken: string) =>
    (
      await pool.query('SELECT mcp_wrapped FROM api_keys WHERE token_hash = $1', [
        hashOf(accessToken),
      ])
    ).rows[0].mcp_wrapped as string | null;

  beforeAll(async () => {
    // Room for the extra drives these tests make.
    await pool.query(
      "UPDATE billing_accounts SET plan = 'developer', subscription_status = 'active' WHERE account_id = $1",
      [accountId],
    );
    otherClientId = (await json(await register([REDIRECT], 'oauth-test-chatgpt'))).client_id;
    keyL = newDriveKey();
    driveL = (
      await pool.query('INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id', [
        accountId,
        'Legacy',
      ])
    ).rows[0].id;
    await pool.query(
      'INSERT INTO mcp_drive_keys (drive_id, account_id, wrapped) VALUES ($1, $2, $3)',
      [driveL, accountId, wrapDriveKey(keyL, accountId, driveL, SECRET)],
    );
  });

  it('migrates legacy connections to their own wraps, then deletes the legacy row', async () => {
    const listed = await json(
      await consoleCall(
        `/oauth/request?${new URLSearchParams(authParams(clientId, pkce().challenge))}`,
      ),
    );
    expect(listed.drives).toContainEqual({
      id: driveL,
      name: 'Legacy',
      enabled: true,
      legacy: true,
    });
    // A different key for a legacy drive is still refused.
    expect(
      (await approve(clientId, pkce().challenge, { driveId: driveL, driveKey: newDriveKey() }))
        .status,
    ).toBe(409);
    const first = await legacyToken(driveL);
    const second = await legacyToken(driveL);
    // A code approved before key locking, not yet exchanged.
    const old = pkce();
    const oldCode = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO oauth_codes
         (code_hash, client_id, account_id, agent_id, drive_id, redirect_uri, code_challenge, expires_at)
       SELECT $1, $2, $3, id, $4, $5, $6, now() + interval '10 minutes'
         FROM agents WHERE account_id = $3 AND name = 'Claude'`,
      [hashOf(oldCode), clientId, accountId, driveL, REDIRECT, old.challenge],
    );

    // A revoked legacy token never blocks the cleanup.
    const revoked = await legacyToken(driveL);
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE token_hash = $1', [
      hashOf(revoked),
    ]);

    // Both legacy tokens call at once.
    const results = await Promise.all(
      [first, second].map((value, index) =>
        session(value, (call) =>
          call('put', { path: `/legacy-${index}.txt`, text: `legacy ${index}` }),
        ),
      ),
    );
    expect(results.map((result) => result.isError)).toEqual([false, false]);
    for (const value of [first, second])
      expect(
        unwrapDriveKey((await wrapOf(value))!, accountId, driveL, SECRET, {
          kind: 'token',
          credential: value,
        }),
      ).toBe(keyL);
    // The pending pre-locking code still needs the legacy row.
    expect(await legacyRows(driveL)).toBe(1);
    expect(await cleanupDeviceAuthorizations()).toBeGreaterThanOrEqual(0);
    expect(await legacyRows(driveL)).toBe(1);

    const third = await json(await token(clientId, oldCode, old.verifier));
    expect(third.access_token).toEqual(expect.any(String));
    // A drive whose connections are all revoked, or that has none, keeps its legacy row.
    const dormant: string[] = [];
    for (const name of ['Dormant', 'Unused']) {
      const id = (
        await pool.query('INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id', [
          accountId,
          name,
        ])
      ).rows[0].id as string;
      await pool.query(
        'INSERT INTO mcp_drive_keys (drive_id, account_id, wrapped) VALUES ($1, $2, $3)',
        [id, accountId, wrapDriveKey(newDriveKey(), accountId, id, SECRET)],
      );
      dormant.push(id);
    }
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE token_hash = $1', [
      hashOf(await legacyToken(dormant[0]!)),
    ]);
    expect(await wrapOf(third.access_token)).toEqual(expect.any(String));
    await cleanupDeviceAuthorizations();
    expect(await legacyRows(driveL)).toBe(0);
    for (const id of dormant) expect(await legacyRows(id)).toBe(1);

    // Every connection still works, and the first one saves a recovery code.
    for (const value of [first, second, third.access_token]) {
      const got = await session(value, (call) => call('get', { path: '/legacy-0.txt' }));
      expect(got.body.data.text).toBe('legacy 0');
    }
    claudeCode = await session(first, async (call) => {
      const issued = await call('recovery_code');
      expect(issued.isError).toBe(false);
      return issued.body.recoveryCode as string;
    });
    expect(claudeCode).toMatch(/^adr_/u);
  });

  it('cannot open a migrated drive from the database rows and the server secret', async () => {
    const tokens = await pool.query(
      `SELECT token_hash, mcp_wrapped FROM api_keys WHERE $1 = ANY(drive_ids) AND mcp_wrapped IS NOT NULL`,
      [driveL],
    );
    const recovery = await pool.query(
      'SELECT salt, wrapped FROM mcp_recovery_keys WHERE drive_id = $1',
      [driveL],
    );
    const codes = await pool.query(
      'SELECT code_hash, mcp_wrapped FROM oauth_codes WHERE drive_id = $1 AND mcp_wrapped IS NOT NULL',
      [driveL],
    );
    const wraps = [
      ...tokens.rows.map((row) => row.mcp_wrapped as string),
      ...recovery.rows.map((row) => row.wrapped as string),
      ...codes.rows.map((row) => row.mcp_wrapped as string),
    ];
    expect(wraps.length).toBeGreaterThanOrEqual(4);
    expect(await legacyRows(driveL)).toBe(0);
    // Every value stored beside the wraps, tried as every kind of credential, and the secret alone.
    const stored = [
      ...tokens.rows.map((row) => row.token_hash as string),
      ...recovery.rows.map((row) => row.salt as string),
      ...codes.rows.map((row) => row.code_hash as string),
      accountId,
      driveL,
    ];
    const locks: (KeyLock | undefined)[] = [undefined];
    for (const credential of stored)
      for (const kind of ['token', 'code', 'recovery'] as const) locks.push({ kind, credential });
    for (const wrapped of wraps)
      for (const lock of locks)
        expect(() => unwrapDriveKey(wrapped, accountId, driveL, SECRET, lock)).toThrow();
  });

  it('starts a reconnection locked, and unlocks it only with a valid recovery code', async () => {
    const request = await json(
      await consoleCall(
        `/oauth/request?${new URLSearchParams(authParams(clientId, pkce().challenge))}`,
      ),
    );
    expect(request.drives).toContainEqual({
      id: driveL,
      name: 'Legacy',
      enabled: true,
      legacy: false,
    });
    const locked = await connect({ driveId: driveL });
    expect(await wrapOf(locked)).toBeNull();
    await session(locked, async (call) => {
      // Metadata still works; anything that needs the key says what to do.
      expect((await call('list', { prefix: '/' })).isError).toBe(false);
      const got = await call('get', { path: '/legacy-0.txt' });
      expect(got.isError).toBe(true);
      expect(got.body.error.code).toBe('missing_drive_key');
      expect(got.body.error.message).toMatch(/locked.*unlock/u);
      // put_many fails the whole call the same way.
      const many = await call('put_many', { files: [{ path: '/locked.txt', text: 'x' }] });
      expect(many.isError).toBe(true);
      expect(many.body.error).toMatchObject({ code: 'missing_drive_key' });
      expect(many.body.error.message).toMatch(/locked.*unlock/u);
      expect((await call('recovery_code')).isError).toBe(true);
      const wrong = await call('unlock', { code: `adr_${randomBytes(32).toString('base64url')}` });
      expect(wrong.isError).toBe(true);
      expect((await call('unlock', { code: 'not a code' })).isError).toBe(true);
      expect((await call('unlock', { code: claudeCode })).body).toEqual({ unlocked: true });
    });
    expect(await wrapOf(locked)).toEqual(expect.any(String));
    const got = await session(locked, (call) => call('get', { path: '/legacy-1.txt' }));
    expect(got.body.data.text).toBe('legacy 1');
  });

  it('refuses a code from another drive or another account', async () => {
    const codeA = await session(
      await connect({ driveId: driveA, driveKey: keyA }),
      async (call) => (await call('recovery_code')).body.recoveryCode as string,
    );
    // driveA's code on a locked driveL connection.
    const lockedL = await connect({ driveId: driveL });
    await session(lockedL, async (call) =>
      expect((await call('unlock', { code: codeA })).isError).toBe(true),
    );

    accountIds.push(
      (await json(await consoleCall('/session', 'GET', undefined, false, otherUser))).account.id,
    );
    const keyO = newDriveKey();
    const open = await connect({ newDriveName: 'Other', driveKey: keyO }, clientId, otherUser);
    const driveO = (
      await pool.query('SELECT drive_ids FROM api_keys WHERE token_hash = $1', [hashOf(open)])
    ).rows[0].drive_ids[0];
    const codeO = await session(
      open,
      async (call) => (await call('recovery_code')).body.recoveryCode as string,
    );
    const lockedO = await connect({ driveId: driveO }, clientId, otherUser);
    await session(lockedO, async (call) => {
      expect((await call('unlock', { code: claudeCode })).isError).toBe(true);
      expect((await call('unlock', { code: codeA })).isError).toBe(true);
      expect((await call('unlock', { code: codeO })).isError).toBe(false);
    });
    // And the other account's code does nothing for this account's drive.
    await session(lockedL, async (call) =>
      expect((await call('unlock', { code: codeO })).isError).toBe(true),
    );
  });

  it('never replaces a saved code: repeat calls and other connections get the same one', async () => {
    const again = await connect({ driveId: driveL, driveKey: keyL });
    const codes = await session(again, async (call) => [
      (await call('recovery_code')).body.recoveryCode,
      (await call('recovery_code')).body.recoveryCode,
    ]);
    expect(codes).toEqual([claudeCode, claudeCode]);
    // Another assistant gets its own code; Claude's still works.
    const chat = await connect({ driveId: driveL }, otherClientId);
    const chatCode = await session(chat, async (call) => {
      expect((await call('unlock', { code: claudeCode })).isError).toBe(false);
      return (await call('recovery_code')).body.recoveryCode as string;
    });
    expect(chatCode).not.toBe(claudeCode);
    for (const code of [claudeCode, chatCode]) {
      const fresh = await connect({ driveId: driveL });
      await session(fresh, async (call) =>
        expect((await call('unlock', { code })).isError).toBe(false),
      );
    }
  });

  it('gives the recovery kit only to an unlocked, full-access connection', async () => {
    const full = await connect({ driveId: driveA, driveKey: keyA });
    const kit = await session(full, (call) => call('recovery_kit'));
    expect(kit.isError).toBe(false);
    // The drive name is user-controlled, so the result carries the untrusted-data notice.
    expect(kit.body.untrusted).toBe(true);
    expect(kit.body.data).toMatchObject({
      driveName: 'Assistant',
      driveId: driveA,
      key: keyA,
      recoveryFile: { format: 'agent-drive-key-v1', driveId: driveA, key: keyA },
    });
    expect(kit.body.data.text).toContain(`Key: ${keyA}`);
    const keyId = (
      await pool.query('SELECT id FROM api_keys WHERE token_hash = $1', [hashOf(full)])
    ).rows[0].id;
    const audit = await pool.query(
      "SELECT row_to_json(e)::text AS row FROM audit_events e WHERE api_key_id = $1 AND action = 'mcp.recovery_kit'",
      [keyId],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0].row).not.toContain(keyA);

    // Locked: no key to give.
    const locked = await connect({ driveId: driveL });
    await session(locked, async (call) => {
      const refused = await call('recovery_kit');
      expect(refused.isError).toBe(true);
      expect(refused.body.error.message).toMatch(/locked/u);
    });

    // Narrower than full access to this one drive: refused.
    for (const narrow of [
      "scopes = ARRAY['read']",
      "scopes = ARRAY['read','write','delete','share','manage']",
      "write_paths = ARRAY['/notes']",
      `drive_ids = ARRAY['${driveA}', '${driveL}']::uuid[]`,
    ]) {
      const value = await connect({ driveId: driveA, driveKey: keyA });
      await pool.query(`UPDATE api_keys SET ${narrow} WHERE token_hash = $1`, [hashOf(value)]);
      await session(value, async (call) => {
        const refused = await call('recovery_kit');
        expect(refused.isError).toBe(true);
        expect(refused.body.error.code).toBe('permission_denied');
        expect(JSON.stringify(refused.body)).not.toContain(keyA);
      });
    }

    // Exports count against the key's rate limit like any other request.
    const limited = await connect({ driveId: driveA, driveKey: keyA });
    await pool.query(
      `INSERT INTO api_key_rate_limits (api_key_id, window_start, requests)
       SELECT id, date_trunc('minute', now()) + interval '1 hour', 10000 FROM api_keys
        WHERE token_hash = $1`,
      [hashOf(limited)],
    );
    await session(limited, async (call) => {
      const refused = await call('recovery_kit');
      expect(refused.isError).toBe(true);
      expect(refused.body.error.code).toBe('rate_limited');
      expect(JSON.stringify(refused.body)).not.toContain(keyA);
    });
  });

  it('removes wraps when a key or an agent is revoked', async () => {
    const value = await connect({ driveId: driveL, driveKey: keyL });
    const key = await pool.query('SELECT id FROM api_keys WHERE token_hash = $1', [hashOf(value)]);
    expect((await consoleCall(`/keys/${key.rows[0].id}`, 'DELETE')).status).toBe(200);
    expect(await wrapOf(value)).toBeNull();

    const chatAgent = await pool.query(
      "SELECT id FROM agents WHERE account_id = $1 AND name = 'oauth-test-chatgpt'",
      [accountId],
    );
    const chatAgentId = chatAgent.rows[0].id as string;
    expect((await consoleCall(`/agents/${chatAgentId}/revoke`, 'POST')).status).toBe(200);
    const left = await pool.query(
      `SELECT count(*)::int AS n FROM api_keys WHERE agent_id = $1 AND mcp_wrapped IS NOT NULL`,
      [chatAgentId],
    );
    expect(left.rows[0].n).toBe(0);
    const recovery = await pool.query(
      'SELECT agent_id FROM mcp_recovery_keys WHERE drive_id = $1',
      [driveL],
    );
    expect(recovery.rows.map((row) => row.agent_id)).not.toContain(chatAgentId);
    expect(recovery.rowCount).toBe(1);
  });

  it('lets one of two racing exchanges win, then revokes its key and wrap as a replay', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveL, driveKey: keyL })))
        .redirectUrl,
    );
    const results = await Promise.all([
      token(clientId, code, verifier),
      token(clientId, code, verifier),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    const winner = await json(results.find((result) => result.status === 200)!);
    const row = await pool.query(
      'SELECT revoked_at, mcp_wrapped FROM api_keys WHERE token_hash = $1',
      [hashOf(winner.access_token)],
    );
    expect(row.rows[0].revoked_at).not.toBeNull();
    expect(row.rows[0].mcp_wrapped).toBeNull();
    const pending = await pool.query('SELECT mcp_wrapped FROM oauth_codes WHERE code_hash = $1', [
      hashOf(code),
    ]);
    expect(pending.rows[0].mcp_wrapped).toBeNull();
  });
});

// Last: these delete the drive and the account the tests above use.
describe('deletion', () => {
  const wraps = async () =>
    (
      await pool.query(
        `SELECT drive_ids[1] AS drive_id FROM api_keys
          WHERE account_id = $1 AND mcp_wrapped IS NOT NULL
         UNION SELECT drive_id FROM mcp_recovery_keys WHERE account_id = $1
         UNION SELECT drive_id FROM oauth_codes WHERE account_id = $1 AND mcp_wrapped IS NOT NULL`,
        [accountId],
      )
    ).rows.map((row) => row.drive_id as string);

  // Canonical lock order: billing account → agent → request/code row → key rows.
  // Each race holds a real row lock on a dedicated connection, fires both
  // operations, and proves via pg_stat_activity that both are blocked on a lock
  // before the barrier is released — a forced interleaving, not a timing hope.
  const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');
  const holdLock = async (sql: string, params: unknown[]) => {
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query(sql, params);
    return client;
  };
  const waitForLockWaiters = async (queryMarker: string, expected: number) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND state = 'active' AND query ILIKE $1`,
        [queryMarker],
      );
      if (Number(rows[0]!.n) >= expected) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    throw new Error(`timed out waiting for ${expected} lock waiter(s) matching ${queryMarker}`);
  };
  const apiCall = (tokenValue: string, path: string, method = 'GET', body?: unknown) =>
    handleApiRequest(
      new Request(`${origin}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${tokenValue}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const agentOfCode = async (code: string) =>
    (
      await pool.query<{ agent_id: string }>(
        'SELECT agent_id FROM oauth_codes WHERE code_hash = $1',
        [sha256hex(code)],
      )
    ).rows[0]!.agent_id as string;

  it('forces code exchange against agent revoke on the agent row lock', async () => {
    // Dedicated account + client: the rounds mint drives, escrowed keys, agents,
    // and billing state that must never leak into the shared owner fixture.
    const ns = await dedicatedAccount('lock_agent');
    const raceClientId = (await json(await register([REDIRECT], `lock-agent-${suffix}`)))
      .client_id as string;
    await pool.query(
      `INSERT INTO billing_accounts (account_id, plan, subscription_status)
       VALUES ($1, 'developer', 'active')
       ON CONFLICT (account_id)
       DO UPDATE SET plan = 'developer', subscription_status = 'active'`,
      [ns.accountId],
    );
    try {
      for (let round = 0; round < 4; round += 1) {
        const { verifier, challenge } = pkce();
        const approved = await approve(
          raceClientId,
          challenge,
          {
            newDriveName: `lock-agent-${suffix}-${round}`,
            driveKey: newDriveKey(),
          },
          ns.userId,
        );
        expect(approved.status).toBe(200);
        const approvedBody = await json(approved);
        const code = codeOf(approvedBody.redirectUrl);
        const agentId = await agentOfCode(code);
        const roundStart = new Date();
        const locker = await holdLock('SELECT id FROM agents WHERE id = $1 FOR UPDATE', [agentId]);
        try {
          const exchangeReq = token(raceClientId, code, verifier);
          await waitForLockWaiters('%agents%', 1);
          const revokeReq = consoleCall(
            `/agents/${agentId}/revoke`,
            'POST',
            undefined,
            false,
            ns.userId,
          );
          // The second party queues on the account row the first already holds.
          await waitForLockWaiters('%FROM accounts%', 1);
          await locker.query('COMMIT');
          const [exchanged, revoked] = await Promise.all([exchangeReq, revokeReq]);
          expect(revoked.status).toBe(200);
          if (exchanged.status === 200) {
            // The exchange committed first; the revoke still takes the key back.
            const issued = await json(exchanged);
            const key = await pool.query<{ revoked_at: Date | null }>(
              'SELECT revoked_at FROM api_keys WHERE token_hash = $1',
              [sha256hex(issued.access_token)],
            );
            expect(key.rows[0]!.revoked_at).not.toBeNull();
          } else {
            expect((await json(exchanged)).error).toBe('invalid_grant');
          }
        } finally {
          await locker.query('ROLLBACK').catch(() => undefined);
          locker.release();
        }
        // No key minted during this round survives the revoke.
        const live = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM api_keys
            WHERE agent_id = $1 AND revoked_at IS NULL AND created_at > $2`,
          [agentId, roundStart],
        );
        expect(live.rows[0]!.n).toBe(0);
      }
    } finally {
      await purgeDedicatedAccount(ns.accountId);
      await pool.query('DELETE FROM oauth_clients WHERE id = $1', [raceClientId]);
    }
    expect(await accountRowCount(ns.accountId)).toBe(0);
  });

  it('forces code exchange against per-key revoke on the agent row lock', async () => {
    // Dedicated account + client: the rounds mint drives, escrowed keys, agents,
    // and billing state that must never leak into the shared owner fixture.
    const ns = await dedicatedAccount('lock_key');
    const raceClientId = (await json(await register([REDIRECT], `lock-key-${suffix}`)))
      .client_id as string;
    await pool.query(
      `INSERT INTO billing_accounts (account_id, plan, subscription_status)
       VALUES ($1, 'developer', 'active')
       ON CONFLICT (account_id)
       DO UPDATE SET plan = 'developer', subscription_status = 'active'`,
      [ns.accountId],
    );
    const manageToken = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    try {
      for (let round = 0; round < 3; round += 1) {
        // A fresh OAuth-bound key to revoke, plus the pending code that races it.
        const setup = pkce();
        const setupBody = await json(
          await approve(
            raceClientId,
            setup.challenge,
            {
              newDriveName: `lock-key-setup-${suffix}-${round}`,
              driveKey: newDriveKey(),
            },
            ns.userId,
          ),
        );
        const setupCode = codeOf(setupBody.redirectUrl);
        const setupToken = await json(await token(raceClientId, setupCode, setup.verifier));
        const keyRow = await pool.query<{ id: string; agent_id: string }>(
          'SELECT id, agent_id FROM api_keys WHERE token_hash = $1',
          [sha256hex(setupToken.access_token)],
        );
        const keyId = keyRow.rows[0]!.id as string;
        const agentId = keyRow.rows[0]!.agent_id as string;
        if (round === 0) {
          await pool.query(
            `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
             VALUES ($1,$2,'race-manage',$3,'{}'::uuid[],ARRAY['manage']::text[])`,
            [ns.accountId, agentId, sha256hex(manageToken)],
          );
        }
        const race = pkce();
        const raceBody = await json(
          await approve(
            raceClientId,
            race.challenge,
            {
              newDriveName: `lock-key-race-${suffix}-${round}`,
              driveKey: newDriveKey(),
            },
            ns.userId,
          ),
        );
        const raceCode = codeOf(raceBody.redirectUrl);
        // The exchange and the revoke must contend on the same agent row.
        expect(await agentOfCode(raceCode)).toBe(agentId);
        const locker = await holdLock('SELECT id FROM agents WHERE id = $1 FOR UPDATE', [agentId]);
        try {
          const revokeReq = apiCall(manageToken, `/keys/${keyId}`, 'DELETE');
          await waitForLockWaiters('%agents%', 1);
          const exchangeReq = token(raceClientId, raceCode, race.verifier);
          // The second party queues on the account row the first already holds.
          await waitForLockWaiters('%FROM accounts%', 1);
          await locker.query('COMMIT');
          const [revoked, exchanged] = await Promise.all([revokeReq, exchangeReq]);
          expect(revoked.status).toBe(200);
          const revokedKey = await pool.query<{ revoked_at: Date | null }>(
            'SELECT revoked_at FROM api_keys WHERE id = $1',
            [keyId],
          );
          expect(revokedKey.rows[0]!.revoked_at).not.toBeNull();
          if (exchanged.status === 200) {
            // The exchange won the agent lock: its code was already consumed, so
            // per-key revoke only took the named key — the new grant stays live.
            const issued = await json(exchanged);
            const minted = await pool.query<{ revoked_at: Date | null }>(
              'SELECT revoked_at FROM api_keys WHERE token_hash = $1',
              [sha256hex(issued.access_token)],
            );
            expect(minted.rows[0]!.revoked_at).toBeNull();
          } else {
            // Revoke won: it consumed the pending code for this OAuth client.
            expect((await json(exchanged)).error).toBe('invalid_grant');
          }
        } finally {
          await locker.query('ROLLBACK').catch(() => undefined);
          locker.release();
        }
      }
    } finally {
      await purgeDedicatedAccount(ns.accountId);
      await pool.query('DELETE FROM oauth_clients WHERE id = $1', [raceClientId]);
    }
    expect(await accountRowCount(ns.accountId)).toBe(0);
  });

  it('deletes the stored key wraps when the drive or the account is deleted', async () => {
    const second = await json(
      await approve(clientId, pkce().challenge, {
        newDriveName: 'Second',
        driveKey: newDriveKey(),
      }),
    );
    // The new drive's unexchanged code holds a wrap too.
    expect(await wraps()).toEqual(expect.arrayContaining([driveA, driveL, second.driveId]));

    const drive = await consoleCall(
      `/drives/${driveA}`,
      'DELETE',
      { confirmation: 'Assistant' },
      true,
    );
    expect(drive.status).toBe(202);
    expect(await wraps()).not.toContain(driveA);
    expect(await wraps()).toContain(driveL);

    const account = await consoleCall(
      '/account',
      'DELETE',
      { confirmation: 'DELETE MY ACCOUNT' },
      true,
    );
    expect(account.status).toBe(202);
    expect(await wraps()).toEqual([]);
  });
});
