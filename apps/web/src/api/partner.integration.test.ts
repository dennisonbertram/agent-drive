import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { POST } from '../../app/api/partner/accounts/route';
import { POST as REVOKE } from '../../app/api/partner/accounts/revoke/route';
import { GET as USAGE } from '../../app/api/partner/usage/route';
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

/** Inserts an active key as the console would make it (partner NULL); returns its token hash. */
async function consoleKey(partnerUserId: string) {
  const hash = sha(`console-${randomUUID()}`);
  await pool.query(
    `INSERT INTO api_keys (account_id, agent_id, label, token_hash, scopes)
     SELECT a.id, g.id, 'made in console', $2, ARRAY['read']
       FROM accounts a JOIN agents g ON g.account_id = a.id
      WHERE a.external_partner = 'freepi' AND a.external_partner_user_id = $1 LIMIT 1`,
    [partnerUserId, hash],
  );
  return hash;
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
    await pool.query('DELETE FROM billing_egress_events WHERE account_id = $1', [id]);
    await pool.query(
      'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [id],
    );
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

  describe('key refresh (drive_id)', () => {
    const accountsOf = async (userId: string) =>
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM accounts
            WHERE external_partner = 'freepi' AND external_partner_user_id = $1`,
          [userId],
        )
      ).rows[0]!.n;
    const errorOf = async (response: Response) =>
      ((await response.json()) as { error: { code: string; message: string } }).error;

    it('mints a new key for the same drive and account', async () => {
      const userId = newPartnerUser();
      const first = await provision(userId);
      const again = await provision(userId, { drive_id: first.drive_id });
      expect(again).toMatchObject({
        account_id: first.account_id,
        drive_id: first.drive_id,
        created: false,
      });
      expect(again.api_key).not.toBe(first.api_key);
      // The same UUID in upper case names the same drive.
      const upper = await provision(userId, { drive_id: first.drive_id.toUpperCase() });
      expect(upper.drive_id).toBe(first.drive_id);
      expect((await bearer(again.api_key, `drives/${first.drive_id}/list`)).status).toBe(200);
    });

    it('answers 410 gone and creates nothing when the account was purged or never existed', async () => {
      const userId = newPartnerUser();
      const first = await provision(userId);
      // What the account purge leaves: no account row at all.
      await pool.query('DELETE FROM audit_events WHERE account_id = $1', [first.account_id]);
      await pool.query('DELETE FROM accounts WHERE id = $1', [first.account_id]);
      const refresh = await provisionRequest({ partner_user_id: userId, drive_id: first.drive_id });
      expect(refresh.status).toBe(410);
      expect((await errorOf(refresh)).code).toBe('gone');
      expect(await accountsOf(userId)).toBe(0);

      const stranger = newPartnerUser();
      const unknown = await provisionRequest({
        partner_user_id: stranger,
        drive_id: randomUUID(),
      });
      expect(unknown.status).toBe(410);
      expect(await accountsOf(stranger)).toBe(0);

      // Without drive_id the call is first setup, as before: a new account.
      const setup = await provision(userId);
      expect(setup.created).toBe(true);
      expect(setup.account_id).not.toBe(first.account_id);
    });

    it('answers 410 gone when the partner drive was deleted or is not the one named', async () => {
      const userId = newPartnerUser();
      const first = await provision(userId);
      const other = await provisionRequest({ partner_user_id: userId, drive_id: randomUUID() });
      expect(other.status).toBe(410);
      await pool.query('UPDATE drives SET deleting_at = now() WHERE id = $1', [first.drive_id]);
      for (const body of [{ drive_id: first.drive_id }, {}]) {
        const response = await provisionRequest({ partner_user_id: userId, ...body });
        expect(response.status, JSON.stringify(body)).toBe(410);
        expect((await errorOf(response)).code).toBe('gone');
      }
      const keys = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1',
        [first.account_id],
      );
      expect(keys.rows[0]!.n).toBe(1);
    });

    it('answers 409 account_deleting while the account is being deleted', async () => {
      const userId = newPartnerUser();
      const first = await provision(userId);
      await pool.query('UPDATE accounts SET deleting_at = now() WHERE id = $1', [first.account_id]);
      for (const body of [{ drive_id: first.drive_id }, {}]) {
        const response = await provisionRequest({ partner_user_id: userId, ...body });
        expect(response.status, JSON.stringify(body)).toBe(409);
        expect((await errorOf(response)).code).toBe('account_deleting');
      }
    });

    it('rejects a drive_id that is not a UUID with 400', async () => {
      for (const drive_id of ['x', 7, null]) {
        const response = await provisionRequest({ partner_user_id: newPartnerUser(), drive_id });
        expect(response.status, String(drive_id)).toBe(400);
      }
    });
  });

  it('revokes the oldest active key when minting the 11th', async () => {
    const userId = newPartnerUser();
    const keys: string[] = [];
    keys.push((await provision(userId)).api_key);
    // A key the owner made in the console (no partner) is older than all but one partner key and
    // must survive the cap.
    const ownerKey = await consoleKey(userId);
    for (let i = 1; i < 11; i += 1) keys.push((await provision(userId)).api_key);
    const rows = await pool.query(
      `SELECT k.token_hash, k.revoked_at IS NOT NULL AS revoked
         FROM api_keys k JOIN accounts a ON a.id = k.account_id
        WHERE a.external_partner_user_id = $1`,
      [userId],
    );
    expect(rows.rows.filter((row) => !row.revoked)).toHaveLength(11);
    const revoked = rows.rows.filter((row) => row.revoked).map((row) => row.token_hash);
    expect(revoked).toEqual([sha(keys[0]!)]);
    expect(rows.rows.find((row) => row.token_hash === ownerKey)?.revoked).toBe(false);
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

    const ownerKey = await consoleKey(userId);
    const response = await revokeRequest({ partner_user_id: userId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: 2 });
    const owner = await pool.query('SELECT revoked_at FROM api_keys WHERE token_hash = $1', [
      ownerKey,
    ]);
    expect(owner.rows[0]?.revoked_at).toBeNull();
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

type Usage = {
  partner: string;
  generated_at: string;
  accounts: { total: number; new_by_day: { date: string; count: number }[] };
  active: { accounts_7d: number; accounts_30d: number };
  storage: { bytes: string; files: number };
  this_month: { operations: string; egress_bytes: string | null };
  top_accounts: {
    partner_user_id: string;
    storage_bytes: string;
    files: number;
    last_active_at: string | null;
  }[];
};

function usageRequest(authorization = `Bearer ${secret}`) {
  return USAGE(new Request(`${root}/api/partner/usage`, { headers: { authorization } }));
}

async function usage() {
  const response = await usageRequest();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return (await response.json()) as Usage;
}

async function addFile(
  target: { drive_id: string; agent_id: string },
  path: string,
  sizes: string[],
  deleted = false,
) {
  const file = await pool.query('INSERT INTO files (drive_id, path) VALUES ($1, $2) RETURNING id', [
    target.drive_id,
    path,
  ]);
  for (const size of sizes)
    await pool.query(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1, $2, $3, $4::bigint, 'wrapped', $5)`,
      [file.rows[0].id, target.drive_id, `objects/${randomUUID()}`, size, target.agent_id],
    );
  if (deleted)
    await pool.query('UPDATE files SET deleted_at = now() WHERE id = $1', [file.rows[0].id]);
}

const meteringEnv = {
  BILLING_DRIVE_MONTH_CENTS: '100',
  BILLING_STORAGE_GIB_MONTH_CENTS: '2',
  BILLING_EGRESS_GIB_CENTS: '9',
  BILLING_OPERATIONS_1000_CENTS: '1',
  S3_LOGS_BUCKET: 'agent-drive-test-logs',
  S3_LOGS_PREFIX: 'access/',
};

async function withEgressMetering<T>(run: () => Promise<T>) {
  const saved = Object.fromEntries(Object.keys(meteringEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, meteringEnv);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const utcDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe('GET /api/partner/usage', () => {
  it("reports only this partner's live accounts, aggregated", async () => {
    const before = await withEgressMetering(usage);

    // Big: more than 2^53 bytes, so the totals must stay decimal strings. Active today.
    const big = await provision(newPartnerUser());
    const bigUser = partnerUsers.at(-1)!;
    await addFile(big, '/a', ['9007199254740993']);
    await addFile(big, '/b', ['10', '20']); // two versions, one live file
    await addFile(big, '/gone', ['5'], true); // trashed: bytes count, file does not
    expect((await bearer(big.api_key, `drives/${big.drive_id}/list`)).status).toBe(200);
    await pool.query(
      `INSERT INTO billing_egress_events (id, account_id, agent_id, drive_id, object_key, bytes_sent, occurred_at)
       VALUES ($1, $2, $3, $4, 'objects/x', 7000, now())`,
      [`test:${randomUUID()}`, big.account_id, big.agent_id, big.drive_id],
    );

    // Small: created three days ago, last file operation ten days ago. That operation is a rename
    // replay: it counts as activity but is not a billed operation.
    const small = await provision(newPartnerUser());
    const smallUser = partnerUsers.at(-1)!;
    await addFile(small, '/s', ['3']);
    await pool.query("UPDATE accounts SET created_at = now() - interval '3 days' WHERE id = $1", [
      small.account_id,
    ]);
    await pool.query(
      `INSERT INTO audit_events (api_key_id, account_id, agent_id, action, outcome, http_status, created_at)
       SELECT k.id, k.account_id, k.agent_id, 'drive.rename.replay', 'success', 200,
              now() - interval '10 days'
         FROM api_keys k WHERE k.account_id = $1 AND k.partner = 'freepi'`,
      [small.account_id],
    );

    // Excluded: an account being deleted, and an ordinary (non-partner) account.
    const deleting = await provision(newPartnerUser());
    await addFile(deleting, '/d', ['100000']);
    await pool.query('UPDATE accounts SET deleting_at = now() WHERE id = $1', [
      deleting.account_id,
    ]);
    const plain = await pool.query<{ id: string }>(
      'INSERT INTO accounts (name) VALUES ($1) RETURNING id',
      [`plain-${randomUUID()}`],
    );
    accountIds.add(plain.rows[0]!.id);
    const plainAgent = await pool.query<{ id: string }>(
      "INSERT INTO agents (account_id, name) VALUES ($1, 'a') RETURNING id",
      [plain.rows[0]!.id],
    );
    const plainDrive = await pool.query<{ id: string }>(
      "INSERT INTO drives (account_id, name) VALUES ($1, 'd') RETURNING id",
      [plain.rows[0]!.id],
    );
    await addFile({ drive_id: plainDrive.rows[0]!.id, agent_id: plainAgent.rows[0]!.id }, '/p', [
      '99999999999999999',
    ]);

    // Another partner's live account, inserted directly (it is not in the PROFILES allowlist).
    // It is bigger and more active than anything above, so any leak shows in the figures below.
    const otherUser = `other_${randomUUID()}`;
    const other = await pool.query<{ id: string }>(
      `INSERT INTO accounts (name, external_partner, external_partner_user_id)
       VALUES ('other', 'otherpartner', $1) RETURNING id`,
      [otherUser],
    );
    const otherId = other.rows[0]!.id;
    accountIds.add(otherId);
    const otherAgent = await pool.query<{ id: string }>(
      "INSERT INTO agents (account_id, name) VALUES ($1, 'a') RETURNING id",
      [otherId],
    );
    const otherDrive = await pool.query<{ id: string }>(
      "INSERT INTO drives (account_id, name) VALUES ($1, 'd') RETURNING id",
      [otherId],
    );
    const otherTarget = { drive_id: otherDrive.rows[0]!.id, agent_id: otherAgent.rows[0]!.id };
    await addFile(otherTarget, '/o', ['88888888888888888']);
    await pool.query(
      `INSERT INTO audit_events (account_id, agent_id, action, outcome, http_status)
       VALUES ($1, $2, 'drive.get', 'success', 200)`,
      [otherId, otherTarget.agent_id],
    );
    await pool.query(
      `INSERT INTO billing_egress_events (id, account_id, agent_id, drive_id, object_key, bytes_sent, occurred_at)
       VALUES ($1, $2, $3, $4, 'objects/o', 123456, now())`,
      [`test:${randomUUID()}`, otherId, otherTarget.agent_id, otherTarget.drive_id],
    );

    const after = await withEgressMetering(usage);
    expect(after.partner).toBe('freepi');
    const generatedAt = Date.parse(after.generated_at);
    expect(Math.abs(Date.now() - generatedAt)).toBeLessThan(60_000);
    expect(after.accounts.total - before.accounts.total).toBe(2);

    const days = after.accounts.new_by_day;
    expect(days).toHaveLength(30);
    expect(days.map((day) => day.date)).toEqual(
      Array.from({ length: 30 }, (_, index) => utcDay(index - 29)),
    );
    const countOn = (u: Usage, date: string) =>
      u.accounts.new_by_day.find((day) => day.date === date)?.count ?? 0;
    expect(countOn(after, utcDay(0)) - countOn(before, utcDay(0))).toBe(1);
    expect(countOn(after, utcDay(-3)) - countOn(before, utcDay(-3))).toBe(1);

    expect(after.active.accounts_7d - before.active.accounts_7d).toBe(1);
    expect(after.active.accounts_30d - before.active.accounts_30d).toBe(2);

    expect(BigInt(after.storage.bytes) - BigInt(before.storage.bytes)).toBe(
      9007199254740993n + 10n + 20n + 5n + 3n,
    );
    expect(after.storage.files - before.storage.files).toBe(3);
    expect(BigInt(after.this_month.egress_bytes!) - BigInt(before.this_month.egress_bytes!)).toBe(
      7000n,
    );
    // Requests made with partner keys only: two partner.keys.create events plus one drive.list.
    // Account creation has no key, and the rename replay is not billed.
    expect(BigInt(after.this_month.operations) - BigInt(before.this_month.operations)).toBe(3n);

    expect(after.top_accounts.length).toBeLessThanOrEqual(20);
    expect(after.top_accounts[0]).toMatchObject({
      partner_user_id: bigUser,
      storage_bytes: '9007199254741028',
      files: 2,
    });
    expect(Date.now() - Date.parse(after.top_accounts[0]!.last_active_at!)).toBeLessThan(60_000);
    const sizes = after.top_accounts.map((row) => BigInt(row.storage_bytes));
    expect(sizes).toEqual([...sizes].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));
    const smallRow = after.top_accounts.find((row) => row.partner_user_id === smallUser);
    if (smallRow) {
      expect(smallRow).toMatchObject({ storage_bytes: '3', files: 1 });
      expect(Date.now() - Date.parse(smallRow.last_active_at!)).toBeGreaterThan(9 * 86_400_000);
    }
    const ids = after.top_accounts.map((row) => row.partner_user_id);
    expect(ids).not.toContain(partnerUsers.at(-1)); // the deleting account
    expect(ids).not.toContain(otherUser);
    expect(JSON.stringify(after)).not.toContain(otherUser);
  });

  it('reports egress as null when egress metering is not configured', async () => {
    const body = await usage();
    expect(body.this_month.egress_bytes).toBeNull();
    expect(typeof body.this_month.operations).toBe('string');
  });

  it('rejects a wrong secret with 401 and returns 404 when unconfigured', async () => {
    const denied = await usageRequest('Bearer wrong-secret');
    expect(denied.status).toBe(401);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('unauthorized');
    delete process.env.AGENT_DRIVE_PARTNERS;
    const missing = await usageRequest();
    expect(missing.status).toBe(404);
  });
});
