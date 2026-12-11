import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleApiRequest, handleConsoleApiRequest } from './handler';
import { handleOAuthRequest } from './device';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const origin = 'http://localhost:3100';
process.env.AGENT_DRIVE_PUBLIC_URL = origin;
process.env.AGENT_DRIVE_MCP_SECRET = randomBytes(32).toString('base64url');
const suffix = randomUUID().replaceAll('-', '_');
const ownerUser = `audit_owner_${suffix}`;
const accountIds: string[] = [];
const startedCodes: string[] = [];
const deviceTokenGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');
let accountId = '';
let apiKeyId = '';
let apiKeyToken = '';
let ipCounter = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (response: Response) => (await response.json()) as Record<string, any>;
const nextIp = () => `203.0.113.${(ipCounter += 1)}`;
const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');

function consoleCall(path: string, method = 'GET', body?: unknown) {
  const headers = new Headers();
  if (method !== 'GET') headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleConsoleApiRequest(new Request(`${origin}/api/console${path}`, init), ownerUser);
}

function oauthPost(path: string, body: Record<string, unknown>, ip = nextIp()) {
  return handleOAuthRequest(
    new Request(`${origin}/api/oauth/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(body),
    }),
  );
}

function bearer(path: string, token: string, method = 'GET', body?: unknown) {
  return handleApiRequest(
    new Request(`${origin}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

const auditCount = async (where = '', params: unknown[] = []) =>
  Number(
    (await pool.query(`SELECT count(*)::int AS n FROM audit_events ${where}`, params)).rows[0]!.n,
  );
const failuresFor = (action: string) =>
  auditCount(`WHERE action = $1 AND outcome = 'failure'`, [action]);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  accountId = (await json(await consoleCall('/session'))).account.id;
  accountIds.push(accountId);
  const agent = await pool.query(
    'INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id',
    [accountId, `audit-agent-${suffix}`],
  );
  apiKeyToken = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  apiKeyId = (
    await pool.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'audit-regression',$3,'{}'::uuid[],ARRAY['read']::text[]) RETURNING id`,
      [accountId, agent.rows[0]!.id, sha256hex(apiKeyToken)],
    )
  ).rows[0]!.id as string;
});

afterAll(async () => {
  if (startedCodes.length)
    await pool.query('DELETE FROM device_authorizations WHERE user_code = ANY($1::text[])', [
      startedCodes,
    ]);
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  await pool.end();
});

describe('audit persistence boundary', () => {
  it('writes no audit rows for anonymous API and console failures, but logs safely', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const before = await auditCount();
      const bogus = `adk_bogus_${randomUUID().replaceAll('-', '')}`;
      for (const [method, path, body] of [
        ['GET', '/whoami', undefined],
        ['GET', '/whoami/extra', undefined],
        ['POST', '/drives', { name: 'x' }],
      ] as const) {
        const response = await bearer(path, bogus, method, body);
        expect(response.status).toBeGreaterThanOrEqual(400);
      }
      expect(
        (await handleConsoleApiRequest(new Request(`${origin}/api/console/whoami`), null)).status,
      ).toBe(401);
      // A malformed path is rejected before bearer authentication runs.
      expect(
        (
          await handleApiRequest(
            new Request(`${origin}/api/v1//whoami`, {
              headers: { authorization: `Bearer ${bogus}` },
            }),
          )
        ).status,
      ).toBe(404);
      expect(await auditCount()).toBe(before);
      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('unaudited');
      expect(logged).not.toContain(bogus);
      expect(logged).not.toContain('Bearer');
    } finally {
      warn.mockRestore();
    }
  });

  it('still audits authenticated failures', async () => {
    const missing = await bearer('/whoami/extra', apiKeyToken);
    expect(missing.status).toBe(404);
    const row = await pool.query(
      `SELECT outcome, http_status, api_key_id FROM audit_events
        WHERE api_key_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [apiKeyId],
    );
    expect(row.rows[0]).toMatchObject({ outcome: 'failure', http_status: 404 });
  });

  it('still audits an authenticated rate-limit rejection', async () => {
    await pool.query('DELETE FROM console_rate_limits WHERE account_id = $1', [accountId]);
    vi.stubEnv('CONSOLE_REQUESTS_PER_MINUTE', '1');
    try {
      expect((await consoleCall('/whoami')).status).toBe(200);
      expect((await consoleCall('/whoami')).status).toBe(429);
      const row = await pool.query(
        `SELECT outcome, error_code, http_status FROM audit_events
          WHERE account_id = $1 AND error_code = 'rate_limited'
          ORDER BY created_at DESC LIMIT 1`,
        [accountId],
      );
      expect(row.rows[0]).toMatchObject({ outcome: 'failure', http_status: 429 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bounds OAuth endpoint audit rows to successful issuance records', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const before = {
        token: await failuresFor('device.token'),
        authorize: await failuresFor('device.authorize'),
        register: await failuresFor('oauth.register'),
        unknown: await failuresFor('unknown'),
        success: await auditCount(`WHERE action = 'device.authorize' AND outcome = 'success'`),
      };
      const secretDeviceCode = `dc-secret-${randomUUID()}`;
      expect(
        (
          await oauthPost('token', {
            grant_type: deviceTokenGrant,
            device_code: secretDeviceCode,
          })
        ).status,
      ).toBe(400);
      expect((await oauthPost('token', { grant_type: 'password' })).status).toBe(400);
      expect(
        (
          await oauthPost('device_authorization', {
            client_name: '',
            public_key: publicKey,
          })
        ).status,
      ).toBe(400);
      expect((await oauthPost('register', { redirect_uris: 'nope' })).status).toBe(400);
      expect((await oauthPost('bogus-endpoint', {})).status).toBe(404);
      expect(await failuresFor('device.token')).toBe(before.token);
      expect(await failuresFor('device.authorize')).toBe(before.authorize);
      expect(await failuresFor('oauth.register')).toBe(before.register);
      expect(await failuresFor('unknown')).toBe(before.unknown);

      // Successful public issuance still writes its receipt.
      const started = await oauthPost('device_authorization', {
        client_name: `audit-${suffix}`,
        public_key: publicKey,
      });
      expect(started.status).toBe(200);
      const body = await json(started);
      startedCodes.push(body.user_code as string);
      expect(await auditCount(`WHERE action = 'device.authorize' AND outcome = 'success'`)).toBe(
        before.success + 1,
      );

      const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('unaudited');
      expect(logged).not.toContain(secretDeviceCode);
    } finally {
      warn.mockRestore();
    }
  });
});
