import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { POST } from '../../app/api/partner/accounts/route';
import { POST as REVOKE } from '../../app/api/partner/accounts/revoke/route';
import { handleApiRequest } from './handler';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const root = 'http://agent-drive.test';
const secret = `partner-secret-${randomUUID()}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const accountIds = new Set<string>();
const partnerUsers: string[] = [];

type Provisioned = {
  account_id: string;
  agent_id: string;
  drive_id: string;
  api_key: string;
  scopes: string[];
  plan: string;
  created: boolean;
};

function provisionRequest(body: unknown, authorization: string | null = `Bearer ${secret}`) {
  return POST(
    new Request(`${root}/api/partner/accounts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization === null ? {} : { authorization }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

function revokeRequest(body: unknown, authorization = `Bearer ${secret}`) {
  return REVOKE(
    new Request(`${root}/api/partner/accounts/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization },
      body: JSON.stringify(body),
    }),
  );
}

async function provision(partnerUserId: string, extra: Record<string, unknown> = {}) {
  const response = await provisionRequest({ partner_user_id: partnerUserId, ...extra });
  expect(response.status).toBe(200);
  const body = (await response.json()) as Provisioned;
  accountIds.add(body.account_id);
  return body;
}

function newPartnerUser() {
  const id = `fp_${randomUUID().replaceAll('-', '')}`;
  partnerUsers.push(id);
  return id;
}

function bearer(key: string, path: string, method = 'GET') {
  return handleApiRequest(
    new Request(`${root}/api/v1/${path}`, { method, headers: { authorization: `Bearer ${key}` } }),
  );
}

beforeAll(async () => {
  await migrate(drizzle(pool), {
    migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
  });
});

const savedPartners = process.env.AGENT_DRIVE_PARTNERS;
afterEach(() => {
  process.env.AGENT_DRIVE_PARTNERS = `freepi:${sha(secret)}`;
});
process.env.AGENT_DRIVE_PARTNERS = `freepi:${sha(secret)}`;

afterAll(async () => {
  if (savedPartners === undefined) delete process.env.AGENT_DRIVE_PARTNERS;
  else process.env.AGENT_DRIVE_PARTNERS = savedPartners;
  for (const id of accountIds) {
    await pool.query('DELETE FROM audit_events WHERE account_id = $1', [id]);
    await pool.query('DELETE FROM accounts WHERE id = $1', [id]);
  }
  await pool.query('DELETE FROM partner_rate_limits WHERE partner = $1', ['freepi']);
  await pool.end();
});

describe('POST /api/partner/accounts', () => {
  it('creates an account, billing row, agent and drive on the first call', async () => {
    const userId = newPartnerUser();
    const body = await provision(userId, { key_label: 'laptop' });
    expect(body.created).toBe(true);
    expect(body.plan).toBe('free');
    expect(body.scopes).toEqual(['read', 'write', 'delete', 'share']);
    expect(body.api_key).toMatch(/^adk_[0-9a-f]{64}$/u);

    const account = await pool.query(
      `SELECT a.name, a.external_clerk_user_id, a.external_partner, a.external_partner_user_id, b.plan,
              b.storage_limit_bytes
         FROM accounts a JOIN billing_accounts b ON b.account_id = a.id WHERE a.id = $1`,
      [body.account_id],
    );
    expect(account.rows[0]).toMatchObject({
      name: 'FreePi workspace',
      external_clerk_user_id: null,
      external_partner: 'freepi',
      external_partner_user_id: userId,
      plan: 'free',
      storage_limit_bytes: null,
    });
    const agent = await pool.query('SELECT name, account_id FROM agents WHERE id = $1', [
      body.agent_id,
    ]);
    expect(agent.rows[0]).toEqual({ name: 'free-pi-cli', account_id: body.account_id });
    const drive = await pool.query('SELECT name, account_id FROM drives WHERE id = $1', [
      body.drive_id,
    ]);
    expect(drive.rows[0]).toEqual({ name: 'freepi', account_id: body.account_id });

    const key = await pool.query(
      'SELECT token_hash, drive_ids, scopes, label, agent_id FROM api_keys WHERE account_id = $1',
      [body.account_id],
    );
    expect(key.rows).toEqual([
      {
        token_hash: sha(body.api_key),
        drive_ids: [body.drive_id],
        scopes: ['read', 'write', 'delete', 'share'],
        label: 'laptop',
        agent_id: body.agent_id,
      },
    ]);
    const audit = await pool.query(
      'SELECT action, outcome FROM audit_events WHERE account_id = $1 ORDER BY action',
      [body.account_id],
    );
    expect(audit.rows).toEqual([
      { action: 'partner.account.create', outcome: 'success' },
      { action: 'partner.keys.create', outcome: 'success' },
    ]);
  });

  it('reuses the account on later calls and mints a different key each time', async () => {
    const userId = newPartnerUser();
    const first = await provision(userId);
    const second = await provision(userId);
    expect(second.created).toBe(false);
    expect(second.account_id).toBe(first.account_id);
    expect(second.agent_id).toBe(first.agent_id);
    expect(second.drive_id).toBe(first.drive_id);
    expect(second.api_key).not.toBe(first.api_key);
    const active = await pool.query(
      'SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL',
      [first.account_id],
    );
    expect(active.rows[0].n).toBe(2);
  });

  it('returns a key that works on its drive only and has no manage rights', async () => {
    const body = await provision(newPartnerUser());
    const list = await bearer(body.api_key, `drives/${body.drive_id}/list`);
    expect(list.status).toBe(200);

    const other = await provision(newPartnerUser());
    const foreign = await bearer(body.api_key, `drives/${other.drive_id}/list`);
    expect(foreign.status).toBe(403);

    for (const path of ['keys', 'agents']) {
      const denied = await bearer(body.api_key, path);
      expect(denied.status).toBe(403);
    }
    const createDrive = await handleApiRequest(
      new Request(`${root}/api/v1/drives`, {
        method: 'POST',
        headers: { authorization: `Bearer ${body.api_key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'extra' }),
      }),
    );
    expect(createDrive.status).toBe(403);
  });

  it('rejects a missing or wrong secret with 401', async () => {
    const userId = newPartnerUser();
    for (const authorization of [
      null,
      'Bearer wrong-secret',
      `Basic ${secret}`,
      `Bearer ${secret}x`,
    ]) {
      const response = await provisionRequest({ partner_user_id: userId }, authorization);
      expect(response.status).toBe(401);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'unauthorized',
      );
    }
    const rows = await pool.query('SELECT 1 FROM accounts WHERE external_partner_user_id = $1', [
      userId,
    ]);
    expect(rows.rowCount).toBe(0);
  });

  it('returns 404 when no partners are configured', async () => {
    for (const value of [undefined, '']) {
      if (value === undefined) delete process.env.AGENT_DRIVE_PARTNERS;
      else process.env.AGENT_DRIVE_PARTNERS = value;
      const response = await provisionRequest({ partner_user_id: newPartnerUser() });
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('not_found');
    }
  });

  it('rejects a bad body with 400', async () => {
    const bad = [
      {},
      { partner_user_id: '' },
      { partner_user_id: 'has space' },
      { partner_user_id: 'a'.repeat(129) },
      { partner_user_id: 'ok/../x' },
      { partner_user_id: 42 },
      { partner_user_id: 'fine', key_label: 'x'.repeat(65) },
      { partner_user_id: 'fine', key_label: 'line\nbreak' },
      { partner_user_id: 'fine', extra: true },
      'not json',
      '[]',
    ];
    for (const body of bad) {
      const response = await provisionRequest(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'validation_error',
      );
    }
  });

  it('creates exactly one account for concurrent first calls', async () => {
    const userId = newPartnerUser();
    const results = await Promise.all(Array.from({ length: 5 }, () => provision(userId)));
    expect(new Set(results.map((r) => r.account_id)).size).toBe(1);
    expect(new Set(results.map((r) => r.drive_id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const accounts = await pool.query(
      `SELECT count(*)::int AS n FROM accounts WHERE external_partner = 'freepi' AND external_partner_user_id = $1`,
      [userId],
    );
    expect(accounts.rows[0].n).toBe(1);
  });

  it('revokes the oldest active key when minting the 11th', async () => {
    const userId = newPartnerUser();
    const keys: string[] = [];
    for (let i = 0; i < 11; i += 1) keys.push((await provision(userId)).api_key);
    const rows = await pool.query(
      `SELECT k.token_hash, k.revoked_at IS NOT NULL AS revoked
         FROM api_keys k JOIN accounts a ON a.id = k.account_id
        WHERE a.external_partner_user_id = $1`,
      [userId],
    );
    expect(rows.rows.filter((row) => !row.revoked)).toHaveLength(10);
    const revoked = rows.rows.filter((row) => row.revoked).map((row) => row.token_hash);
    expect(revoked).toEqual([sha(keys[0]!)]);
    expect((await bearer(keys[0]!, 'whoami')).status).toBe(401);
    expect((await bearer(keys[10]!, 'whoami')).status).toBe(200);
  });

  it('revokes every active key of one partner user and leaves others alone', async () => {
    const userId = newPartnerUser();
    const first = await provision(userId);
    const second = await provision(userId);
    const bystander = await provision(newPartnerUser());

    const denied = await revokeRequest({ partner_user_id: userId }, 'Bearer wrong-secret');
    expect(denied.status).toBe(401);
    expect((await bearer(first.api_key, 'whoami')).status).toBe(200);

    const response = await revokeRequest({ partner_user_id: userId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: 2 });
    expect((await bearer(first.api_key, 'whoami')).status).toBe(401);
    expect((await bearer(second.api_key, 'whoami')).status).toBe(401);
    expect((await bearer(bystander.api_key, 'whoami')).status).toBe(200);
    const audit = await pool.query(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE account_id = $1 AND action = 'partner.keys.revoke'`,
      [first.account_id],
    );
    expect(audit.rows[0].n).toBe(2);

    const again = await revokeRequest({ partner_user_id: userId });
    expect(await again.json()).toEqual({ revoked: 0 });
    const unknown = await revokeRequest({ partner_user_id: newPartnerUser() });
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ revoked: 0 });
    expect((await revokeRequest({ partner_user_id: 'bad id' })).status).toBe(400);

    // Provisioning again after a revoke mints a working key on the same account.
    const after = await provision(userId);
    expect(after.account_id).toBe(first.account_id);
    expect((await bearer(after.api_key, 'whoami')).status).toBe(200);
  });
});
