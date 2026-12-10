import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleApiRequest, handleConsoleApiRequest } from './handler';
import { handleOAuthRequest } from './device';
import { handleMcpRequest, metadataResponse } from './remote-mcp';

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

function consoleCall(path: string, method = 'GET', body?: unknown, reverified = false) {
  const headers = new Headers();
  if (method !== 'GET') headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleConsoleApiRequest(
    new Request(`${origin}/api/console${path}`, init),
    ownerUser,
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
) {
  return consoleCall('/oauth/approve', 'POST', {
    params: authParams(clientId, challenge),
    ...target,
  });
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

let clientId = '';
let driveA = '';
let keyA = '';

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
    const escrow = await pool.query('SELECT wrapped FROM mcp_drive_keys WHERE drive_id = $1', [
      driveA,
    ]);
    expect(escrow.rows[0].wrapped).not.toContain(keyA);
    const code = codeOf(body.redirectUrl);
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
      'SELECT scopes, drive_ids, oauth_client_id, revoked_at FROM api_keys WHERE token_hash = $1',
      [createHash('sha256').update(tokenBody.access_token).digest('hex')],
    );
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
    const revoked = await pool.query('SELECT revoked_at FROM api_keys WHERE token_hash = $1', [
      createHash('sha256').update(tokenBody.access_token).digest('hex'),
    ]);
    expect(revoked.rows[0].revoked_at).not.toBeNull();
  });

  it('rejects a PKCE mismatch and burns the code', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
    );
    const wrong = await token(clientId, code, pkce().verifier);
    expect((await json(wrong)).error).toBe('invalid_grant');
    expect((await json(await token(clientId, code, verifier))).error).toBe('invalid_grant');
  });

  it('rejects a wrong redirect_uri, a wrong client and a wrong resource', async () => {
    for (const extra of [
      { redirect_uri: 'https://claude.ai/other' },
      { client_id: (await json(await register([REDIRECT], 'oauth-test-other'))).client_id },
    ]) {
      const { verifier, challenge } = pkce();
      const code = codeOf(
        (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
      );
      expect((await json(await token(clientId, code, verifier, extra))).error).toBe(
        'invalid_grant',
      );
    }
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
    );
    const target = await token(clientId, code, verifier, { resource: 'https://evil.example/mcp' });
    expect((await json(target)).error).toBe('invalid_target');
  });

  it('rejects an expired code', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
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
        (await json(await approve(clientId, first.challenge, { driveId: driveA }))).redirectUrl,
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
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
    );
    expect((await consoleCall(`/keys/${key.rows[0].id}`, 'DELETE')).status).toBe(200);
    expect((await json(await token(clientId, code, verifier))).error).toBe('invalid_grant');
  });

  it('cancels unredeemed codes when the agent is revoked', async () => {
    const { verifier, challenge } = pkce();
    const code = codeOf(
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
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

  it('never replaces an escrowed key with a different one', async () => {
    const { challenge } = pkce();
    const response = await approve(clientId, challenge, {
      driveId: driveA,
      driveKey: newDriveKey(),
    });
    expect(response.status).toBe(409);
    expect((await approve(clientId, challenge, { driveId: driveA, driveKey: keyA })).status).toBe(
      200,
    );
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
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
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

  it('verifies a key for a drive that has files before escrowing it', async () => {
    await pool.query('DELETE FROM mcp_drive_keys WHERE drive_id = $1', [driveA]);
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
      (await json(await approve(clientId, challenge, { driveId: driveA }))).redirectUrl,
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

// Last: these delete the drive and the account the tests above use.
describe('deletion', () => {
  const escrowed = async () =>
    (
      await pool.query('SELECT drive_id FROM mcp_drive_keys WHERE account_id = $1', [accountId])
    ).rows.map((row) => row.drive_id as string);

  it('deletes the escrowed key when the drive or the account is deleted', async () => {
    const second = await json(
      await approve(clientId, pkce().challenge, {
        newDriveName: 'Second',
        driveKey: newDriveKey(),
      }),
    );
    expect((await escrowed()).sort()).toEqual([driveA, second.driveId].sort());

    const drive = await consoleCall(
      `/drives/${driveA}`,
      'DELETE',
      { confirmation: 'Assistant' },
      true,
    );
    expect(drive.status).toBe(202);
    expect(await escrowed()).toEqual([second.driveId]);

    const account = await consoleCall(
      '/account',
      'DELETE',
      { confirmation: 'DELETE MY ACCOUNT' },
      true,
    );
    expect(account.status).toBe(202);
    expect(await escrowed()).toEqual([]);
  });
});
