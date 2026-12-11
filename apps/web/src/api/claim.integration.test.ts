import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { POST as PROVISION } from '../../app/api/partner/accounts/route';
import { POST as CLAIM_LINK } from '../../app/api/partner/accounts/claim-link/route';
import { GET as USAGE } from '../../app/api/partner/usage/route';
import { claimPreview, confirmClaim, handleClaimRequest } from './claim';
import { runDeletionMaintenance } from './deletion';
import { handleApiRequest, handleConsoleApiRequest } from './handler';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const root = 'http://agent-drive.test';
const secret = `partner-secret-${randomUUID()}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const accountIds = new Set<string>();
const clerkUsers: string[] = [];
const saved = {
  partners: process.env.AGENT_DRIVE_PARTNERS,
  publicUrl: process.env.AGENT_DRIVE_PUBLIC_URL,
  consoleLimit: process.env.CONSOLE_REQUESTS_PER_MINUTE,
};

function partnerPost(
  route: typeof CLAIM_LINK,
  path: string,
  body: unknown,
  authorization = `Bearer ${secret}`,
) {
  return route(
    new Request(`${root}/api/partner/accounts${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization },
      body: JSON.stringify(body),
    }),
  );
}

async function claimLink(partnerUserId: string, displayName?: string) {
  const response = await partnerPost(CLAIM_LINK, '/claim-link', {
    partner_user_id: partnerUserId,
    ...(displayName === undefined ? {} : { display_name: displayName }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = (await response.json()) as { url: string; expires_at: string };
  const token = new URLSearchParams(new URL(body.url).hash.slice(1)).get('t')!;
  const accountId = await accountOf(partnerUserId);
  accountIds.add(accountId);
  return { ...body, token, accountId };
}

async function provision(partnerUserId: string, extra: Record<string, unknown> = {}) {
  const response = await partnerPost(PROVISION, '', { partner_user_id: partnerUserId, ...extra });
  const body = (await response.json()) as {
    account_id: string;
    drive_id: string;
    api_key: string;
    created: boolean;
  };
  if (response.status === 200) accountIds.add(body.account_id);
  return { status: response.status, body };
}

async function accountOf(partnerUserId: string) {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM accounts WHERE external_partner = 'freepi' AND external_partner_user_id = $1",
    [partnerUserId],
  );
  return rows[0]!.id;
}

async function owner(accountId: string) {
  const { rows } = await pool.query<{
    external_clerk_user_id: string | null;
    external_partner: string | null;
    external_partner_user_id: string | null;
  }>(
    'SELECT external_clerk_user_id, external_partner, external_partner_user_id FROM accounts WHERE id = $1',
    [accountId],
  );
  return rows[0]!;
}

const newPartnerUser = () => `fp_${randomUUID().replaceAll('-', '')}`;
function newClerkUser() {
  const id = `user_${randomUUID().replaceAll('-', '')}`;
  clerkUsers.push(id);
  return id;
}

/** An account the console auto-created for this login: the console agent and a Free billing row. */
async function consoleAccount(userId: string) {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO accounts (name, external_clerk_user_id) VALUES ('Personal workspace', $1) RETURNING id",
    [userId],
  );
  const id = rows[0]!.id;
  accountIds.add(id);
  await pool.query("INSERT INTO agents (account_id, name) VALUES ($1, '__console__')", [id]);
  await pool.query('INSERT INTO billing_accounts (account_id) VALUES ($1)', [id]);
  return id;
}

async function exists(accountId: string) {
  return !!(await pool.query('SELECT 1 FROM accounts WHERE id = $1', [accountId])).rowCount;
}

function bearer(key: string, path: string) {
  return handleApiRequest(
    new Request(`${root}/api/v1/${path}`, { headers: { authorization: `Bearer ${key}` } }),
  );
}

/** A drive with one live file and version in it; the object key uses the given account prefix. */
async function addFile(
  accountId: string,
  driveId: string,
  path: string,
  prefixAccount = accountId,
) {
  const agent = await pool.query<{ id: string }>(
    'SELECT id FROM agents WHERE account_id = $1 ORDER BY created_at LIMIT 1',
    [accountId],
  );
  const file = await pool.query<{ id: string }>(
    'INSERT INTO files (drive_id, path) VALUES ($1, $2) RETURNING id',
    [driveId, path],
  );
  const versionId = randomUUID();
  await pool.query(
    `INSERT INTO versions (id, file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
     VALUES ($1, $2, $3, $4, 42, 'wrapped', $5)`,
    [
      versionId,
      file.rows[0]!.id,
      driveId,
      `objects/${prefixAccount}/${driveId}/${versionId}`,
      agent.rows[0]!.id,
    ],
  );
  await pool.query('UPDATE files SET current_version_id = $2 WHERE id = $1', [
    file.rows[0]!.id,
    versionId,
  ]);
}

async function auditRows(accountId: string, action: string) {
  return (
    await pool.query<{ user_id: string | null; outcome: string; http_status: number }>(
      `SELECT user_id, outcome, http_status FROM audit_events
        WHERE account_id = $1 AND action = $2 ORDER BY created_at`,
      [accountId, action],
    )
  ).rows;
}

function consoleRequest(userId: string, path: string, method = 'GET', body?: unknown) {
  return handleConsoleApiRequest(
    new Request(`${root}/api/console/${path}`, {
      method,
      headers: {
        origin: root,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    userId,
    true,
  );
}

function claimRequest(
  action: 'preview' | 'confirm',
  userId: string | null,
  body: unknown,
  origin: string | null = root,
) {
  return handleClaimRequest(
    new Request(`${root}/api/claim${action === 'preview' ? '/preview' : ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify(body),
    }),
    userId,
    action,
  );
}

beforeAll(async () => {
  process.env.AGENT_DRIVE_PARTNERS = `freepi:${sha(secret)}`;
  process.env.AGENT_DRIVE_PUBLIC_URL = 'https://agentdrive.example';
  await migrate(drizzle(pool), {
    migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
  });
});

afterAll(async () => {
  for (const [key, value] of [
    ['AGENT_DRIVE_PARTNERS', saved.partners],
    ['AGENT_DRIVE_PUBLIC_URL', saved.publicUrl],
    ['CONSOLE_REQUESTS_PER_MINUTE', saved.consoleLimit],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const ids = [...accountIds];
  await pool.query('DELETE FROM deletion_jobs WHERE account_id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM audit_events WHERE account_id = ANY($1::uuid[])', [ids]);
  await pool.query(
    'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))',
    [ids],
  );
  await pool.query(
    'DELETE FROM files WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))',
    [ids],
  );
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM partner_rate_limits WHERE partner = ANY($1::text[])', [
    ['freepi', ...clerkUsers.map((id) => `claim:${sha(id)}`)],
  ]);
  await pool.end();
});

describe('POST /api/partner/accounts/claim-link', () => {
  it('creates the account when missing, mints no API key, and puts the token in the fragment', async () => {
    const partnerUserId = newPartnerUser();
    const before = Date.now();
    const link = await claimLink(partnerUserId, 'octocat');
    expect(link.url).toMatch(/^https:\/\/agentdrive\.example\/claim#t=[A-Za-z0-9_-]{43}$/u);
    const ttl = new Date(link.expires_at).getTime() - before;
    expect(ttl).toBeGreaterThan(14 * 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000 + 5_000);

    const account = await pool.query(
      `SELECT a.external_clerk_user_id, b.plan, a.partner_drive_id = d.id AS drive_recorded,
              (SELECT count(*)::int FROM agents g WHERE g.account_id = a.id AND g.name = 'free-pi-cli') AS agents,
              (SELECT count(*)::int FROM drives x WHERE x.account_id = a.id) AS drives,
              (SELECT count(*)::int FROM api_keys k WHERE k.account_id = a.id) AS keys
         FROM accounts a JOIN billing_accounts b ON b.account_id = a.id
         JOIN drives d ON d.account_id = a.id AND d.name = 'freepi' WHERE a.id = $1`,
      [link.accountId],
    );
    expect(account.rows[0]).toEqual({
      external_clerk_user_id: null,
      plan: 'free',
      drive_recorded: true,
      agents: 1,
      drives: 1,
      keys: 0,
    });
    // Only the hash is stored, with the display name.
    const stored = await pool.query(
      'SELECT token_hash, display_name FROM partner_claim_links WHERE account_id = $1',
      [link.accountId],
    );
    expect(stored.rows).toEqual([{ token_hash: sha(link.token), display_name: 'octocat' }]);
    expect(await claimPreview(link.token, newClerkUser())).toMatchObject({
      state: 'ready',
      display_name: 'octocat',
    });
  });

  it('reuses the provisioned account and never creates a drive for an existing account', async () => {
    const partnerUserId = newPartnerUser();
    const provisioned = await provision(partnerUserId);
    expect(provisioned.status).toBe(200);
    // The owner deletes the partner drive (possible once claimed).
    await pool.query('UPDATE drives SET deleting_at = now() WHERE id = $1', [
      provisioned.body.drive_id,
    ]);
    const link = await claimLink(partnerUserId);
    expect(link.accountId).toBe(provisioned.body.account_id);
    // Provisioning refuses (410 gone) instead of granting a new drive.
    const again = await provision(partnerUserId);
    expect(again.status).toBe(410);
    const after = await pool.query(
      `SELECT (SELECT count(*)::int FROM drives WHERE account_id = $1) AS drives,
              (SELECT count(*)::int FROM api_keys WHERE account_id = $1) AS keys`,
      [link.accountId],
    );
    expect(after.rows[0]).toEqual({ drives: 1, keys: 1 });
  });

  it('invalidates the older unused link when a new one is minted', async () => {
    const partnerUserId = newPartnerUser();
    const first = await claimLink(partnerUserId);
    const second = await claimLink(partnerUserId);
    expect(second.token).not.toBe(first.token);
    const userId = newClerkUser();
    expect((await claimPreview(first.token, userId)).state).toBe('expired');
    expect(await confirmClaim(first.token, userId)).toEqual({ state: 'expired' });
    expect((await claimPreview(second.token, userId)).state).toBe('ready');
  });

  it('rejects a wrong secret with 401 and bad bodies with 400', async () => {
    const wrong = await partnerPost(
      CLAIM_LINK,
      '/claim-link',
      { partner_user_id: newPartnerUser() },
      'Bearer wrong',
    );
    expect(wrong.status).toBe(401);
    for (const body of [
      { partner_user_id: 'no spaces' },
      { partner_user_id: newPartnerUser(), key_label: 'x' },
      { partner_user_id: newPartnerUser(), display_name: 'x'.repeat(65) },
      { partner_user_id: newPartnerUser(), display_name: 'a\nb' },
      { partner_user_id: newPartnerUser(), display_name: 7 },
    ])
      expect((await partnerPost(CLAIM_LINK, '/claim-link', body)).status).toBe(400);
  });
});

describe('claim confirm', () => {
  it('attaches the account to a fresh login and keeps the partner columns', async () => {
    const partnerUserId = newPartnerUser();
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    expect(await claimPreview(link.token, userId)).toEqual({
      state: 'ready',
      user_id: userId,
      display_name: null,
      drives: ['freepi'],
      storage_bytes: '0',
      replaces_empty: false,
      merges: false,
      operation: 'attach',
      target_account_id: null,
    });

    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    expect(await owner(link.accountId)).toEqual({
      external_clerk_user_id: userId,
      external_partner: 'freepi',
      external_partner_user_id: partnerUserId,
    });
    expect(await auditRows(link.accountId, 'partner.account.claim')).toEqual([
      { user_id: userId, outcome: 'success', http_status: 200 },
    ]);

    // The console now resolves this login to the claimed account, with the FreePi drive.
    expect((await consoleRequest(userId, 'session')).status).toBe(200);
    const drives = (await (await consoleRequest(userId, 'drives')).json()) as {
      items: { name: string }[];
    };
    expect(drives.items.map((drive) => drive.name)).toEqual(['freepi']);
    expect((await consoleRequest(userId, 'usage')).status).toBe(200);

    // The owner is sent to the console; the link is spent for anyone else.
    expect((await claimPreview(link.token, userId)).state).toBe('yours');
    expect((await claimPreview(link.token, newClerkUser())).state).toBe('expired');

    // FreePi keeps provisioning keys for the same account.
    const provisioned = await provision(partnerUserId);
    expect(provisioned.body.account_id).toBe(link.accountId);

    // A claimed account can use normal console features, including account deletion.
    const deletion = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(deletion.status).toBeLessThan(300);
    const deleting = await pool.query('SELECT deleting_at FROM accounts WHERE id = $1', [
      link.accountId,
    ]);
    expect(deleting.rows[0]?.deleting_at).not.toBeNull();
  });

  it('replaces a truly empty console account: detaches the login from it and deletes nothing', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    const emptyId = await consoleAccount(userId);
    // Only a revoked key (with no drives, no enrolled vault, and no paid history) still counts as empty.
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, scopes, revoked_at)
       SELECT $1, id, 'old', $2, ARRAY['read'], now() FROM agents WHERE account_id = $1`,
      [emptyId, sha(randomUUID())],
    );

    expect(await claimPreview(link.token, userId)).toMatchObject({
      state: 'ready',
      replaces_empty: true,
    });
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    expect((await owner(link.accountId)).external_clerk_user_id).toBe(userId);
    const detached = await pool.query(
      `SELECT a.external_clerk_user_id,
              (SELECT count(*)::int FROM api_keys WHERE account_id = a.id) AS keys
         FROM accounts a WHERE a.id = $1`,
      [emptyId],
    );
    expect(detached.rows[0]).toEqual({ external_clerk_user_id: null, keys: 1 });
    expect(await auditRows(emptyId, 'partner.account.claim.replace')).toEqual([
      { user_id: userId, outcome: 'success', http_status: 200 },
    ]);
    expect(await auditRows(link.accountId, 'partner.account.claim')).toEqual([
      { user_id: userId, outcome: 'success', http_status: 200 },
    ]);
    const drives = (await (await consoleRequest(userId, 'drives')).json()) as {
      items: { name: string }[];
    };
    expect(drives.items.map((item) => item.name)).toEqual(['freepi']);
  });

  const notEmpty: [string, (accountId: string) => Promise<unknown>][] = [
    [
      'an empty drive',
      (accountId) =>
        pool.query("INSERT INTO drives (account_id, name) VALUES ($1, 'scratch')", [accountId]),
    ],
    [
      'a trash-only drive',
      async (accountId) => {
        const drive = await pool.query<{ id: string }>(
          "INSERT INTO drives (account_id, name) VALUES ($1, 'trash-only') RETURNING id",
          [accountId],
        );
        await pool.query(
          "INSERT INTO files (drive_id, path, deleted_at) VALUES ($1, '/old.txt', now())",
          [drive.rows[0]!.id],
        );
      },
    ],
    [
      'an enrolled vault (account_keys)',
      (accountId) =>
        pool.query(
          `INSERT INTO account_keys (id, account_id, format, public_key, wrapped_private_key, kdf_name, kdf_iterations, kdf_salt)
           VALUES ($1, $2, 1, 'pub', 'wrapped', 'PBKDF2-SHA256', 600000, 'salt')`,
          [randomUUID(), accountId],
        ),
    ],
    [
      'a live file',
      async (accountId) => {
        const drive = await pool.query<{ id: string }>(
          "INSERT INTO drives (account_id, name) VALUES ($1, 'd') RETURNING id",
          [accountId],
        );
        await pool.query("INSERT INTO files (drive_id, path) VALUES ($1, '/a.txt')", [
          drive.rows[0]!.id,
        ]);
      },
    ],
    [
      'another agent',
      (accountId) =>
        pool.query("INSERT INTO agents (account_id, name) VALUES ($1, 'laptop')", [accountId]),
    ],
    [
      'an active key',
      (accountId) =>
        pool.query(
          `INSERT INTO api_keys (account_id, agent_id, label, token_hash, scopes)
           SELECT $1, id, 'k', $2, ARRAY['read'] FROM agents WHERE account_id = $1`,
          [accountId, sha(randomUUID())],
        ),
    ],
  ];
  for (const [what, add] of notEmpty)
    it(`merges the partner drive when the login's own account has ${what}`, async () => {
      const link = await claimLink(newPartnerUser());
      const userId = newClerkUser();
      const ownId = await consoleAccount(userId);
      await add(ownId);

      expect(await claimPreview(link.token, userId)).toMatchObject({
        state: 'ready',
        merges: true,
        replaces_empty: false,
        drives: ['freepi'],
      });
      expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
      expect(await exists(link.accountId)).toBe(false);
      expect(await owner(ownId)).toMatchObject({
        external_clerk_user_id: userId,
        external_partner: 'freepi',
      });
    });

  it('refuses used or expired links without locking or auditing', async () => {
    const link = await claimLink(newPartnerUser());
    const winner = newClerkUser();
    expect(await confirmClaim(link.token, winner)).toEqual({ state: 'claimed' });
    expect(await confirmClaim(link.token, newClerkUser())).toEqual({ state: 'expired' });
    expect(await confirmClaim(link.token, winner)).toEqual({ state: 'yours' });

    const stale = await claimLink(newPartnerUser());
    await pool.query(
      "UPDATE partner_claim_links SET expires_at = now() - interval '1 second' WHERE account_id = $1",
      [stale.accountId],
    );
    const userId = newClerkUser();
    expect((await claimPreview(stale.token, userId)).state).toBe('expired');
    expect(await confirmClaim(stale.token, userId)).toEqual({ state: 'expired' });
    expect((await owner(stale.accountId)).external_clerk_user_id).toBeNull();

    expect(await confirmClaim('A'.repeat(43), userId)).toEqual({ state: 'expired' });
    expect(await confirmClaim('not a token', userId)).toEqual({ state: 'expired' });
    // Only the one successful claim is in the log: spent and expired links write nothing.
    expect(await auditRows(link.accountId, 'partner.account.claim')).toHaveLength(1);
    expect(await auditRows(stale.accountId, 'partner.account.claim')).toEqual([]);
  });

  it('lets exactly one of two concurrent confirms succeed', async () => {
    const link = await claimLink(newPartnerUser());
    const users = [newClerkUser(), newClerkUser()];
    const results = await Promise.all(users.map((userId) => confirmClaim(link.token, userId)));
    expect(results.map((result) => result.state).sort()).toEqual(['claimed', 'expired']);
    const winner = users[results.findIndex((result) => result.state === 'claimed')];
    expect((await owner(link.accountId)).external_clerk_user_id).toBe(winner);
  });

  it('never reattaches an account another login already claimed', async () => {
    const partnerUserId = newPartnerUser();
    const first = await claimLink(partnerUserId);
    const ownerId = newClerkUser();
    expect(await confirmClaim(first.token, ownerId)).toEqual({ state: 'claimed' });

    // A claimed account still gets a link.
    const again = await claimLink(partnerUserId);
    const intruder = newClerkUser();
    expect((await claimPreview(again.token, intruder)).state).toBe('other_login');
    expect(await confirmClaim(again.token, intruder)).toEqual({ state: 'other_login' });
    expect((await owner(again.accountId)).external_clerk_user_id).toBe(ownerId);
    expect(await confirmClaim(again.token, ownerId)).toEqual({ state: 'yours' });
    expect(
      (await auditRows(again.accountId, 'partner.account.claim')).filter(
        (row) => row.outcome === 'failure',
      ),
    ).toEqual([{ user_id: null, outcome: 'failure', http_status: 409 }]);
  });
});

describe('claim merge into a login with its own files', () => {
  async function target(userId: string) {
    const id = await consoleAccount(userId);
    const drive = await pool.query<{ id: string }>(
      "INSERT INTO drives (account_id, name) VALUES ($1, 'mine') RETURNING id",
      [id],
    );
    await addFile(id, drive.rows[0]!.id, '/notes.txt');
    return { id, driveId: drive.rows[0]!.id };
  }

  it('moves the partner drive, keys and mapping into the login account and removes the shell', async () => {
    const partnerUserId = newPartnerUser();
    const first = await provision(partnerUserId);
    expect(first.status).toBe(200);
    const sourceId = first.body.account_id;
    const driveId = first.body.drive_id;
    await addFile(sourceId, driveId, '/from-freepi.txt');
    const link = await claimLink(partnerUserId, 'octocat');
    const userId = newClerkUser();
    const own = await target(userId);
    // Downloads FreePi already authorized this month (provisioning created the period row).
    await pool.query(
      'UPDATE billing_periods SET authorized_egress_bytes = 1000 WHERE account_id = $1',
      [sourceId],
    );
    await pool.query(
      `INSERT INTO billing_egress_events (id, account_id, drive_id, object_key, bytes_sent, occurred_at)
       VALUES ($1, $2, $3, 'objects/x', 7, now())`,
      [`test:${randomUUID()}`, sourceId, driveId],
    );
    const history = await pool.query<{ id: string }>(
      'SELECT id FROM audit_events WHERE account_id = $1',
      [sourceId],
    );
    // partner.account.create, partner.keys.create and partner.claim_link.create at least.
    expect(history.rows.length).toBeGreaterThanOrEqual(3);

    expect(await claimPreview(link.token, userId)).toEqual({
      state: 'ready',
      user_id: userId,
      display_name: 'octocat',
      drives: ['freepi'],
      storage_bytes: '42',
      replaces_empty: false,
      merges: true,
      operation: 'merge',
      target_account_id: own.id,
    });
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });

    // The shell is gone; the drive, its files and the mapping now belong to the login's account.
    expect(await exists(sourceId)).toBe(false);
    const moved = await pool.query(
      `SELECT d.account_id, d.name, a.external_partner, a.external_partner_user_id,
              a.partner_drive_id, a.external_clerk_user_id
         FROM drives d JOIN accounts a ON a.id = d.account_id WHERE d.id = $1`,
      [driveId],
    );
    expect(moved.rows[0]).toEqual({
      account_id: own.id,
      name: 'freepi',
      external_partner: 'freepi',
      external_partner_user_id: partnerUserId,
      partner_drive_id: driveId,
      external_clerk_user_id: userId,
    });
    // The login's own drive and file are untouched.
    const mine = await pool.query(
      `SELECT d.account_id, d.name, (SELECT count(*)::int FROM files f WHERE f.drive_id = d.id) AS files
         FROM drives d WHERE d.id = $1`,
      [own.driveId],
    );
    expect(mine.rows[0]).toEqual({ account_id: own.id, name: 'mine', files: 1 });

    // The key FreePi already holds still reads its drive, and only its drive.
    const listed = await bearer(first.body.api_key, `drives/${driveId}/list`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain('/from-freepi.txt');
    expect((await bearer(first.body.api_key, `drives/${own.driveId}/list`)).status).toBe(403);

    // Provisioning and key refresh for that FreePi user find the login's account and the same drive.
    for (const extra of [{}, { drive_id: driveId }]) {
      const again = await provision(partnerUserId, extra);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ account_id: own.id, drive_id: driveId, created: false });
      expect((await bearer(again.body.api_key, `drives/${driveId}/list`)).status).toBe(200);
    }

    const authorized = await pool.query<{ bytes: string }>(
      'SELECT COALESCE(sum(authorized_egress_bytes), 0)::text AS bytes FROM billing_periods WHERE account_id = $1',
      [own.id],
    );
    expect(authorized.rows[0]!.bytes).toBe('1000');
    // The FreePi activity log and egress records moved with the drive; none were deleted.
    const movedHistory = await pool.query<{ account_id: string }>(
      'SELECT DISTINCT account_id FROM audit_events WHERE id = ANY($1::uuid[])',
      [history.rows.map((row) => row.id)],
    );
    expect(movedHistory.rows).toEqual([{ account_id: own.id }]);
    expect(
      (
        await pool.query(
          'SELECT account_id, bytes_sent::int AS bytes FROM billing_egress_events WHERE drive_id = $1',
          [driveId],
        )
      ).rows,
    ).toEqual([{ account_id: own.id, bytes: 7 }]);
    expect(await auditRows(own.id, 'partner.account.merge')).toEqual([
      { user_id: userId, outcome: 'success', http_status: 200 },
    ]);
    // The spent link reads back as the owner's; anyone else sees it expired.
    expect((await claimPreview(link.token, userId)).state).toBe('yours');
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'yours' });
    expect(await confirmClaim(link.token, newClerkUser())).toEqual({ state: 'expired' });

    // The console sees both drives.
    const drives = (await (await consoleRequest(userId, 'drives')).json()) as {
      items: { name: string }[];
    };
    expect(drives.items.map((drive) => drive.name).sort()).toEqual(['freepi', 'mine']);

    // Deleting the moved drive on the website also purges the objects it kept under the old
    // account id, then the partner gets 410 gone for it.
    const queued = await consoleRequest(userId, `drives/${driveId}`, 'DELETE', {
      confirmation: 'freepi',
    });
    expect(queued.status).toBe(202);
    const job = ((await queued.json()) as { deletion: { id: string } }).deletion;
    await pool.query('UPDATE deletion_jobs SET not_before = now() WHERE id = $1', [job.id]);
    const prefixes: string[] = [];
    const store = {
      send: vi.fn(async (command: { input: { Prefix?: string } }) => {
        if (command.input.Prefix) prefixes.push(command.input.Prefix);
        return { Versions: [], DeleteMarkers: [], Contents: [], IsTruncated: false };
      }),
    } as unknown as S3Client;
    await runDeletionMaintenance({ objectStore: store, jobIds: [job.id] });
    expect(prefixes).toContain(`objects/${sourceId}/${driveId}/`);
    expect(prefixes).toContain(`objects/${own.id}/${driveId}/`);
    expect(prefixes).toContain(`staging/${sourceId}/${driveId}/`);
    expect((await pool.query('SELECT 1 FROM drives WHERE id = $1', [driveId])).rowCount).toBe(0);
    expect((await provision(partnerUserId, { drive_id: driveId })).status).toBe(410);
  });

  it('renames the moved drive and agent when the login already uses those names', async () => {
    const partnerUserId = newPartnerUser();
    const first = await provision(partnerUserId);
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    const ownId = await consoleAccount(userId);
    await pool.query("INSERT INTO drives (account_id, name) VALUES ($1, 'freepi')", [ownId]);
    await pool.query("INSERT INTO agents (account_id, name) VALUES ($1, 'free-pi-cli')", [ownId]);

    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    const names = await pool.query(
      `SELECT (SELECT name FROM drives WHERE id = $1) AS drive,
              (SELECT name FROM agents WHERE id = $2) AS agent,
              (SELECT account_id FROM agents WHERE id = $2) AS agent_account`,
      [first.body.drive_id, (first.body as unknown as { agent_id: string }).agent_id],
    );
    expect(names.rows[0]).toEqual({
      drive: 'freepi-2',
      agent: 'free-pi-cli-2',
      agent_account: ownId,
    });
    // Refreshed keys keep using the moved agent, not the login's own free-pi-cli.
    const again = await provision(partnerUserId, { drive_id: first.body.drive_id });
    expect(again.status).toBe(200);
    expect(again.body.account_id).toBe(ownId);
    expect((again.body as unknown as { agent_id: string }).agent_id).toBe(
      (first.body as unknown as { agent_id: string }).agent_id,
    );
  });

  it('merges past the Free drive limit; existing enforcement then refuses new writes', async () => {
    const partnerUserId = newPartnerUser();
    const first = await provision(partnerUserId);
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    const own = await target(userId);
    // The login's Free account already uses all 3 drives.
    for (const name of ['two', 'three'])
      await pool.query('INSERT INTO drives (account_id, name) VALUES ($1, $2)', [own.id, name]);

    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    const put = await handleApiRequest(
      new Request(`${root}/api/v1/drives/${first.body.drive_id}/put`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${first.body.api_key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ path: '/new.txt', ciphertextSize: 10, wrappedKey: 'wrapped' }),
      }),
    );
    expect(put.status).toBe(402);
    expect(await put.json()).toMatchObject({
      error: { code: 'payment_required', limit: 'drives' },
    });
    // Reads keep working.
    expect((await bearer(first.body.api_key, `drives/${first.body.drive_id}/list`)).status).toBe(
      200,
    );
  });

  const refused: [string, string, (userId: string) => Promise<string>][] = [
    [
      'already has a partner drive',
      'partner',
      async (userId) => {
        // The login already claimed another FreePi account.
        const earlier = await claimLink(newPartnerUser());
        expect(await confirmClaim(earlier.token, userId)).toEqual({ state: 'claimed' });
        return earlier.accountId;
      },
    ],
    ...(['a paid plan', 'a Stripe customer', 'a paid billing period'] as const).map(
      (what) =>
        [
          `has ${what}`,
          'paid',
          async (userId: string) => {
            const { id } = await target(userId);
            await pool.query(
              {
                'a paid plan':
                  "UPDATE billing_accounts SET plan = 'developer' WHERE account_id = $1",
                'a Stripe customer':
                  "UPDATE billing_accounts SET stripe_customer_id = 'cus_' || replace($1::text, '-', '') WHERE account_id = $1",
                // Reset to Free (sandbox reset script) but still holding a paid month.
                'a paid billing period':
                  "INSERT INTO billing_periods (account_id, period_start, plan) VALUES ($1, '2026-01-01T00:00:00Z', 'developer')",
              }[what],
              [id],
            );
            return id;
          },
        ] as [string, string, (userId: string) => Promise<string>],
    ),
    [
      'is being deleted',
      'deleting',
      async (userId) => {
        const { id } = await target(userId);
        await pool.query('UPDATE accounts SET deleting_at = now() WHERE id = $1', [id]);
        return id;
      },
    ],
  ];
  for (const [what, reason, makeOwn] of refused)
    it(`changes nothing when the login's account ${what}`, async () => {
      const partnerUserId = newPartnerUser();
      const link = await claimLink(partnerUserId);
      const userId = newClerkUser();
      const ownId = await makeOwn(userId);
      const before = await owner(ownId);

      expect(await claimPreview(link.token, userId)).toEqual({
        state: 'has_own',
        user_id: userId,
        reason,
      });
      expect(await confirmClaim(link.token, userId)).toEqual({ state: 'has_own', reason });
      expect(await owner(link.accountId)).toEqual({
        external_clerk_user_id: null,
        external_partner: 'freepi',
        external_partner_user_id: partnerUserId,
      });
      expect(await owner(ownId)).toEqual(before);
      const used = await pool.query(
        'SELECT used_at FROM partner_claim_links WHERE account_id = $1',
        [link.accountId],
      );
      expect(used.rows).toEqual([{ used_at: null }]);
      expect(await auditRows(link.accountId, 'partner.account.claim')).toEqual([
        { user_id: null, outcome: 'failure', http_status: 409 },
      ]);
    });

  it('refuses while an upload to the partner drive is in progress, then merges', async () => {
    const partnerUserId = newPartnerUser();
    const first = await provision(partnerUserId);
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    await target(userId);
    const keyId = (
      await pool.query<{ id: string; agent_id: string }>(
        'SELECT id, agent_id FROM api_keys WHERE account_id = $1',
        [first.body.account_id],
      )
    ).rows[0]!;
    const intent = await pool.query<{ id: string }>(
      `INSERT INTO upload_intents
         (api_key_id, account_id, agent_id, drive_id, path, staging_key, ciphertext_size,
          wrapped_key, conditional_mode, expires_at)
       VALUES ($1, $2, $3, $4, '/up.bin', $5, 7, 'wrapped', 'unconditional', now() + interval '1 hour')
       RETURNING id`,
      [
        keyId.id,
        first.body.account_id,
        keyId.agent_id,
        first.body.drive_id,
        `staging/${first.body.account_id}/${first.body.drive_id}/${randomUUID()}`,
      ],
    );
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'has_own', reason: 'busy' });
    expect(await exists(first.body.account_id)).toBe(true);
    await pool.query(
      "UPDATE upload_intents SET expires_at = now() - interval '1 second' WHERE id = $1",
      [intent.rows[0]!.id],
    );
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
  });

  it('confirm must repeat the previewed operation and target, or nothing happens', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    const own = await target(userId);
    const preview = (await (
      await claimRequest('preview', userId, { token: link.token })
    ).json()) as {
      operation: string;
      target_account_id: string | null;
    };
    expect(preview).toMatchObject({ operation: 'merge', target_account_id: own.id });
    // A page that showed "attach" (for example before the login's account existed) is refused.
    for (const stale of [
      { operation: 'attach', target_account_id: null },
      { operation: 'merge', target_account_id: randomUUID() },
    ]) {
      const response = await claimRequest('confirm', userId, {
        token: link.token,
        user_id: userId,
        ...stale,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ state: 'changed' });
    }
    expect(await exists(link.accountId)).toBe(true);
    const missing = await claimRequest('confirm', userId, { token: link.token, user_id: userId });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: { message: string } }).error.message).toBe(
      'This page is out of date. Reload it and confirm again.',
    );
    const ok = await claimRequest('confirm', userId, {
      token: link.token,
      user_id: userId,
      operation: preview.operation,
      target_account_id: preview.target_account_id,
    });
    expect(await ok.json()).toEqual({ state: 'claimed' });
  });

  it('refuses an account with only a historical paid period instead of replacing it', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    const ownId = await consoleAccount(userId);
    await pool.query(
      "INSERT INTO billing_periods (account_id, period_start, plan) VALUES ($1, '2026-01-01T00:00:00Z', 'developer')",
      [ownId],
    );

    expect(await claimPreview(link.token, userId)).toEqual({
      state: 'has_own',
      user_id: userId,
      reason: 'paid',
    });
    expect(await confirmClaim(link.token, userId)).toEqual({
      state: 'has_own',
      reason: 'paid',
    });
    expect((await owner(ownId)).external_clerk_user_id).toBe(userId);
  });

  it('recomputes EMPTY_SQL at confirm time when state is added after preview', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    const ownId = await consoleAccount(userId);

    const preview = await claimPreview(link.token, userId);
    expect(preview).toMatchObject({
      state: 'ready',
      replaces_empty: true,
      operation: 'replace',
      target_account_id: ownId,
    });

    // User creates an empty drive before confirming: replace must NOT proceed.
    await pool.query("INSERT INTO drives (account_id, name) VALUES ($1, 'added-after-preview')", [
      ownId,
    ]);
    expect(
      await confirmClaim(link.token, userId, {
        operation: preview.operation!,
        target: preview.target_account_id!,
      }),
    ).toEqual({ state: 'changed' });
    expect((await owner(ownId)).external_clerk_user_id).toBe(userId);
    expect(await exists(link.accountId)).toBe(true);
  });

  for (const [label, seedSource] of [
    [
      'oauth_codes',
      async (sourceId: string, driveId: string) => {
        const agent = await pool.query<{ id: string }>(
          'SELECT id FROM agents WHERE account_id = $1 LIMIT 1',
          [sourceId],
        );
        const client = await pool.query<{ id: string }>(
          `INSERT INTO oauth_clients (client_name, redirect_uris, ip_hash)
           VALUES ('mcp-client', ARRAY['https://client.example/cb'], $1) RETURNING id`,
          [sha(randomUUID())],
        );
        await pool.query(
          `INSERT INTO oauth_codes (code_hash, client_id, account_id, agent_id, drive_id, redirect_uri, code_challenge, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'https://client.example/cb', 'challenge', now() + interval '5 minutes')`,
          [sha(randomUUID()), client.rows[0]!.id, sourceId, agent.rows[0]!.id, driveId],
        );
      },
    ],
    [
      'mcp_drive_keys',
      async (sourceId: string, driveId: string) => {
        await pool.query(
          `INSERT INTO mcp_drive_keys (drive_id, account_id, wrapped) VALUES ($1, $2, 'wrapped')`,
          [driveId, sourceId],
        );
      },
    ],
    [
      'mcp_recovery_keys',
      async (sourceId: string, driveId: string) => {
        const agent = await pool.query<{ id: string }>(
          'SELECT id FROM agents WHERE account_id = $1 LIMIT 1',
          [sourceId],
        );
        await pool.query(
          `INSERT INTO mcp_recovery_keys (drive_id, account_id, agent_id, salt, wrapped)
           VALUES ($1, $2, $3, 'salt', 'wrapped')`,
          [driveId, sourceId, agent.rows[0]!.id],
        );
      },
    ],
  ] as const) {
    it(`refuses merge with unsupported when source holds ${label} and preserves all rows`, async () => {
      const partnerUserId = newPartnerUser();
      const first = await provision(partnerUserId);
      expect(first.status).toBe(200);
      const link = await claimLink(partnerUserId);
      await seedSource(first.body.account_id, first.body.drive_id);

      const userId = newClerkUser();
      await target(userId);

      expect(await claimPreview(link.token, userId)).toEqual({
        state: 'has_own',
        user_id: userId,
        reason: 'unsupported',
      });
      expect(await confirmClaim(link.token, userId)).toEqual({
        state: 'has_own',
        reason: 'unsupported',
      });
      expect(await exists(first.body.account_id)).toBe(true);
    });
  }

  it('answers yours to an overlapping second confirm of the same merge', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    await target(userId);
    const results = await Promise.all([
      confirmClaim(link.token, userId),
      confirmClaim(link.token, userId),
    ]);
    expect(results.map((result) => result.state).sort()).toEqual(['claimed', 'yours']);
  });

  it('refuses a partner account holding more than its partner drive', async () => {
    const link = await claimLink(newPartnerUser());
    await pool.query("INSERT INTO drives (account_id, name) VALUES ($1, 'extra')", [
      link.accountId,
    ]);
    const userId = newClerkUser();
    await target(userId);
    expect(await confirmClaim(link.token, userId)).toEqual({
      state: 'has_own',
      reason: 'unsupported',
    });
    expect(await exists(link.accountId)).toBe(true);
  });

  it('refuses a spent link after a merge', async () => {
    const partnerUserId = newPartnerUser();
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    await target(userId);
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    const otherUser = newClerkUser();
    await target(otherUser);
    expect(await confirmClaim(link.token, otherUser)).toEqual({ state: 'expired' });
  });

  it('serializes with concurrent provisioning: one account, every key on it', async () => {
    const partnerUserId = newPartnerUser();
    const first = await provision(partnerUserId);
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    const own = await target(userId);

    const [claimed, ...provisioned] = await Promise.all([
      confirmClaim(link.token, userId),
      ...Array.from({ length: 4 }, () => provision(partnerUserId)),
    ]);
    expect(claimed).toEqual({ state: 'claimed' });
    for (const result of provisioned) {
      expect(result.status).toBe(200);
      expect(result.body.drive_id).toBe(first.body.drive_id);
      // Keys minted before the merge moved with it; every key works on the drive now.
      expect((await bearer(result.body.api_key, `drives/${first.body.drive_id}/list`)).status).toBe(
        200,
      );
    }
    const accounts = await pool.query(
      `SELECT id FROM accounts WHERE external_partner = 'freepi' AND external_partner_user_id = $1`,
      [partnerUserId],
    );
    expect(accounts.rows).toEqual([{ id: own.id }]);
    const keys = await pool.query<{ account_id: string }>(
      "SELECT DISTINCT account_id FROM api_keys WHERE partner = 'freepi' AND drive_ids = ARRAY[$1::uuid]",
      [first.body.drive_id],
    );
    expect(keys.rows).toEqual([{ account_id: own.id }]);
  });
});

describe('POST /api/claim and /api/claim/preview', () => {
  it('needs a session and a same-origin request, and binds confirm to the previewed login', async () => {
    const link = await claimLink(newPartnerUser());
    expect((await claimRequest('preview', null, { token: link.token })).status).toBe(401);
    const userId = newClerkUser();
    const crossSite = await claimRequest(
      'confirm',
      userId,
      { token: link.token, user_id: userId },
      'https://evil.example',
    );
    expect(crossSite.status).toBe(403);

    const preview = await claimRequest('preview', userId, { token: link.token });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('cache-control')).toBe('no-store');
    const shown = (await preview.json()) as { user_id: string };
    expect(shown.user_id).toBe(userId);

    // The session changed to another login after the preview: refused, nothing changes.
    const switched = await claimRequest('confirm', newClerkUser(), {
      token: link.token,
      user_id: shown.user_id,
    });
    expect(switched.status).toBe(409);
    expect(((await switched.json()) as { error: { message: string } }).error.message).toBe(
      'The signed-in login changed. Reload this page.',
    );
    expect((await owner(link.accountId)).external_clerk_user_id).toBeNull();

    const ok = await claimRequest('confirm', userId, {
      token: link.token,
      user_id: userId,
      operation: 'attach',
      target_account_id: null,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ state: 'claimed' });
  });

  it('rate-limits each login with the console limit', async () => {
    process.env.CONSOLE_REQUESTS_PER_MINUTE = '2';
    try {
      const userId = newClerkUser();
      const token = 'B'.repeat(43);
      expect((await claimRequest('preview', userId, { token })).status).toBe(200);
      expect((await claimRequest('preview', userId, { token })).status).toBe(200);
      expect((await claimRequest('preview', userId, { token })).status).toBe(429);
      expect((await claimRequest('preview', newClerkUser(), { token })).status).toBe(200);
    } finally {
      if (saved.consoleLimit === undefined) delete process.env.CONSOLE_REQUESTS_PER_MINUTE;
      else process.env.CONSOLE_REQUESTS_PER_MINUTE = saved.consoleLimit;
    }
  });
});

describe('partner view after a claim', () => {
  it('usage counts only the partner drive and partner-key activity', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    const usage = async () => {
      const response = await USAGE(
        new Request(`${root}/api/partner/usage`, {
          headers: { authorization: `Bearer ${secret}` },
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        storage: { bytes: string; files: number };
        active: { accounts_7d: number };
        this_month: { operations: string };
      };
    };
    const before = await usage();
    // The owner's own drive, file and console activity after the claim stay private.
    const own = await pool.query<{ id: string }>(
      "INSERT INTO drives (account_id, name) VALUES ($1, 'private') RETURNING id",
      [link.accountId],
    );
    const agent = await pool.query<{ id: string }>(
      "SELECT id FROM agents WHERE account_id = $1 AND name = '__console__'",
      [link.accountId],
    );
    const file = await pool.query<{ id: string }>(
      "INSERT INTO files (drive_id, path) VALUES ($1, '/secret.txt') RETURNING id",
      [own.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1, $2, $3, 123456, 'wrapped', $4)`,
      [file.rows[0]!.id, own.rows[0]!.id, `objects/${randomUUID()}`, agent.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO audit_events (account_id, agent_id, user_id, action, outcome, http_status)
       VALUES ($1, $2, $3, 'drive.list', 'success', 200)`,
      [link.accountId, agent.rows[0]!.id, userId],
    );
    const after = await usage();
    expect(after.storage).toEqual(before.storage);
    expect(after.active.accounts_7d).toBe(before.active.accounts_7d);
    expect(after.this_month.operations).toBe(before.this_month.operations);
  });

  it('migration 0033 backfills only NULLs', async () => {
    const statements = readFileSync(
      fileURLToPath(new URL('../../drizzle/0033_partner_claim_links.sql', import.meta.url)),
      'utf8',
    )
      .split('--> statement-breakpoint')
      .map((part) => part.replace(/^\s*(?:--[^\n]*\n\s*)*/u, '').trim())
      .filter((part) => part.startsWith('UPDATE'));
    expect(statements).toHaveLength(2);

    // A partner account made before 0033: partner_drive_id and the key's partner are NULL.
    const legacy = (await provision(newPartnerUser())).body;
    await pool.query('UPDATE accounts SET partner_drive_id = NULL WHERE id = $1', [
      legacy.account_id,
    ]);
    await pool.query('UPDATE api_keys SET partner = NULL WHERE account_id = $1', [
      legacy.account_id,
    ]);
    // An account whose recorded drive differs from the one named "freepi" keeps its value.
    const kept = (await provision(newPartnerUser())).body;
    const other = await pool.query<{ id: string }>(
      "INSERT INTO drives (account_id, name) VALUES ($1, 'other') RETURNING id",
      [kept.account_id],
    );
    await pool.query('UPDATE accounts SET partner_drive_id = $2 WHERE id = $1', [
      kept.account_id,
      other.rows[0]!.id,
    ]);
    // A plain account's key stays non-partner.
    const plain = await consoleAccount(newClerkUser());
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, scopes)
       SELECT $1, id, 'k', $2, ARRAY['read'] FROM agents WHERE account_id = $1`,
      [plain, sha(randomUUID())],
    );

    for (const statement of statements) await pool.query(statement);

    const rows = await pool.query(
      `SELECT a.id, a.partner_drive_id, array_agg(k.partner) AS partners
         FROM accounts a LEFT JOIN api_keys k ON k.account_id = a.id
        WHERE a.id = ANY($1::uuid[]) GROUP BY a.id`,
      [[legacy.account_id, kept.account_id, plain]],
    );
    const by = Object.fromEntries(rows.rows.map((row) => [row.id, row]));
    expect(by[legacy.account_id]).toMatchObject({
      partner_drive_id: legacy.drive_id,
      partners: ['freepi'],
    });
    expect(by[kept.account_id].partner_drive_id).toBe(other.rows[0]!.id);
    expect(by[plain].partners).toEqual([null]);
  });
});
