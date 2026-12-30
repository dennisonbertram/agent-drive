import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authorizeDownload } from '../billing/ledger';
import { handlePublicShareRequest } from './handler';

vi.mock('../billing/ledger', async (original) => {
  const actual = await original<typeof import('../billing/ledger')>();
  return { ...actual, authorizeDownload: vi.fn(actual.authorizeDownload) };
});

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const accountIds: string[] = [];

function shareId() {
  return randomUUID().replaceAll('-', '_').slice(0, 22);
}

async function addShare(
  accountId: string,
  driveId: string,
  fileId: string,
  versionId: string,
  agentId: string,
) {
  const id = shareId();
  await pool.query(
    `INSERT INTO shares (id, account_id, drive_id, file_id, version_id, agent_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour')`,
    [id, accountId, driveId, fileId, versionId, agentId],
  );
  return id;
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});

afterAll(async () => {
  if (accountIds.length) {
    await pool.query('DELETE FROM drives WHERE account_id = ANY($1::uuid[])', [accountIds]);
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  }
  await pool.end();
});

describe('public share audit volume', () => {
  it('keeps invalid share bursts out of audit_events and audits an active access', async () => {
    const account = await pool.query<{ id: string }>(
      'INSERT INTO accounts (name) VALUES ($1) RETURNING id',
      [`share-audit-${randomUUID()}`],
    );
    const accountId = account.rows[0]!.id;
    accountIds.push(accountId);
    const agent = await pool.query<{ id: string }>(
      'INSERT INTO agents (account_id, name) VALUES ($1, $2) RETURNING id',
      [accountId, 'synthetic-share-audit'],
    );
    const agentId = agent.rows[0]!.id;
    const drive = await pool.query<{ id: string }>(
      'INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id',
      [accountId, 'synthetic-share-audit'],
    );
    const driveId = drive.rows[0]!.id;
    const file = await pool.query<{ id: string }>(
      'INSERT INTO files (drive_id, path) VALUES ($1, $2) RETURNING id',
      [driveId, '/synthetic.txt'],
    );
    const fileId = file.rows[0]!.id;
    const version = await pool.query<{ id: string }>(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1, $2, $3, 1, 'synthetic', $4) RETURNING id`,
      [fileId, driveId, `synthetic/${randomUUID()}`, agentId],
    );
    const versionId = version.rows[0]!.id;
    await pool.query('UPDATE files SET current_version_id = $2 WHERE id = $1', [fileId, versionId]);

    const activeShareId = await addShare(accountId, driveId, fileId, versionId, agentId);
    const revokedShareId = await addShare(accountId, driveId, fileId, versionId, agentId);
    await pool.query('UPDATE shares SET revoked_at = now() WHERE id = $1', [revokedShareId]);
    const expiredShareId = await addShare(accountId, driveId, fileId, versionId, agentId);
    await pool.query(
      `UPDATE shares SET created_at = now() - interval '2 seconds', expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [expiredShareId],
    );
    const unavailableShareId = await addShare(accountId, driveId, fileId, versionId, agentId);

    const active = await handlePublicShareRequest(activeShareId, true);
    expect(active.status).toBe(200);
    const validAudit = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_events
        WHERE account_id = $1 AND action = 'share.access' AND outcome = 'success'`,
      [accountId],
    );
    expect(validAudit.rows[0]!.count).toBe(1);
    await pool.query('UPDATE files SET deleted_at = now() WHERE id = $1', [fileId]);

    const invalidIds = [
      'malformed-synthetic-id',
      shareId(),
      revokedShareId,
      expiredShareId,
      unavailableShareId,
    ];
    const before = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_events WHERE action = 'share.access'`,
    );
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        handlePublicShareRequest(invalidIds[index % invalidIds.length]!),
      ),
    );
    expect(responses).toHaveLength(100);
    expect(
      responses.every(
        (response, index) => response.status === (index % invalidIds.length < 2 ? 404 : 410),
      ),
    ).toBe(true);
    const after = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_events WHERE action = 'share.access'`,
    );
    expect(after.rows[0]!.count - before.rows[0]!.count).toBe(0);
  });

  it('rate-limits active share bursts before consuming operation quota', async () => {
    const previousLimit = process.env.SHARE_REQUESTS_PER_MINUTE;
    process.env.SHARE_REQUESTS_PER_MINUTE = '2';
    try {
      const account = await pool.query<{ id: string }>(
        'INSERT INTO accounts (name) VALUES ($1) RETURNING id',
        [`share-rate-${randomUUID()}`],
      );
      const accountId = account.rows[0]!.id;
      accountIds.push(accountId);
      const agent = await pool.query<{ id: string }>(
        'INSERT INTO agents (account_id, name) VALUES ($1, $2) RETURNING id',
        [accountId, 'synthetic-share-rate'],
      );
      const agentId = agent.rows[0]!.id;
      const drive = await pool.query<{ id: string }>(
        'INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id',
        [accountId, 'synthetic-share-rate'],
      );
      const driveId = drive.rows[0]!.id;
      const file = await pool.query<{ id: string }>(
        'INSERT INTO files (drive_id, path) VALUES ($1, $2) RETURNING id',
        [driveId, '/rate.txt'],
      );
      const fileId = file.rows[0]!.id;
      const version = await pool.query<{ id: string }>(
        `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
         VALUES ($1, $2, $3, 1, 'synthetic', $4) RETURNING id`,
        [fileId, driveId, `synthetic/${randomUUID()}`, agentId],
      );
      const versionId = version.rows[0]!.id;
      await pool.query('UPDATE files SET current_version_id = $2 WHERE id = $1', [
        fileId,
        versionId,
      ]);
      const activeShareId = await addShare(accountId, driveId, fileId, versionId, agentId);

      const burst = await Promise.all(
        Array.from({ length: 6 }, () => handlePublicShareRequest(activeShareId, true)),
      );
      const statuses = burst.map((res) => res.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 200, 429, 429, 429, 429]);
      const auditCount = await pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit_events
          WHERE account_id = $1 AND action = 'share.access'`,
        [accountId],
      );
      expect(auditCount.rows[0]!.count).toBe(2);
    } finally {
      if (previousLimit === undefined) delete process.env.SHARE_REQUESTS_PER_MINUTE;
      else process.env.SHARE_REQUESTS_PER_MINUTE = previousLimit;
    }
  });

  /** A share of a one-byte file, on its own account, that expires in `seconds`. */
  async function raceShare(seconds: number) {
    const one = async (sql: string, params: unknown[]) =>
      (await pool.query<{ id: string }>(sql, params)).rows[0]!.id;
    const accountId = await one('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
      `share-race-${randomUUID()}`,
    ]);
    accountIds.push(accountId);
    const agentId = await one(
      "INSERT INTO agents (account_id, name) VALUES ($1, 'race') RETURNING id",
      [accountId],
    );
    const driveId = await one(
      "INSERT INTO drives (account_id, name) VALUES ($1, 'race') RETURNING id",
      [accountId],
    );
    const fileId = await one(
      "INSERT INTO files (drive_id, path) VALUES ($1, '/race.txt') RETURNING id",
      [driveId],
    );
    const versionId = await one(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1, $2, $3, 1, 'synthetic', $4) RETURNING id`,
      [fileId, driveId, `synthetic/${randomUUID()}`, agentId],
    );
    const id = await addShare(accountId, driveId, fileId, versionId, agentId);
    await pool.query(
      'UPDATE shares SET expires_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1',
      [id, seconds],
    );
    return { id, accountId };
  }

  /** Downloads the share, running `meanwhile` while the authorization waits for the account lock. */
  async function downloadDuring(
    share: { id: string; accountId: string },
    meanwhile: () => Promise<unknown>,
  ) {
    const actual = await vi.importActual<typeof import('../billing/ledger')>('../billing/ledger');
    vi.mocked(authorizeDownload).mockImplementationOnce(async (...args) => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [share.accountId]);
        const authorized = actual.authorizeDownload(...args);
        authorized.catch(() => undefined);
        await vi.waitFor(async () => {
          const waiting = await pool.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%FROM accounts WHERE id = $1 FOR UPDATE%'`,
          );
          expect(waiting.rowCount).toBeGreaterThan(0);
        });
        await meanwhile();
        await holder.query('COMMIT');
        return await authorized;
      } finally {
        holder.release();
      }
    });
    const response = await handlePublicShareRequest(share.id);
    const counted = await pool.query<{ bytes: string }>(
      `SELECT COALESCE(sum(authorized_egress_bytes), 0)::text AS bytes
         FROM billing_periods WHERE account_id = $1`,
      [share.accountId],
    );
    return {
      body: (await response.json()) as { downloadUrl?: string; error?: { code: string } },
      countedBytes: counted.rows[0]!.bytes,
    };
  }

  it('refuses a download when the link is revoked while the request waits, and counts nothing', async () => {
    const share = await raceShare(3600);
    const { body, countedBytes } = await downloadDuring(share, () =>
      pool.query('UPDATE shares SET revoked_at = now() WHERE id = $1', [share.id]),
    );
    expect(body.downloadUrl).toBeUndefined();
    expect(body.error?.code).toBe('share_revoked');
    expect(countedBytes).toBe('0');
  });

  it('signs a URL that ends with the link when the request waited for the account', async () => {
    const share = await raceShare(6);
    const { body } = await downloadDuring(
      share,
      () => new Promise((resume) => setTimeout(resume, 3000)),
    );
    const url = new URL(body.downloadUrl!);
    const signed = url.searchParams
      .get('X-Amz-Date')!
      .replace(/^(\d{4})(\d\d)(\d\dT\d\d)(\d\d)(\d\dZ)$/u, '$1-$2-$3:$4:$5');
    const ends = Date.parse(signed) + Number(url.searchParams.get('X-Amz-Expires')) * 1000;
    const row = await pool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM shares WHERE id = $1',
      [share.id],
    );
    expect(ends).toBeLessThanOrEqual(row.rows[0]!.expires_at.getTime());
  });

  it('refuses a download with less than a second left after the wait, and counts nothing', async () => {
    const share = await raceShare(3600);
    const { body, countedBytes } = await downloadDuring(share, () =>
      pool.query(
        "UPDATE shares SET expires_at = clock_timestamp() + interval '900 milliseconds' WHERE id = $1",
        [share.id],
      ),
    );
    expect(body.downloadUrl).toBeUndefined();
    expect(body.error?.code).toBe('share_expired');
    expect(countedBytes).toBe('0');
  });
});
