import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleApiRequest, handleConsoleApiRequest, handlePublicShareRequest } from './handler';
import { runDeletionMaintenance } from './deletion';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const bucket = `agent-drive-deletion-${randomUUID().replaceAll('-', '').slice(0, 18)}`;
const root = 'http://agent-drive.test';
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000',
  region: process.env.S3_REGION ?? 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? 'agent_drive_local',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? 'agent_drive_local_secret',
  },
});
const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
let previousBucket: string | undefined;
let bucketCreated = false;
const fixtureAccountIds: string[] = [];
const fixtureIdentityHashes: string[] = [];

async function consoleRequest(userId: string, path: string, method = 'GET', body?: unknown) {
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

async function bearerRequest(path: string, key: string, method = 'GET') {
  return handleApiRequest(
    new Request(`${root}/api/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${key}` },
    }),
  );
}

async function json(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

async function clearBucket() {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
        MaxKeys: 1000,
      }),
    );
    const objects = [
      ...(page.Versions ?? []).map((version) => ({
        Key: version.Key!,
        VersionId: version.VersionId,
      })),
      ...(page.DeleteMarkers ?? []).map((marker) => ({
        Key: marker.Key!,
        VersionId: marker.VersionId,
      })),
    ];
    if (objects.length)
      await s3.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }),
      );
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker);
}

async function createConsoleFixture(userId: string) {
  const account = await pool.query(
    `INSERT INTO accounts (name,external_clerk_user_id)
     VALUES ($1,$2) RETURNING id`,
    [`deletion-${randomUUID()}`, userId],
  );
  const accountId = account.rows[0]!.id as string;
  fixtureAccountIds.push(accountId);
  fixtureIdentityHashes.push(tokenHash(userId));
  const consoleAgent = await pool.query(
    `INSERT INTO agents (account_id,name) VALUES ($1,'__console__') RETURNING id`,
    [accountId],
  );
  const agent = await pool.query(
    'INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id',
    [accountId, `agent-${randomUUID()}`],
  );
  const drive = await pool.query(
    'INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id',
    [accountId, `drive-${randomUUID()}`],
  );
  const key = token();
  const keyRow = await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'deletion-regression',$3,$4::uuid[],ARRAY['read','write','delete','manage']::text[])
     RETURNING id`,
    [accountId, agent.rows[0]!.id, tokenHash(key), [drive.rows[0]!.id]],
  );
  return {
    accountId,
    consoleAgentId: consoleAgent.rows[0]!.id as string,
    agentId: agent.rows[0]!.id as string,
    driveId: drive.rows[0]!.id as string,
    key,
    keyId: keyRow.rows[0]!.id as string,
  };
}

async function putVersionedObject(key: string, body: string) {
  return s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
}

// Simulates the guarded cancellation contract a future route would perform:
// under account -> job row locks, atomically remove the job and restore account
// eligibility only while irreversible_started_at IS NULL. No production route
// invokes this today; tests use it to exercise both sides of the marker.
async function attemptGuardedCancel(jobId: string, accountId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT deleting_at FROM accounts WHERE id=$1 FOR UPDATE', [accountId]);
    const job = await client.query<{ irreversible_started_at: Date | null }>(
      'SELECT irreversible_started_at FROM deletion_jobs WHERE id=$1 FOR UPDATE',
      [jobId],
    );
    if (!job.rows[0] || job.rows[0].irreversible_started_at !== null) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query('DELETE FROM deletion_jobs WHERE id=$1', [jobId]);
    await client.query('UPDATE accounts SET deleting_at=NULL WHERE id=$1', [accountId]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Polls pg_stat_activity for backends Lock-waiting on a query matching the
// marker; used to prove a transaction reached a specific contested statement.
async function waitForLockWaiters(marker: string, expected: number) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND state = 'active' AND query ILIKE $1`,
      [marker],
    );
    if (Number(rows[0]!.n) >= expected) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error(`timed out waiting for ${expected} lock waiter(s) matching ${marker}`);
}

// Polls pg_stat_activity joined through pg_blocking_pids for Lock waiters
// matching the marker, returning each waiter's pid/query alongside every
// blocker's pid/query — used to prove exactly which transaction holds the
// contested lock, not just that something is waiting.
async function captureLockWaiters(marker: string) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const { rows } = await pool.query<{
      pid: number;
      query: string;
      blocker_pid: number;
      blocker_query: string;
    }>(
      `SELECT a.pid, a.query, b.pid AS blocker_pid, b.query AS blocker_query
         FROM pg_stat_activity a
         JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS blocker(pid) ON true
         JOIN pg_stat_activity b ON b.pid = blocker.pid
        WHERE a.wait_event_type = 'Lock' AND a.state = 'active' AND a.query ILIKE $1`,
      [marker],
    );
    if (rows.length) return rows;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error(`timed out waiting for a lock waiter matching ${marker}`);
}

beforeAll(async () => {
  previousBucket = process.env.S3_BUCKET;
  process.env.S3_BUCKET = bucket;
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  bucketCreated = true;
  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    }),
  );
});

afterAll(async () => {
  try {
    if (bucketCreated) {
      await clearBucket();
      await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
    }
  } finally {
    if (fixtureAccountIds.length) {
      await pool.query('DELETE FROM deletion_jobs WHERE account_id=ANY($1::uuid[])', [
        fixtureAccountIds,
      ]);
      await pool.query(
        `DELETE FROM file_events WHERE drive_id IN
           (SELECT id FROM drives WHERE account_id=ANY($1::uuid[]))`,
        [fixtureAccountIds],
      );
      await pool.query(`DELETE FROM audit_events WHERE account_id=ANY($1::uuid[])`, [
        fixtureAccountIds,
      ]);
      await pool.query('DELETE FROM billing_meter_reports WHERE account_id=ANY($1::uuid[])', [
        fixtureAccountIds,
      ]);
      await pool.query('DELETE FROM deletion_billing_receipts WHERE account_id=ANY($1::uuid[])', [
        fixtureAccountIds,
      ]);
      await pool.query('DELETE FROM billing_accounts WHERE account_id=ANY($1::uuid[])', [
        fixtureAccountIds,
      ]);
      await pool.query(
        `DELETE FROM versions WHERE drive_id IN
           (SELECT id FROM drives WHERE account_id=ANY($1::uuid[]))`,
        [fixtureAccountIds],
      );
      await pool.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [fixtureAccountIds]);
    }
    if (fixtureIdentityHashes.length)
      await pool.query(
        'DELETE FROM console_user_tombstones WHERE external_user_hash=ANY($1::text[])',
        [fixtureIdentityHashes],
      );
    if (previousBucket === undefined) delete process.env.S3_BUCKET;
    else process.env.S3_BUCKET = previousBucket;
    await s3.destroy();
    await pool.end();
  }
});

describe('deletion lifecycle', () => {
  it('stops after a takeover during billing closure without deleting identity or storage', async () => {
    const userId = `clerk_claim_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const stripeCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id,checkout_session_id)
       VALUES ($1,'developer',$2,'cs_known')`,
      [fixture.accountId, stripeCustomerId],
    );
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const closeBilling = vi.fn(async () => {
      await pool.query(
        `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '2 hours' WHERE id=$1`,
        [jobId],
      );
      return true;
    });
    const deleteIdentity = vi.fn(async () => undefined);
    const objectStore = { send: vi.fn() } as unknown as S3Client;

    await runDeletionMaintenance({
      objectStore,
      closeBilling,
      deleteIdentity,
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    expect(closeBilling).toHaveBeenCalledOnce();
    expect(deleteIdentity).not.toHaveBeenCalled();
    expect(objectStore.send).not.toHaveBeenCalled();
    const state = await pool.query<{ completed_at: Date | null; lease_until: Date }>(
      'SELECT completed_at,lease_until FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(state.rows[0]?.completed_at).toBeNull();
    expect(state.rows[0]?.lease_until.getTime()).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
  });

  it('does not read or delete identity after losing the claim before that phase', async () => {
    const userId = `clerk_identity_claim_${randomUUID()}`;
    await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const drainBilling = vi.fn(async () => {
      await pool.query(
        `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '2 hours' WHERE id=$1`,
        [jobId],
      );
    });
    const deleteIdentity = vi.fn(async () => undefined);
    const objectStore = { send: vi.fn() } as unknown as S3Client;

    await runDeletionMaintenance({
      objectStore,
      closeBilling: vi.fn(async () => true),
      deleteIdentity,
      drainBilling,
      jobIds: [jobId],
    });

    expect(drainBilling).toHaveBeenCalledOnce();
    expect(deleteIdentity).not.toHaveBeenCalled();
    expect(objectStore.send).not.toHaveBeenCalled();
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]
        ?.completed_at,
    ).toBeNull();
  });

  it('queues through the owner route and purges versioned drive data without touching neighbors', async () => {
    const userId = `e2e_${randomUUID()}`;
    const foreignUserId = `e2e_foreign_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const neighbor = await pool.query(
      'INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id',
      [fixture.accountId, `neighbor-${randomUUID()}`],
    );
    const neighborDriveId = neighbor.rows[0]!.id as string;
    await pool.query('UPDATE api_keys SET drive_ids=array_append(drive_ids,$2::uuid) WHERE id=$1', [
      fixture.keyId,
      neighborDriveId,
    ]);
    const path = `/deleted-${randomUUID()}.bin`;
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      fixture.driveId,
      path,
    ]);
    const fileId = file.rows[0]!.id as string;
    const firstVersionId = randomUUID();
    const secondVersionId = randomUUID();
    const firstObjectKey = `objects/${fixture.accountId}/${fixture.driveId}/${firstVersionId}`;
    const secondObjectKey = `objects/${fixture.accountId}/${fixture.driveId}/${secondVersionId}`;
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,5,'wrapped',$5),($6,$2,$3,$7,6,'wrapped',$5)`,
      [
        firstVersionId,
        fileId,
        fixture.driveId,
        firstObjectKey,
        fixture.agentId,
        secondVersionId,
        secondObjectKey,
      ],
    );
    await pool.query('UPDATE files SET current_version_id=$2,deleted_at=now() WHERE id=$1', [
      fileId,
      secondVersionId,
    ]);
    const shareId = randomUUID().replaceAll('-', '').slice(0, 22);
    await pool.query(
      `INSERT INTO shares (id,account_id,drive_id,file_id,version_id,agent_id,api_key_id,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '7 days')`,
      [
        shareId,
        fixture.accountId,
        fixture.driveId,
        fileId,
        secondVersionId,
        fixture.agentId,
        fixture.keyId,
      ],
    );
    const stagingKey = `staging/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await pool.query(
      `INSERT INTO upload_intents
         (api_key_id,account_id,agent_id,drive_id,path,staging_key,ciphertext_size,wrapped_key,
          conditional_mode,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,7,'wrapped','unconditional',now()+interval '1 hour')`,
      [fixture.keyId, fixture.accountId, fixture.agentId, fixture.driveId, path, stagingKey],
    );
    await pool.query(
      `INSERT INTO file_events (drive_id,file_id,operation,path,version_id,agent_id)
       VALUES ($1,$2,'delete',$3,$4,$5)`,
      [fixture.driveId, fileId, path, secondVersionId, fixture.agentId],
    );
    await putVersionedObject(firstObjectKey, 'older ciphertext');
    await putVersionedObject(secondObjectKey, 'new ciphertext');
    await putVersionedObject(secondObjectKey, 'replayed ciphertext');
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: secondObjectKey }));
    await putVersionedObject(stagingKey, 'uncommitted ciphertext');
    const neighborKey = `objects/${fixture.accountId}/${neighborDriveId}/${randomUUID()}`;
    await putVersionedObject(neighborKey, 'neighbor survives');

    const wrongConfirmation = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: 'not the drive name',
    });
    expect(wrongConfirmation.status).toBe(400);
    await createConsoleFixture(foreignUserId);
    const forbidden = await consoleRequest(foreignUserId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: (await pool.query('SELECT name FROM drives WHERE id=$1', [fixture.driveId]))
        .rows[0]!.name,
    });
    expect(forbidden.status).toBe(404);
    const bearerDelete = await bearerRequest(
      `console/drives/${fixture.driveId}`,
      fixture.key,
      'DELETE',
    );
    expect(bearerDelete.status).toBe(404);

    const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: (await pool.query('SELECT name FROM drives WHERE id=$1', [fixture.driveId]))
        .rows[0]!.name,
    });
    expect(queued.status).toBe(202);
    const deletion = (await json(queued)).deletion as { id: string; status: string };
    expect(deletion.status).toBe('pending');
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [deletion.id]);

    const oldKey = await bearerRequest(`drives/${fixture.driveId}/list`, fixture.key);
    expect(oldKey.status).toBe(403);
    const oldShare = await handlePublicShareRequest(shareId);
    expect(oldShare.status).toBe(404);

    const failedStore = {
      send: vi.fn().mockRejectedValue(new Error('private storage endpoint detail')),
    } as unknown as S3Client;
    await runDeletionMaintenance({ objectStore: failedStore, jobIds: [deletion.id] });
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount).toBe(
      1,
    );
    const failed = await pool.query('SELECT last_error FROM deletion_jobs WHERE id=$1', [
      deletion.id,
    ]);
    expect(failed.rows[0]!.last_error).toBe('Deletion cleanup is retryable.');
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({ objectStore: s3, jobIds: [deletion.id] });

    for (const prefix of [
      `objects/${fixture.accountId}/${fixture.driveId}/`,
      `staging/${fixture.accountId}/${fixture.driveId}/`,
    ]) {
      const versions = await s3.send(
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix }),
      );
      expect([...(versions.Versions ?? []), ...(versions.DeleteMarkers ?? [])]).toHaveLength(0);
    }
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount).toBe(
      0,
    );
    for (const table of ['files', 'versions', 'shares', 'upload_intents', 'file_events']) {
      expect(
        (await pool.query(`SELECT 1 FROM ${table} WHERE drive_id=$1`, [fixture.driveId])).rowCount,
      ).toBe(0);
    }
    expect(
      (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: neighborKey }))).ContentLength,
    ).toBe('neighbor survives'.length);

    const liveTargetKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await pool.query('INSERT INTO drives (id,account_id,name) VALUES ($1,$2,$3)', [
      fixture.driveId,
      fixture.accountId,
      `unexpected-${randomUUID()}`,
    ]);
    await putVersionedObject(liveTargetKey, 'must not purge a live drive');
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes' WHERE id=$1`,
      [deletion.id],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [deletion.id] });
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount).toBe(
      1,
    );
    expect(
      (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: liveTargetKey }))).ContentLength,
    ).toBe('must not purge a live drive'.length);
    // Completion is durable: the failed sweep records a retryable error but
    // never clears completed_at — a drive job whose target row is gone cannot
    // re-enter the active purge, so the sweep alone must keep retrying.
    const sweepFailed = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [deletion.id]);
    expect(sweepFailed.rows[0]!.completed_at).not.toBeNull();
    expect(sweepFailed.rows[0]!.last_error).toBe('Deletion cleanup is retryable.');
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    await pool.query(
      `UPDATE deletion_jobs SET completed_at=now(),last_swept_at=now()-interval '2 minutes',
         lease_until=NULL WHERE id=$1`,
      [deletion.id],
    );

    for (let version = 0; version < 101; version += 1)
      await putVersionedObject(stagingKey, `late presigned PUT replay ${version}`);
    await putVersionedObject(
      `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`,
      'late copied object replay',
    );
    const repeated = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: 'previously confirmed drive',
    });
    expect(repeated.status).toBe(202);
    expect(((await json(repeated)).deletion as { status: string }).status).toBe('complete');
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes' WHERE id=$1`,
      [deletion.id],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [deletion.id] });
    // The non-empty sweep leaves the leftovers for the next pass but keeps the
    // durable completion — the job never resurrects into an active purge.
    const partialSweep = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [deletion.id]);
    expect(partialSweep.rows[0]!.completed_at).not.toBeNull();
    expect(partialSweep.rows[0]!.last_error).toBe('Deletion cleanup is retryable.');
    // The retry is a sweep, not a re-purge: age last_swept_at past the
    // one-minute throttle so the next maintenance pass selects the job.
    await pool.query(
      `UPDATE deletion_jobs SET not_before=now(),lease_until=NULL,
         last_swept_at=now()-interval '2 minutes' WHERE id=$1`,
      [deletion.id],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [deletion.id] });
    for (const prefix of [
      `objects/${fixture.accountId}/${fixture.driveId}/`,
      `staging/${fixture.accountId}/${fixture.driveId}/`,
    ]) {
      const replay = await s3.send(
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix }),
      );
      expect([...(replay.Versions ?? []), ...(replay.DeleteMarkers ?? [])]).toHaveLength(0);
    }
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [deletion.id]))
        .rows[0]!.completed_at,
    ).not.toBeNull();
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [neighborDriveId])).rowCount).toBe(
      1,
    );
    expect(
      (await pool.query('SELECT drive_ids FROM api_keys WHERE id=$1', [fixture.keyId])).rows[0]!
        .drive_ids,
    ).toContain(neighborDriveId);
    expect(
      (await pool.query('SELECT drive_ids FROM api_keys WHERE id=$1', [fixture.keyId])).rows[0]!
        .drive_ids,
    ).not.toContain(fixture.driveId);

    // Completed jobs older than the 24-hour safety window stop being re-swept.
    await pool.query(
      `UPDATE deletion_jobs
          SET completed_at=now()-interval '25 hours',
              last_swept_at=now()-interval '25 hours',
              lease_until=NULL
        WHERE id=$1`,
      [deletion.id],
    );
    const beforeExpiredSweep = (
      await pool.query('SELECT last_swept_at FROM deletion_jobs WHERE id=$1', [deletion.id])
    ).rows[0]!.last_swept_at;
    await runDeletionMaintenance({ objectStore: s3, jobIds: [deletion.id] });
    const afterExpiredSweep = (
      await pool.query('SELECT last_swept_at FROM deletion_jobs WHERE id=$1', [deletion.id])
    ).rows[0]!.last_swept_at;
    expect(new Date(afterExpiredSweep).getTime()).toBe(new Date(beforeExpiredSweep).getTime());
  });

  it('uses exact microsecond cursors and isolates deletion and audit pages by account', async () => {
    const userId = `e2e_audit_${randomUUID()}`;
    const foreignUserId = `e2e_audit_foreign_${randomUUID()}`;
    const owner = await createConsoleFixture(userId);
    const foreign = await createConsoleFixture(foreignUserId);
    const timestampBase = '2099-02-03 04:05:06.';
    const auditIds: string[] = [];
    const deletionIds: string[] = [];
    for (const micros of ['123001', '123201', '123401', '123601']) {
      const audit = await pool.query(
        `INSERT INTO audit_events (account_id,agent_id,action,outcome,http_status,created_at)
         VALUES ($1,$2,'cursor.test','success',200,$3::timestamptz) RETURNING id`,
        [owner.accountId, owner.consoleAgentId, `${timestampBase}${micros}+00`],
      );
      auditIds.push(audit.rows[0]!.id as string);
      const deletion = await pool.query(
        `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before,requested_at)
         VALUES ('drive',$1,$2,now(),$3::timestamptz) RETURNING id`,
        [randomUUID(), owner.accountId, `${timestampBase}${micros}+00`],
      );
      deletionIds.push(deletion.rows[0]!.id as string);
    }
    const foreignDeletion = await pool.query(
      `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before,requested_at)
       VALUES ('drive',$1,$2,now(),'2099-02-03 04:05:06.999999+00') RETURNING id`,
      [randomUUID(), foreign.accountId],
    );
    await pool.query(
      `INSERT INTO audit_events (account_id,agent_id,action,outcome,http_status,created_at)
       VALUES ($1,$2,'foreign.test','success',200,'2099-02-03 04:05:06.999999+00')`,
      [foreign.accountId, foreign.consoleAgentId],
    );

    const auditSeen: string[] = [];
    let auditCursor: string | null = null;
    do {
      const query = auditCursor
        ? `audit?limit=2&cursor=${encodeURIComponent(auditCursor)}`
        : 'audit?limit=2';
      const page = await json(await consoleRequest(userId, query));
      auditSeen.push(...(page.items as Array<{ id: string }>).map((item) => item.id));
      auditCursor = page.nextCursor as string | null;
    } while (auditCursor);
    expect(auditSeen.filter((id) => auditIds.includes(id))).toEqual([...auditIds].reverse());
    expect(new Set(auditSeen).size).toBe(auditSeen.length);
    expect(auditSeen).not.toContain(
      (
        await pool.query(
          `SELECT id FROM audit_events WHERE account_id=$1 AND action='foreign.test'`,
          [foreign.accountId],
        )
      ).rows[0]!.id,
    );

    const deletionSeen: string[] = [];
    let deletionCursor: string | null = null;
    do {
      const query = deletionCursor
        ? `deletions?limit=2&cursor=${encodeURIComponent(deletionCursor)}`
        : 'deletions?limit=2';
      const page = await json(await consoleRequest(userId, query));
      deletionSeen.push(...(page.items as Array<{ id: string }>).map((item) => item.id));
      deletionCursor = page.nextCursor as string | null;
    } while (deletionCursor);
    expect(deletionSeen.filter((id) => deletionIds.includes(id))).toEqual(
      [...deletionIds].reverse(),
    );
    expect(new Set(deletionSeen).size).toBe(deletionSeen.length);
    expect(deletionSeen).not.toContain(foreignDeletion.rows[0]!.id);
  });

  it('rejects a copy whose drive is marked while its row lock is pending', async () => {
    const userId = `e2e_copy_race_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const fileId = randomUUID();
    const versionId = randomUUID();
    const sourceKey = `objects/${fixture.accountId}/${fixture.driveId}/${versionId}`;
    await pool.query(
      `INSERT INTO files (id,drive_id,path,current_version_id)
       VALUES ($1,$2,'/source.bin',$3)`,
      [fileId, fixture.driveId, versionId],
    );
    await pool.query(
      `INSERT INTO versions
         (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,7,'wrapped',$5)`,
      [versionId, fileId, fixture.driveId, sourceKey, fixture.agentId],
    );
    await putVersionedObject(sourceKey, 'source bytes');
    const machineCount = async () =>
      Number(
        (
          await pool.query('SELECT count(*)::int AS count FROM machines WHERE agent_id=$1', [
            fixture.agentId,
          ])
        ).rows[0]!.count,
      );
    const machinesBefore = await machineCount();
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query('UPDATE drives SET deleting_at=now() WHERE id=$1', [fixture.driveId]);
    const request = handleApiRequest(
      new Request(`${root}/api/v1/drives/${fixture.driveId}/copy`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fixture.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ path: '/source.bin', destinationPath: '/copy.bin' }),
      }),
    );
    try {
      await vi.waitFor(
        async () => {
          const blocked = await pool.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE wait_event_type='Lock'
                AND query LIKE '%deleting_at IS NULL FOR UPDATE%'`,
          );
          expect(blocked.rowCount).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
      await client.query('COMMIT');
      const response = await request;
      expect(response.status).toBe(404);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    expect(
      (
        await pool.query('SELECT count(*)::int AS count FROM versions WHERE drive_id=$1', [
          fixture.driveId,
        ])
      ).rows[0]!.count,
    ).toBe(1);
    expect(await machineCount()).toBe(machinesBefore);
    const objects = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/${fixture.driveId}/`,
      }),
    );
    expect(
      [...(objects.Versions ?? []), ...(objects.DeleteMarkers ?? [])].map((v) => v.Key),
    ).toEqual([sourceKey]);
  });

  it('blocks ambiguous and pending account billing state, then finalizes without resurrecting identity', async () => {
    const userId = `clerk_paid_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const stripeCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
    const privateEmail = `private-${randomUUID()}@example.test`;
    const privateAgentName = `private-agent-${randomUUID()}`;
    const privateDriveName = `private-drive-${randomUUID()}`;
    const privateFilePath = `/private-file-${randomUUID()}.bin`;
    const fileId = randomUUID();
    const versionId = randomUUID();
    const objectKey = `objects/${fixture.accountId}/${fixture.driveId}/${versionId}`;
    const stagingKey = `staging/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await pool.query('UPDATE agents SET name=$2 WHERE id=$1', [fixture.agentId, privateAgentName]);
    await pool.query('UPDATE drives SET name=$2 WHERE id=$1', [fixture.driveId, privateDriveName]);
    await pool.query(
      'INSERT INTO files (id,drive_id,path,current_version_id) VALUES ($1,$2,$3,$4)',
      [fileId, fixture.driveId, privateFilePath, versionId],
    );
    await pool.query(
      `INSERT INTO versions
         (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,7,'wrapped',$5)`,
      [versionId, fileId, fixture.driveId, objectKey, fixture.agentId],
    );
    await putVersionedObject(objectKey, 'paid account ciphertext');
    await putVersionedObject(stagingKey, 'paid account staging');
    await pool.query(
      `INSERT INTO billing_accounts
         (account_id,plan,stripe_customer_id,checkout_idempotency_key)
       VALUES ($1,'developer',$2,'checkout-ambiguous')
       ON CONFLICT (account_id) DO UPDATE SET
         plan='developer',stripe_customer_id=$2,
         checkout_idempotency_key='checkout-ambiguous',checkout_session_id=NULL`,
      [fixture.accountId, stripeCustomerId],
    );
    await pool.query('UPDATE billing_accounts SET alert_email=$2 WHERE account_id=$1', [
      fixture.accountId,
      privateEmail,
    ]);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    const deletion = (await json(queued)).deletion as { id: string };
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [deletion.id]);
    await pool.query(
      `INSERT INTO billing_meter_reports (account_id,period_start,stripe_customer_id,cents)
       VALUES ($1,date_trunc('month',now()),$2,1)`,
      [fixture.accountId, stripeCustomerId],
    );
    const closeBilling = vi
      .fn()
      .mockRejectedValueOnce(new Error('provider response must not leak'))
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const drainBilling = vi.fn(async () => undefined);
    const deleteIdentity = vi
      .fn()
      .mockRejectedValueOnce(new Error('identity provider detail'))
      .mockResolvedValue(undefined);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(closeBilling).not.toHaveBeenCalled();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
    await pool.query(
      `UPDATE billing_accounts SET checkout_session_id='cs_known'
        WHERE account_id=$1`,
      [fixture.accountId],
    );
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(closeBilling).not.toHaveBeenCalled();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
    await pool.query(
      `UPDATE billing_meter_reports SET reported_at=now()
        WHERE account_id=$1 AND reported_at IS NULL`,
      [fixture.accountId],
    );
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(closeBilling).toHaveBeenCalledWith(fixture.accountId, stripeCustomerId);
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
    expect(
      (await pool.query('SELECT billing_closed_at FROM deletion_jobs WHERE id=$1', [deletion.id]))
        .rows[0]!.billing_closed_at,
    ).toBeNull();

    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(deleteIdentity).not.toHaveBeenCalled();
    expect(closeBilling).toHaveBeenCalledTimes(2);
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
    expect(
      (await pool.query('SELECT billing_closed_at FROM deletion_jobs WHERE id=$1', [deletion.id]))
        .rows[0]!.billing_closed_at,
    ).toBeNull();
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(deleteIdentity).toHaveBeenCalledOnce();
    expect(closeBilling).toHaveBeenCalledTimes(3);
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
    expect((await pool.query('SELECT 1 FROM files WHERE id=$1', [fileId])).rowCount).toBe(1);
    expect(
      (await pool.query('SELECT billing_closed_at FROM deletion_jobs WHERE id=$1', [deletion.id]))
        .rows[0]!.billing_closed_at,
    ).not.toBeNull();
    expect(
      (await pool.query('SELECT identity_deleted_at FROM deletion_jobs WHERE id=$1', [deletion.id]))
        .rows[0]!.identity_deleted_at,
    ).toBeNull();

    const failedStore = {
      send: vi.fn().mockRejectedValue(new Error('private storage endpoint detail')),
    } as unknown as S3Client;
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({
      objectStore: failedStore,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(deleteIdentity).toHaveBeenCalledTimes(2);
    expect(closeBilling).toHaveBeenCalledTimes(3);
    expect(
      (await pool.query('SELECT identity_deleted_at FROM deletion_jobs WHERE id=$1', [deletion.id]))
        .rows[0]!.identity_deleted_at,
    ).not.toBeNull();
    expect(
      (await pool.query('SELECT last_error FROM deletion_jobs WHERE id=$1', [deletion.id])).rows[0]!
        .last_error,
    ).toBe('Deletion cleanup is retryable.');
    expect((await pool.query('SELECT 1 FROM files WHERE id=$1', [fileId])).rowCount).toBe(1);
    expect(
      (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }))).ContentLength,
    ).toBe('paid account ciphertext'.length);
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      deletion.id,
    ]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      drainBilling,
      deleteIdentity,
      jobIds: [deletion.id],
    });
    expect(deleteIdentity).toHaveBeenCalledTimes(2);
    expect(closeBilling).toHaveBeenCalledTimes(3);
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query('SELECT 1 FROM console_user_tombstones WHERE external_user_hash=$1', [
          tokenHash(userId),
        ])
      ).rowCount,
    ).toBe(1);
    expect((await bearerRequest('whoami', fixture.key)).status).toBe(401);
    expect((await consoleRequest(userId, 'deletions')).status).toBe(401);
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE external_clerk_user_id=$1', [userId]))
        .rowCount,
    ).toBe(0);
    expect((await pool.query('SELECT 1 FROM files WHERE id=$1', [fileId])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM versions WHERE id=$1', [versionId])).rowCount).toBe(0);
    for (const prefix of [`objects/${fixture.accountId}/`, `staging/${fixture.accountId}/`]) {
      const remaining = await s3.send(
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix }),
      );
      expect([...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])]).toHaveLength(0);
    }
    const receipt = await pool.query<{ statement: Record<string, unknown> }>(
      `SELECT statement FROM deletion_billing_receipts
        WHERE account_id=$1 ORDER BY period_start DESC LIMIT 1`,
      [fixture.accountId],
    );
    expect(receipt.rowCount).toBe(1);
    expect(receipt.rows[0]!.statement.plan).toBe('developer');
    expect(receipt.rows[0]!.statement.totalCents).toBe('2000');
    const receiptJson = JSON.stringify(receipt.rows[0]!.statement);
    for (const privateValue of [
      userId,
      stripeCustomerId,
      privateEmail,
      privateAgentName,
      privateDriveName,
      privateFilePath,
    ]) {
      expect(receiptJson).not.toContain(privateValue);
    }

    const freeUserId = `e2e_free_${randomUUID()}`;
    const free = await createConsoleFixture(freeUserId);
    const freeQueued = await consoleRequest(freeUserId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const freeJobId = ((await json(freeQueued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [freeJobId]);
    const freeCloseBilling = vi.fn(async () => true);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: freeCloseBilling,
      drainBilling,
      jobIds: [freeJobId],
    });
    expect(freeCloseBilling).not.toHaveBeenCalled();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [free.accountId])).rowCount,
    ).toBe(0);
  });

  it('deletes an account whose drive has a trace inbox, an active webhook token and the openrouter agent', async () => {
    const userId = `e2e_trace_${randomUUID()}`;
    const f = await createConsoleFixture(userId);
    const openrouter = await pool.query(
      "INSERT INTO agents (account_id,name) VALUES ($1,'openrouter') RETURNING id",
      [f.accountId],
    );
    await pool.query(
      `INSERT INTO drive_trace_inboxes (drive_id,account_id,key_id,public_key,wrapped_private_key)
       VALUES ($1,$2,$3,'pk','wpk')`,
      [f.driveId, f.accountId, randomUUID()],
    );
    await pool.query(
      `INSERT INTO drive_webhook_tokens (drive_id,account_id,agent_id,token_hash)
       VALUES ($1,$2,$3,$4)`,
      [f.driveId, f.accountId, openrouter.rows[0]!.id, tokenHash(token())],
    );
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });
    expect((await pool.query('SELECT 1 FROM accounts WHERE id=$1', [f.accountId])).rowCount).toBe(
      0,
    );
    expect(
      (await pool.query('SELECT 1 FROM drive_webhook_tokens WHERE account_id=$1', [f.accountId]))
        .rowCount,
    ).toBe(0);
  });

  it('preserves an atomically completed job when the account was already removed mid-purge', async () => {
    const userId = `clerk_gone_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const drainBilling = vi.fn(async () => {
      // Simulate a prior attempt's final transaction committing atomically:
      // the account row is gone and completed_at is recorded on the surviving
      // job row with the lease cleared. Step checkpoints or billing receipts
      // alone would not be completion evidence.
      await pool.query(`UPDATE deletion_jobs SET completed_at=now(),lease_until=NULL WHERE id=$1`, [
        jobId,
      ]);
      await pool.query('DELETE FROM accounts WHERE id=$1', [fixture.accountId]);
    });

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity: vi.fn(async () => undefined),
      drainBilling,
      jobIds: [jobId],
    });

    const job = await pool.query<{ completed_at: Date | null; last_error: string | null }>(
      'SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(job.rows[0]?.completed_at).not.toBeNull();
    expect(job.rows[0]?.last_error).toBeNull();
  });

  it('keeps a live account without deleting_at an error, not a completion', async () => {
    const userId = `clerk_unmarked_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const drainBilling = vi.fn(async () => {
      // The account survives but its deletion mark was cleared mid-purge.
      await pool.query('UPDATE accounts SET deleting_at=NULL WHERE id=$1', [fixture.accountId]);
    });

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity: vi.fn(async () => undefined),
      drainBilling,
      jobIds: [jobId],
    });

    const job = await pool.query<{ completed_at: Date | null; last_error: string | null }>(
      'SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(job.rows[0]?.completed_at).toBeNull();
    expect(job.rows[0]?.last_error).not.toBeNull();
    // The account itself is untouched.
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
  });

  it('does not complete when the worker lost the job lease', async () => {
    const userId = `clerk_lease_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const drainBilling = vi.fn(async () => {
      await pool.query('DELETE FROM accounts WHERE id=$1', [fixture.accountId]);
      // Another worker took over: this run's lease is stale.
      await pool.query(
        `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '2 hours' WHERE id=$1`,
        [jobId],
      );
    });

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity: vi.fn(async () => undefined),
      drainBilling,
      jobIds: [jobId],
    });

    const job = await pool.query<{ completed_at: Date | null; lease_until: Date }>(
      'SELECT completed_at,lease_until FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(job.rows[0]?.completed_at).toBeNull();
    // The stolen lease is left alone: no completion, no release.
    expect(job.rows[0]?.lease_until.getTime()).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
  });

  it('fails closed when the account is gone without durable completion evidence', async () => {
    const userId = `clerk_unevidenced_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const drainBilling = vi.fn(async () => {
      // The account disappears with no checkpoint or receipt on the job, so
      // nothing attributes the deletion to this job: completion must fail closed.
      await pool.query('DELETE FROM accounts WHERE id=$1', [fixture.accountId]);
    });

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity: vi.fn(async () => undefined),
      drainBilling,
      jobIds: [jobId],
    });

    const job = await pool.query<{ completed_at: Date | null; last_error: string | null }>(
      'SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(job.rows[0]?.completed_at).toBeNull();
    expect(job.rows[0]?.last_error).not.toBeNull();
  });

  it('rejects cancellation once the irreversible marker commits', async () => {
    const userId = `clerk_cancel_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const objectKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(objectKey, 'deleted after checkpoint');
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    let cancelResult: boolean | undefined;
    const deleteIdentity = vi.fn(async () => {
      // The marker transaction already committed before this external call,
      // so the guarded cancel contract must refuse under its account -> job
      // locks and leave deleting_at untouched.
      cancelResult = await attemptGuardedCancel(jobId, fixture.accountId);
    });

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity,
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    expect(cancelResult).toBe(false);
    expect(deleteIdentity).toHaveBeenCalledOnce();
    const job = await pool.query<{
      completed_at: Date | null;
      identity_deleted_at: Date | null;
      irreversible_started_at: Date | null;
    }>(
      'SELECT completed_at,identity_deleted_at,irreversible_started_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    // Cancellation was rejected, so the purge ran to completion: the account
    // row is gone and the object was deleted.
    expect(job.rows[0]?.completed_at).not.toBeNull();
    expect(job.rows[0]?.identity_deleted_at).not.toBeNull();
    expect(job.rows[0]?.irreversible_started_at).not.toBeNull();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
    const remaining = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect([...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])]).toHaveLength(0);
  });

  it('stops object deletion when deleting_at is invalidly cleared mid-purge', async () => {
    const userId = `e2e_batch_cancel_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const objectKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    const stagingKey = `staging/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(objectKey, 'first batch');
    await putVersionedObject(stagingKey, 'must survive');
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    // An invalid/manual clear racing the first batch — it bypasses the guarded
    // cancel contract, which cannot run once the irreversible marker commits.
    // The purge must still stop: no further irreversible calls, no completion.
    const store = {
      send: vi.fn(async (command: unknown) => {
        const result = await s3.send(command as never);
        if (command instanceof DeleteObjectsCommand)
          await pool.query('UPDATE accounts SET deleting_at=NULL WHERE id=$1', [fixture.accountId]);
        return result;
      }),
    } as unknown as S3Client;

    await runDeletionMaintenance({
      objectStore: store,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    const job = await pool.query<{ completed_at: Date | null; last_error: string | null }>(
      'SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(job.rows[0]?.completed_at).toBeNull();
    expect(job.rows[0]?.last_error).not.toBeNull();
    const objectsPrefix = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect([
      ...(objectsPrefix.Versions ?? []),
      ...(objectsPrefix.DeleteMarkers ?? []),
    ]).toHaveLength(0);
    expect(
      (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: stagingKey }))).ContentLength,
    ).toBe('must survive'.length);

    // A retry stays conservatively failing: the account is not treated as
    // cancelled and the job never completes on the invalid state.
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      jobId,
    ]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });
    const retry = await pool.query<{ completed_at: Date | null }>(
      'SELECT completed_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(retry.rows[0]?.completed_at).toBeNull();
    expect(
      (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: stagingKey }))).ContentLength,
    ).toBe('must survive'.length);
  });

  it('cancels atomically before the irreversible checkpoint and restores eligibility', async () => {
    const userId = `clerk_pre_cancel_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const objectKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(objectKey, 'must survive');
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const deleteIdentity = vi.fn(async () => undefined);
    // The only remaining cancellable window is before a worker claims the job:
    // the irreversible marker now commits before drainOutboxes, so a cancel
    // attempted during the billing drain is already refused (covered by the
    // drain-ordering regression below).
    expect(await attemptGuardedCancel(jobId, fixture.accountId)).toBe(true);

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity,
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    expect(deleteIdentity).not.toHaveBeenCalled();
    expect((await pool.query('SELECT 1 FROM deletion_jobs WHERE id=$1', [jobId])).rowCount).toBe(0);
    expect(
      (await pool.query('SELECT deleting_at FROM accounts WHERE id=$1', [fixture.accountId]))
        .rows[0]!.deleting_at,
    ).toBeNull();
    expect(
      (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }))).ContentLength,
    ).toBe('must survive'.length);
  });

  it('commits the irreversible marker before the first object batch', async () => {
    const userId = `clerk_marker_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const objectKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(objectKey, 'deleted after checkpoint');
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const store = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof DeleteObjectsCommand) {
          // No S3 batch may begin before the phase marker commits.
          const marker = await pool.query<{ irreversible_started_at: Date | null }>(
            'SELECT irreversible_started_at FROM deletion_jobs WHERE id=$1',
            [jobId],
          );
          expect(marker.rows[0]!.irreversible_started_at).not.toBeNull();
        }
        return s3.send(command as never);
      }),
    } as unknown as S3Client;

    await runDeletionMaintenance({
      objectStore: store,
      closeBilling: vi.fn(async () => true),
      deleteIdentity: vi.fn(async () => undefined),
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    const job = await pool.query<{
      completed_at: Date | null;
      irreversible_started_at: Date | null;
    }>('SELECT completed_at,irreversible_started_at FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(job.rows[0]?.completed_at).not.toBeNull();
    expect(job.rows[0]?.irreversible_started_at).not.toBeNull();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
  });

  it('retains the phase marker and deletion state when identity deletion fails', async () => {
    const userId = `clerk_retry_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    let fail = true;
    const deleteIdentity = vi.fn(async () => {
      if (fail) throw new Error('clerk unavailable');
    });
    const adapters = {
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      deleteIdentity,
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    };

    await runDeletionMaintenance(adapters);

    // The marker committed before the failed external call and is retained;
    // deleting_at and the account survive for the retry.
    const mid = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
      identity_deleted_at: Date | null;
      irreversible_started_at: Date | null;
    }>(
      'SELECT completed_at,last_error,identity_deleted_at,irreversible_started_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(mid.rows[0]?.irreversible_started_at).not.toBeNull();
    expect(mid.rows[0]?.identity_deleted_at).toBeNull();
    expect(mid.rows[0]?.completed_at).toBeNull();
    expect(mid.rows[0]?.last_error).not.toBeNull();
    expect(deleteIdentity).toHaveBeenCalledOnce();
    expect(
      (await pool.query('SELECT deleting_at FROM accounts WHERE id=$1', [fixture.accountId]))
        .rows[0]!.deleting_at,
    ).not.toBeNull();

    fail = false;
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      jobId,
    ]);
    await runDeletionMaintenance(adapters);

    const done = await pool.query<{
      completed_at: Date | null;
      identity_deleted_at: Date | null;
    }>('SELECT completed_at,identity_deleted_at FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(done.rows[0]?.completed_at).not.toBeNull();
    expect(done.rows[0]?.identity_deleted_at).not.toBeNull();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
  });

  it('recovers a drive job whose row was cascaded by a completed account purge', async () => {
    const userId = `e2e_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const driveJob = await pool.query(
      `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before)
       VALUES ('drive',$1,$2,now()) RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    // The account purge's atomic final state: its job's completed_at commits
    // with the account removal, which cascades every drive row.
    await pool.query(
      `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before,completed_at,lease_until)
       VALUES ('account',$1,$1,now(),now(),NULL)`,
      [fixture.accountId],
    );
    const leftover = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(leftover, 'swept by the recovered drive job');
    await pool.query('DELETE FROM accounts WHERE id=$1', [fixture.accountId]);

    await runDeletionMaintenance({ objectStore: s3, jobIds: [driveJob.rows[0]!.id] });

    const state = await pool.query<{
      completed_at: Date | null;
      irreversible_started_at: Date | null;
    }>('SELECT completed_at,irreversible_started_at FROM deletion_jobs WHERE id=$1', [
      driveJob.rows[0]!.id,
    ]);
    expect(state.rows[0]?.irreversible_started_at).not.toBeNull();
    expect(state.rows[0]?.completed_at).not.toBeNull();
    const remaining = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/${fixture.driveId}/`,
      }),
    );
    expect([...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])]).toHaveLength(0);
  });

  it('fails closed for a drive job whose row is missing without completion evidence', async () => {
    const userId = `e2e_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const orphanKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(orphanKey, 'must survive an orphaned drive job');
    // The drive row is gone while the account is healthy, no account purge
    // completed, and the job never committed its irreversible marker: nothing
    // durable explains the missing row, so the sweep must not start.
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    const driveJob = await pool.query(
      `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before)
       VALUES ('drive',$1,$2,now()) RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const send = vi.fn();
    const spyStore = { send } as unknown as S3Client;

    await runDeletionMaintenance({ objectStore: spyStore, jobIds: [driveJob.rows[0]!.id] });

    const state = await pool.query<{
      completed_at: Date | null;
      irreversible_started_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,irreversible_started_at,last_error FROM deletion_jobs WHERE id=$1', [
      driveJob.rows[0]!.id,
    ]);
    expect(state.rows[0]?.completed_at).toBeNull();
    expect(state.rows[0]?.irreversible_started_at).toBeNull();
    expect(state.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
    expect(send).not.toHaveBeenCalled();
    await expect(
      s3.send(new HeadObjectCommand({ Bucket: bucket, Key: orphanKey })),
    ).resolves.toMatchObject({ ContentLength: 'must survive an orphaned drive job'.length });
  });

  it('keeps a completed account job durable while its sweep retries leftovers and errors', async () => {
    const userId = `e2e_sweep_account_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
    const completed = await pool.query<{ completed_at: Date | null }>(
      'SELECT completed_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(completed.rows[0]?.completed_at).not.toBeNull();

    // More leftover objects than one sweep batch: completion must stay durable
    // and the sweep must retry on its own instead of resurrecting the job into
    // a purge that can never run for an absent account.
    for (let index = 0; index < 101; index += 1)
      await putVersionedObject(`objects/${fixture.accountId}/late-${index}`, 'late upload');
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const afterSweep = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(afterSweep.rows[0]?.completed_at).not.toBeNull();
    expect(afterSweep.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
    const partial = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect([...(partial.Versions ?? []), ...(partial.DeleteMarkers ?? [])].length).toBeLessThan(
      101,
    );

    // A transient store error retries the same way: the catch path must not
    // clear completed_at for an account job either.
    const failing = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof ListObjectVersionsCommand) throw new Error('transient list');
        return s3.send(command as never);
      }),
    } as unknown as S3Client;
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: failing, jobIds: [jobId] });
    const afterError = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(afterError.rows[0]?.completed_at).not.toBeNull();
    expect(afterError.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');

    // Recovery: the next eligible sweep finishes the leftovers and still keeps
    // the completion record.
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const recovered = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect([...(recovered.Versions ?? []), ...(recovered.DeleteMarkers ?? [])]).toHaveLength(0);
    const final = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(final.rows[0]?.completed_at).not.toBeNull();
    expect(final.rows[0]?.last_error).toBeNull();
  });

  it('keeps a completed drive job durable while its legacy sweep retries leftovers', async () => {
    const userId = `e2e_sweep_drive_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    // Pre-0036 shape: the job completed before the irreversible checkpoint
    // existed, so irreversible_started_at stays NULL, and the drive row is
    // already gone while the account remains healthy. An active-purge retry
    // would fail closed on the missing row forever — only the post-completion
    // sweep can reclaim leftovers, so completion must stay durable.
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    const job = await pool.query<{ id: string }>(
      `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before,completed_at,lease_until)
       VALUES ('drive',$1,$2,now(),now()-interval '25 hours',NULL) RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const jobId = job.rows[0]!.id;
    // More leftovers than one sweep batch, aged past the 24-hour tail: the
    // dirty-sweep clause must keep the job eligible even though completion
    // predates the checkpoint.
    for (let index = 0; index < 101; index += 1)
      await putVersionedObject(
        `objects/${fixture.accountId}/${fixture.driveId}/late-${index}`,
        'late upload',
      );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const afterSweep = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(afterSweep.rows[0]?.completed_at).not.toBeNull();
    expect(afterSweep.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
    const partial = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/${fixture.driveId}/`,
      }),
    );
    expect([...(partial.Versions ?? []), ...(partial.DeleteMarkers ?? [])].length).toBeLessThan(
      101,
    );

    // A transient store error retries the same way: the catch path must not
    // resurrect the completed drive job into a purge that cannot verify it.
    const failing = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof ListObjectVersionsCommand) throw new Error('transient list');
        return s3.send(command as never);
      }),
    } as unknown as S3Client;
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: failing, jobIds: [jobId] });
    const afterError = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(afterError.rows[0]?.completed_at).not.toBeNull();
    expect(afterError.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');

    // Recovery: the next eligible sweep finishes the leftovers and still
    // keeps the completion record.
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const recovered = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/${fixture.driveId}/`,
      }),
    );
    expect([...(recovered.Versions ?? []), ...(recovered.DeleteMarkers ?? [])]).toHaveLength(0);
    const final = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(final.rows[0]?.completed_at).not.toBeNull();
    expect(final.rows[0]?.last_error).toBeNull();
  });

  it('keeps sweeping a completed account job past the 24-hour window until its sweep is clean', async () => {
    const userId = `e2e_sweep_aged_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();

    // Age the completion past the 24-hour confirmation tail with a dirty
    // sweep marker and a leftover object. The account row is gone and can
    // never re-enter the active purge, so this sweep is the only path that
    // reclaims the object — it must still be selected.
    await putVersionedObject(`objects/${fixture.accountId}/aged-late`, 'aged leftover');
    await pool.query(
      `UPDATE deletion_jobs
          SET completed_at = now() - interval '25 hours',
              last_error = 'Deletion cleanup is retryable.',
              last_swept_at = now() - interval '2 minutes'
        WHERE id = $1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const afterRetry = await pool.query<{
      last_error: string | null;
      last_swept_at: Date | null;
      completed_at: Date | null;
    }>('SELECT last_error,last_swept_at,completed_at FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(afterRetry.rows[0]?.last_error).toBeNull();
    expect(afterRetry.rows[0]?.completed_at).not.toBeNull();
    const remaining = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect([...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])]).toHaveLength(0);

    // The clean sweep is the durable terminal checkpoint: even with the
    // throttle satisfied, an aged job whose last sweep was clean is no
    // longer selected — last_swept_at must not be re-stamped.
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at = '2001-01-01T00:00:00Z' WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const afterClean = await pool.query<{ last_swept_at: Date | null }>(
      'SELECT last_swept_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(afterClean.rows[0]?.last_swept_at?.getTime()).toBe(Date.UTC(2001, 0, 1));
  });

  it('keeps an interrupted completed sweep eligible after its lease is lost', async () => {
    const userId = `e2e_sweep_crash_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    // A completed job past a previous clean sweep but still inside the
    // 24-hour tail: eligible for exactly one more sweep.
    const job = await pool.query<{ id: string }>(
      `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before,completed_at,last_swept_at,lease_until)
       VALUES ('drive',$1,$2,now(),now()-interval '23 hours',now()-interval '2 minutes',NULL)
       RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const jobId = job.rows[0]!.id;
    const leftover = `objects/${fixture.accountId}/${fixture.driveId}/interrupted-${randomUUID()}`;
    await putVersionedObject(leftover, 'must survive an interrupted sweep');

    // A worker claimed this sweep and then lost its lease before the
    // checkpoint — a hard crash leaves no catch-path update. The claim itself
    // must mark the job dirty, or the job becomes unsweepable once the
    // 24-hour tail ends: last_swept_at stays recent and last_error would
    // otherwise remain NULL.
    const leaseThief = {
      send: vi.fn(async (command: unknown) => {
        const result = await s3.send(command as never);
        if (command instanceof ListObjectVersionsCommand)
          await pool.query(
            `UPDATE deletion_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,
            [jobId],
          );
        return result;
      }),
    } as unknown as S3Client;
    await runDeletionMaintenance({ objectStore: leaseThief, jobIds: [jobId] });

    const crashed = await pool.query<{
      completed_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,last_error FROM deletion_jobs WHERE id=$1', [jobId]);
    expect(crashed.rows[0]?.completed_at).not.toBeNull();
    expect(crashed.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
    const surviving = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/${fixture.driveId}/`,
      }),
    );
    expect([...(surviving.Versions ?? []), ...(surviving.DeleteMarkers ?? [])].length).toBe(1);

    // Aged past the tail, only the dirty marker keeps the job eligible: the
    // retry sweeps the leftover and reaches the clean terminal checkpoint.
    await pool.query(
      `UPDATE deletion_jobs SET completed_at=now()-interval '25 hours',lease_until=NULL WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const recovered = await pool.query<{ last_error: string | null; completed_at: Date | null }>(
      'SELECT last_error,completed_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(recovered.rows[0]?.completed_at).not.toBeNull();
    expect(recovered.rows[0]?.last_error).toBeNull();
    const drained = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/${fixture.driveId}/`,
      }),
    );
    expect([...(drained.Versions ?? []), ...(drained.DeleteMarkers ?? [])]).toHaveLength(0);

    // The clean checkpoint is terminal: even with the sweep throttle
    // satisfied and completion aged, the job is not selected again.
    await pool.query(`UPDATE deletion_jobs SET last_swept_at='2001-01-01T00:00:00Z' WHERE id=$1`, [
      jobId,
    ]);
    const send = vi.fn(async (command: unknown) => s3.send(command as never));
    await runDeletionMaintenance({
      objectStore: { send } as unknown as S3Client,
      jobIds: [jobId],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('stops a completed sweep when the worker lease is lost before a batch', async () => {
    const userId = `e2e_sweep_lease_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const driveName = (
      await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
    ).rows[0]!.name;
    const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: driveName,
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();

    const leftover = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await putVersionedObject(leftover, 'must survive a stolen lease');
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    // Another worker takes the lease between the listing and the delete: the
    // sweep must re-verify its own claim immediately before dispatching.
    const send = vi.fn(async (command: unknown) => {
      const result = await s3.send(command as never);
      if (command instanceof ListObjectVersionsCommand)
        await pool.query(
          `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '2 hours' WHERE id=$1`,
          [jobId],
        );
      return result;
    });
    await runDeletionMaintenance({
      objectStore: { send } as unknown as S3Client,
      jobIds: [jobId],
    });

    expect(
      send.mock.calls.filter(([command]) => command instanceof DeleteObjectsCommand),
    ).toHaveLength(0);
    await expect(
      s3.send(new HeadObjectCommand({ Bucket: bucket, Key: leftover })),
    ).resolves.toMatchObject({ ContentLength: 'must survive a stolen lease'.length });
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
  });

  it('does not dispatch identity deletion after the mark is invalidated', async () => {
    const userId = `clerk_guard_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const stripeCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id,checkout_session_id)
       VALUES ($1,'developer',$2,'cs_known')`,
      [fixture.accountId, stripeCustomerId],
    );
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const closeBilling = vi.fn(async () => {
      // An invalid/manual unmark after the irreversible marker committed: the
      // pre-dispatch recheck must stop the provider call, not only the
      // post-call checkpoint.
      await pool.query('UPDATE accounts SET deleting_at=NULL WHERE id=$1', [fixture.accountId]);
      return true;
    });
    const deleteIdentity = vi.fn(async () => undefined);

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling,
      deleteIdentity,
      drainBilling: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    expect(closeBilling).toHaveBeenCalledOnce();
    expect(deleteIdentity).not.toHaveBeenCalled();
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).toBeNull();
  });

  it('commits the irreversible marker before draining billing outboxes', async () => {
    const userId = `clerk_drain_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    let cancelResult: boolean | undefined;
    const drainBilling = vi.fn(async () => {
      // Meter reports and notification email are external submissions: once
      // they are dispatched the deletion must already be uncancellable.
      cancelResult = await attemptGuardedCancel(jobId, fixture.accountId);
    });

    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling,
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    expect(drainBilling).toHaveBeenCalledOnce();
    expect(cancelResult).toBe(false);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
  });

  it('commits queued billing deliveries atomically with the irreversible marker', async () => {
    const userId = `clerk_atomic_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    try {
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, `cus_${randomUUID().replaceAll('-', '')}`],
      );
      const queued = await consoleRequest(userId, 'account', 'DELETE', {
        confirmation: 'DELETE MY ACCOUNT',
      });
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      // The delete request queues no billing deliveries — usage reports are
      // created only inside the marker transaction. This usage lands after
      // the request, so the marker transaction is the first to see it and
      // must be the first to queue its delivery.
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,now(),'objects/deleted-marker')`,
        // One byte beyond the developer plan's 100 GiB inclusion: a one-cent report.
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401'],
      );
      const baseline = await pool.query<{ reports: number; periods: number }>(
        `SELECT
           (SELECT count(*)::int FROM billing_meter_reports
             WHERE account_id=$1 AND reported_at IS NULL) AS reports,
           (SELECT count(*)::int FROM billing_periods WHERE account_id=$1) AS periods`,
        [fixture.accountId],
      );
      const baselineReports = baseline.rows[0]!.reports;
      const baselinePeriods = baseline.rows[0]!.periods;
      // The request queued nothing: no pending reports, no period upsert.
      expect(baselineReports).toBe(0);
      expect(baselinePeriods).toBe(0);
      // The purge deletes the account's billing rows on completion, so the
      // dispatch-time observation is captured here and asserted after.
      let dispatchMarker: Date | null | undefined;
      let dispatchPendingReports: number | undefined;

      // Stall the marker transaction on the billing_accounts row lock: while
      // it is blocked, a concurrent reader — standing in for the billing
      // worker's global drainOutboxes — must observe neither the queued
      // delivery nor the marker. Both become visible only at commit.
      const locker = await pool.connect();
      const waitForBillingLock = async () => {
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND state = 'active'
                AND query ILIKE '%billing_accounts%'`,
          );
          if (Number(rows[0]!.n) >= 1) return;
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
        throw new Error('timed out waiting for the purge to block on billing_accounts');
      };
      try {
        await locker.query('BEGIN');
        await locker.query(
          'SELECT account_id FROM billing_accounts WHERE account_id=$1 FOR UPDATE',
          [fixture.accountId],
        );
        const drainBilling = vi.fn(async () => {
          // At dispatch time the marker and the queued delivery must already
          // be committed together — a worker can never see one without the
          // other. This drain stands in for the provider submission.
          const marker = await pool.query<{ irreversible_started_at: Date | null }>(
            'SELECT irreversible_started_at FROM deletion_jobs WHERE id=$1',
            [jobId],
          );
          const reports = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM billing_meter_reports
              WHERE account_id=$1 AND reported_at IS NULL`,
            [fixture.accountId],
          );
          dispatchMarker = marker.rows[0]?.irreversible_started_at ?? null;
          dispatchPendingReports = reports.rows[0]!.n;
          expect(dispatchMarker).not.toBeNull();
          expect(dispatchPendingReports).toBe(baselineReports + 1);
          await pool.query(
            'UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1',
            [fixture.accountId],
          );
        });
        const purge = runDeletionMaintenance({
          objectStore: s3,
          closeBilling: vi.fn(async () => true),
          drainBilling,
          deleteIdentity: vi.fn(async () => undefined),
          jobIds: [jobId],
        });
        await waitForBillingLock();
        const duringBlock = await pool.query<{ reports: number; periods: number }>(
          `SELECT
             (SELECT count(*)::int FROM billing_meter_reports
               WHERE account_id=$1 AND reported_at IS NULL) AS reports,
             (SELECT count(*)::int FROM billing_periods WHERE account_id=$1) AS periods`,
          [fixture.accountId],
        );
        expect(duringBlock.rows[0]!.reports).toBe(baselineReports);
        expect(duringBlock.rows[0]!.periods).toBe(baselinePeriods);
        expect(
          (
            await pool.query<{ irreversible_started_at: Date | null }>(
              'SELECT irreversible_started_at FROM deletion_jobs WHERE id=$1',
              [jobId],
            )
          ).rows[0]!.irreversible_started_at,
        ).toBeNull();
        await locker.query('COMMIT');
        await purge;
        expect(drainBilling).toHaveBeenCalledOnce();
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        locker.release();
      }
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
      // At dispatch time — the only moment the rows still existed — the
      // marker was committed and exactly one new delivery was pending.
      expect(dispatchMarker).not.toBeNull();
      expect(dispatchPendingReports).toBe(baselineReports + 1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rolls back the marker and queued deliveries together when billing fails', async () => {
    const userId = `clerk_atomic_fail_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    try {
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, `cus_${randomUUID().replaceAll('-', '')}`],
      );
      // A stored period whose rate snapshot cannot be decoded makes the
      // historical-period billingState call throw after the current period
      // already queued its meter report — inside the same transaction as the
      // marker. The delete request queues no billing work, so this row is
      // only ever touched inside the marker transaction.
      await pool.query(
        `INSERT INTO billing_periods (account_id,period_start,plan,rates)
         VALUES ($1,'2020-01-01T00:00:00+00:00','free','{"drive":"bogus"}'::jsonb)`,
        [fixture.accountId],
      );
      const queued = await consoleRequest(userId, 'account', 'DELETE', {
        confirmation: 'DELETE MY ACCOUNT',
      });
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      // Usage that lands after the delete request — which queues no billing
      // deliveries — so the marker transaction is the first to quote it: its
      // meter report and the marker must roll back together.
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,now(),'objects/deleted-marker')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401'],
      );
      // Exact pre-purge baseline: the delete request queues no billing work,
      // so the row sets below must be byte-identical after the rollback.
      const baselineRows = `
        SELECT
          (SELECT COALESCE(jsonb_agg(row_to_json(r) ORDER BY r.id), '[]'::jsonb)
             FROM billing_meter_reports r WHERE r.account_id=$1) AS reports,
          (SELECT COALESCE(jsonb_agg(row_to_json(p) ORDER BY p.period_start), '[]'::jsonb)
             FROM billing_periods p WHERE p.account_id=$1) AS periods`;
      const baseline = await pool.query<{ reports: unknown; periods: unknown }>(baselineRows, [
        fixture.accountId,
      ]);
      const drainBilling = vi.fn(async () => undefined);

      await runDeletionMaintenance({
        objectStore: s3,
        closeBilling: vi.fn(async () => true),
        drainBilling,
        deleteIdentity: vi.fn(async () => undefined),
        jobIds: [jobId],
      });

      // Neither half committed: no marker, and the reports/periods row sets
      // are byte-identical to the pre-purge baseline — the in-transaction
      // report insert and period upsert rolled back with the marker. The job
      // stays active for a later retry.
      const state = await pool.query<{
        completed_at: Date | null;
        irreversible_started_at: Date | null;
        last_error: string | null;
      }>('SELECT completed_at,irreversible_started_at,last_error FROM deletion_jobs WHERE id=$1', [
        jobId,
      ]);
      expect(state.rows[0]?.completed_at).toBeNull();
      expect(state.rows[0]?.irreversible_started_at).toBeNull();
      expect(state.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
      expect(drainBilling).not.toHaveBeenCalled();
      const after = await pool.query<{ reports: unknown; periods: unknown }>(baselineRows, [
        fixture.accountId,
      ]);
      expect(after.rows[0]!.reports).toEqual(baseline.rows[0]!.reports);
      expect(after.rows[0]!.periods).toEqual(baseline.rows[0]!.periods);
      expect(
        (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
      ).toBe(1);

      // Repair only the corrupt snapshot and the same job retries to
      // completion — the current period keeps its valid rates and queues
      // the deferred report.
      await pool.query(
        `UPDATE billing_periods SET rates=NULL
          WHERE account_id=$1 AND period_start='2020-01-01T00:00:00+00:00'`,
        [fixture.accountId],
      );
      await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
        jobId,
      ]);
      await runDeletionMaintenance({
        objectStore: s3,
        closeBilling: vi.fn(async () => true),
        drainBilling: vi.fn(async () => {
          await pool.query(
            'UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1',
            [fixture.accountId],
          );
        }),
        deleteIdentity: vi.fn(async () => undefined),
        jobIds: [jobId],
      });
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('queues no billing deliveries when the account delete is requested', async () => {
    const userId = `clerk_request_billing_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    try {
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, `cus_${randomUUID().replaceAll('-', '')}`],
      );
      // Usage accrued before the request: if the request transaction quoted
      // it, a pending meter report would sit dispatchable while the job is
      // still inside its cancellable grace period.
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,now(),'objects/request-billing')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401'],
      );
      const billingRows = `
        SELECT
          (SELECT count(*)::int FROM billing_meter_reports
            WHERE account_id=$1 AND reported_at IS NULL) AS reports,
          (SELECT count(*)::int FROM billing_periods WHERE account_id=$1) AS periods`;
      const before = await pool.query<{ reports: number; periods: number }>(billingRows, [
        fixture.accountId,
      ]);
      const queued = await consoleRequest(userId, 'account', 'DELETE', {
        confirmation: 'DELETE MY ACCOUNT',
      });
      expect(queued.status).toBe(202);
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      const after = await pool.query<{ reports: number; periods: number }>(billingRows, [
        fixture.accountId,
      ]);
      expect(after.rows[0]!.reports).toBe(before.rows[0]!.reports);
      expect(after.rows[0]!.periods).toBe(before.rows[0]!.periods);

      // The worker still reports the accrued usage — atomically with the
      // irreversible marker, never at request time.
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      let dispatchMarker: Date | null | undefined;
      let dispatchPendingReports: number | undefined;
      const drainBilling = vi.fn(async () => {
        const marker = await pool.query<{ irreversible_started_at: Date | null }>(
          'SELECT irreversible_started_at FROM deletion_jobs WHERE id=$1',
          [jobId],
        );
        const reports = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM billing_meter_reports
            WHERE account_id=$1 AND reported_at IS NULL`,
          [fixture.accountId],
        );
        dispatchMarker = marker.rows[0]?.irreversible_started_at ?? null;
        dispatchPendingReports = reports.rows[0]!.n;
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          fixture.accountId,
        ]);
      });
      await runDeletionMaintenance({
        objectStore: s3,
        closeBilling: vi.fn(async () => true),
        drainBilling,
        deleteIdentity: vi.fn(async () => undefined),
        jobIds: [jobId],
      });
      expect(drainBilling).toHaveBeenCalledOnce();
      expect(dispatchMarker).not.toBeNull();
      expect(dispatchPendingReports).toBe(before.rows[0]!.reports + 1);
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('queues no billing deliveries when a drive delete is requested', async () => {
    const userId = `clerk_drive_request_billing_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    try {
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, `cus_${randomUUID().replaceAll('-', '')}`],
      );
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,now(),'objects/drive-request-billing')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401'],
      );
      const billingRows = `
        SELECT
          (SELECT count(*)::int FROM billing_meter_reports
            WHERE account_id=$1 AND reported_at IS NULL) AS reports,
          (SELECT count(*)::int FROM billing_periods WHERE account_id=$1) AS periods`;
      const before = await pool.query<{ reports: number; periods: number }>(billingRows, [
        fixture.accountId,
      ]);
      const driveName = (
        await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
      ).rows[0]!.name;
      const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
        confirmation: driveName,
      });
      expect(queued.status).toBe(202);
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      const after = await pool.query<{ reports: number; periods: number }>(billingRows, [
        fixture.accountId,
      ]);
      expect(after.rows[0]!.reports).toBe(before.rows[0]!.reports);
      expect(after.rows[0]!.periods).toBe(before.rows[0]!.periods);

      // The purge's final transaction still queues the accrued usage with the
      // drive removal; the delivery stays pending for the billing worker.
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
      const drained = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM billing_meter_reports
          WHERE account_id=$1 AND reported_at IS NULL`,
        [fixture.accountId],
      );
      expect(drained.rows[0]!.n).toBe(before.rows[0]!.reports + 1);
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rolls back queued deliveries and the marker when the lease expires mid-transaction', async () => {
    const userId = `clerk_lease_marker_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    const fn = `expire_marker_lease_${randomUUID().replaceAll('-', '')}`;
    try {
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, `cus_${randomUUID().replaceAll('-', '')}`],
      );
      const queued = await consoleRequest(userId, 'account', 'DELETE', {
        confirmation: 'DELETE MY ACCOUNT',
      });
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,now(),'objects/lease-expired-marker')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401'],
      );
      const baselineRows = `
        SELECT
          (SELECT COALESCE(jsonb_agg(row_to_json(r) ORDER BY r.id), '[]'::jsonb)
             FROM billing_meter_reports r WHERE r.account_id=$1) AS reports,
          (SELECT COALESCE(jsonb_agg(row_to_json(p) ORDER BY p.period_start), '[]'::jsonb)
             FROM billing_periods p WHERE p.account_id=$1) AS periods`;
      const baseline = await pool.query<{ reports: unknown; periods: unknown }>(baselineRows, [
        fixture.accountId,
      ]);
      // Test-only deterministic seam: expire this job's lease inside the
      // marker transaction — after the queued report insert, before the
      // conditional checkpoint write. The trigger is scoped to this account's
      // report rows so inserts from other suites cannot expire the lease
      // early. The marker UPDATE must then match zero rows and roll the
      // whole transaction back.
      await pool.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $fn$
        BEGIN
          IF NEW.account_id = '${fixture.accountId}'::uuid THEN
            UPDATE deletion_jobs SET lease_until = clock_timestamp() - interval '1 second'
             WHERE id = '${jobId}'::uuid AND completed_at IS NULL;
          END IF;
          RETURN NEW;
        END $fn$ LANGUAGE plpgsql`);
      await pool.query(
        `CREATE TRIGGER ${fn}_trg AFTER INSERT ON billing_meter_reports
         FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      );
      const drainBilling = vi.fn(async () => undefined);
      try {
        await runDeletionMaintenance({
          objectStore: s3,
          closeBilling: vi.fn(async () => true),
          drainBilling,
          deleteIdentity: vi.fn(async () => undefined),
          jobIds: [jobId],
        });
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS ${fn}_trg ON billing_meter_reports`);
        await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      }

      // Both halves rolled back: no marker, and the reports/periods row sets
      // are byte-identical to the pre-purge baseline. If the deliveries were
      // queued in an earlier committed transaction the new report would
      // still be here. The job stays active for a later retry and no
      // provider drain ever ran.
      const state = await pool.query<{
        completed_at: Date | null;
        irreversible_started_at: Date | null;
        last_error: string | null;
      }>('SELECT completed_at,irreversible_started_at,last_error FROM deletion_jobs WHERE id=$1', [
        jobId,
      ]);
      expect(state.rows[0]?.completed_at).toBeNull();
      expect(state.rows[0]?.irreversible_started_at).toBeNull();
      expect(state.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
      expect(drainBilling).not.toHaveBeenCalled();
      const after = await pool.query<{ reports: unknown; periods: unknown }>(baselineRows, [
        fixture.accountId,
      ]);
      expect(after.rows[0]!.reports).toEqual(baseline.rows[0]!.reports);
      expect(after.rows[0]!.periods).toEqual(baseline.rows[0]!.periods);
      expect(
        (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
      ).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('serializes drive purge and agent revoke without deadlock', async () => {
    const userId = `e2e_lockorder_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const oauthClient = await pool.query<{ id: string }>(
      `INSERT INTO oauth_clients (client_name,redirect_uris,ip_hash)
       VALUES ($1,$2,$3) RETURNING id`,
      [`lockorder-${randomUUID()}`, ['https://claude.ai/callback'], `ip-${randomUUID()}`],
    );
    try {
      const codeHash = createHash('sha256').update(randomUUID()).digest('hex');
      await pool.query(
        `INSERT INTO oauth_codes
           (code_hash,client_id,account_id,agent_id,drive_id,redirect_uri,code_challenge,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '10 minutes')`,
        [
          codeHash,
          oauthClient.rows[0]!.id,
          fixture.accountId,
          fixture.agentId,
          fixture.driveId,
          'https://claude.ai/callback',
          'challenge',
        ],
      );
      const driveName = (
        await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
      ).rows[0]!.name;
      const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
        confirmation: driveName,
      });
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      // The drive-delete request consumes every code it owns in the same
      // transaction that marks the drive deleting (handler.ts drive DELETE),
      // and no new code can be authorized or exchanged for a deleting drive.
      // Assert the fixture row shows that consumption: it is why the agent
      // revoke's `consumed_at IS NULL` update below matches nothing and never
      // holds a code-row lock — the codes/keys inversion this fixture could
      // never produce is unreachable by construction.
      expect(
        (
          await pool.query<{ consumed_at: Date | null }>(
            'SELECT consumed_at FROM oauth_codes WHERE code_hash=$1',
            [codeHash],
          )
        ).rows[0]!.consumed_at,
      ).not.toBeNull();
      await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
        jobId,
      ]);

      // Hold the contested authorization-code row so the purge's codes DELETE
      // queues on it inside its final transaction. oauth_codes is keyed by
      // code_hash. The drive-delete request already consumed this drive's
      // codes, so the agent revoke's `consumed_at IS NULL` update matches
      // nothing and its transaction completes; what actually serializes is
      // the revoke's audit INSERT, whose account_id FK takes FOR KEY SHARE on
      // the account row the purge holds FOR UPDATE until it commits.
      const locker = await pool.connect();
      const waitForRevokeAuditBlockedByPurge = async () => {
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const { rows } = await pool.query<{ waiter: string; blocker: string }>(
            `SELECT a.query AS waiter, b.query AS blocker
               FROM pg_stat_activity a
               JOIN pg_stat_activity b ON b.pid = ANY (pg_blocking_pids(a.pid))
              WHERE a.wait_event_type = 'Lock' AND a.state = 'active'
                AND a.query ILIKE '%INSERT INTO audit_events%'
                AND b.query ILIKE '%DELETE FROM oauth_codes%'`,
          );
          if (rows.length) return rows[0]!;
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
        throw new Error('timed out waiting for the revoke audit to block on the purge');
      };
      try {
        await locker.query('BEGIN');
        await locker.query('SELECT code_hash FROM oauth_codes WHERE code_hash=$1 FOR UPDATE', [
          codeHash,
        ]);
        const purge = runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
        // The purge's final transaction reaches its codes DELETE only after
        // the claim, billing, and file_events steps; observing it waiting on
        // the held code row proves it is inside the final transaction.
        await waitForLockWaiters('%DELETE FROM oauth_codes%', 1);
        const revoke = consoleRequest(userId, `agents/${fixture.agentId}/revoke`, 'POST');
        // Deterministic serialization, observed not assumed: the revoke's
        // audit insert must be Lock-waiting on the purge backend, whose own
        // blocked statement is the codes DELETE. Both query texts are
        // asserted so a different blocker fails loudly.
        const blocked = await waitForRevokeAuditBlockedByPurge();
        expect(blocked.waiter).toContain('INSERT INTO audit_events');
        expect(blocked.blocker).toContain('DELETE FROM oauth_codes');
        await locker.query('COMMIT');
        await purge;
        const revoked = await revoke;
        expect(revoked.status).toBe(200);
        expect((await json(revoked)).revokedKeys).toBe(1);
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        locker.release();
      }

      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
      expect(
        (await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount,
      ).toBe(0);
      expect(
        (await pool.query('SELECT 1 FROM oauth_codes WHERE drive_id=$1', [fixture.driveId]))
          .rowCount,
      ).toBe(0);
    } finally {
      await pool.query('DELETE FROM oauth_clients WHERE id=$1', [oauthClient.rows[0]!.id]);
    }
  });

  it('serializes drive purge and agent revoke across the key/request lock boundary', async () => {
    const userId = `e2e_lockorder_keys_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    // An approved offer links a request row to the purged drive: deleting the
    // drive cascades the offer away and SET NULLs approved_offer_id on the
    // request — the request-row lock the purge must take only after its key
    // locks, matching agent revoke's keys -> requests order.
    const auth = await pool.query<{ id: string }>(
      `INSERT INTO device_authorizations
         (device_code_hash,user_code,client_name,public_key,ip_hash,status,
          account_id,agent_id,drive_ids,scopes,expires_at,decided_at)
       VALUES ($1,$2,'lockorder','unused',$3,'approved',$4,$5,$6::uuid[],
               ARRAY['read']::text[],now()+interval '10 minutes',now())
       RETURNING id`,
      [
        createHash('sha256').update(randomUUID()).digest('hex'),
        `LC-${randomUUID().replaceAll('-', '').slice(0, 8)}`,
        `ip-${randomUUID()}`,
        fixture.accountId,
        fixture.agentId,
        [fixture.driveId],
      ],
    );
    const offer = await pool.query<{ id: string }>(
      `INSERT INTO device_offers
         (device_authorization_id,account_id,api_key_id,offered_by_agent_id,
          drive_id,scopes,sealed_key,revision)
       VALUES ($1,$2,$3,$4,$5,ARRAY['read']::text[],'{}'::jsonb,1)
       RETURNING id`,
      [auth.rows[0]!.id, fixture.accountId, fixture.keyId, fixture.agentId, fixture.driveId],
    );
    await pool.query('UPDATE device_authorizations SET approved_offer_id=$2 WHERE id=$1', [
      auth.rows[0]!.id,
      offer.rows[0]!.id,
    ]);
    const driveName = (
      await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
    ).rows[0]!.name;
    const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: driveName,
    });
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now(),lease_until=NULL WHERE id=$1', [
      jobId,
    ]);

    // Hold the request row the drive-delete cascade must SET NULL. The purge's
    // final transaction updates every account key before deleting the drive,
    // so it can only reach the cascade — and block on this row — after taking
    // its key locks.
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM device_authorizations WHERE id=$1 FOR UPDATE', [
        auth.rows[0]!.id,
      ]);
      const purge = runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
      const purgeWaits = await captureLockWaiters('%DELETE FROM drives%');
      const purgePid = purgeWaits[0]!.pid;
      expect(purgeWaits[0]!.query).toContain('DELETE FROM drives');
      const revoke = consoleRequest(userId, `agents/${fixture.agentId}/revoke`, 'POST');
      // The barrier must name the exact statements, not a loose substring:
      // the waiter is the revoke's `UPDATE api_keys SET revoked_at ... WHERE
      // agent_id ...` (handler.ts agents/:id/revoke), and pg_blocking_pids
      // must resolve its blocker to the purge backend — the transaction that
      // took its api_keys locks via `UPDATE api_keys SET drive_ids ...`
      // earlier in the same transaction and is now executing the drive
      // delete. If the purge took request-row locks before key locks, the
      // revoke would pass its key update untouched and stall on the request
      // row the locker holds instead — a blocker this check would reject.
      const revokeWaits = await captureLockWaiters('%UPDATE api_keys%SET revoked_at%agent_id%');
      const blockedByPurge = revokeWaits.find((row) => row.blocker_pid === purgePid);
      if (!blockedByPurge)
        throw new Error('agent revoke key update is not blocked by the purge transaction');
      expect(blockedByPurge.query).toContain('UPDATE api_keys');
      expect(blockedByPurge.query).toContain('revoked_at');
      expect(blockedByPurge.query).toContain('agent_id');
      expect(blockedByPurge.blocker_query).toContain('DELETE FROM drives');
      await locker.query('COMMIT');
      await purge;
      const revoked = await revoke;
      expect(revoked.status).toBe(200);
      expect((await json(revoked)).revokedKeys).toBe(1);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }

    // Both committed in canonical order: the purge removed the drive and
    // cascaded the offer (SET NULL on the request), then the revoke denied
    // the still-approved request row.
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount).toBe(
      0,
    );
    expect(
      (await pool.query('SELECT 1 FROM device_offers WHERE id=$1', [offer.rows[0]!.id])).rowCount,
    ).toBe(0);
    const request = await pool.query<{ status: string; approved_offer_id: string | null }>(
      'SELECT status, approved_offer_id FROM device_authorizations WHERE id=$1',
      [auth.rows[0]!.id],
    );
    expect(request.rows[0]?.status).toBe('denied');
    expect(request.rows[0]?.approved_offer_id).toBeNull();
  });

  it('preserves objects a transferred drive still references under the old account prefix', async () => {
    const userId = `e2e_${randomUUID()}`;
    const survivorUserId = `e2e_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const survivor = await createConsoleFixture(survivorUserId);
    // Simulate the partner-claim merge's durable effect: the drive row and
    // its agents move to the surviving account (mergeInto reassigns
    // agents.account_id without changing agent ids, so versions.agent_id
    // stays valid) while versions and pending uploads keep object keys under
    // the deleted account's prefix.
    await pool.query('UPDATE drives SET account_id=$2 WHERE id=$1', [
      fixture.driveId,
      survivor.accountId,
    ]);
    // mergeInto renames on (account_id, name) collision via freeName; the
    // id suffix keeps the simulated move collision-free like the real one.
    await pool.query(
      `UPDATE agents SET account_id=$2, name=name||'-'||substr(id::text,1,8)
        WHERE account_id=$1`,
      [fixture.accountId, survivor.accountId],
    );
    const versionId = randomUUID();
    const preservedObjectKey = `objects/${fixture.accountId}/${fixture.driveId}/${versionId}`;
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      fixture.driveId,
      `/transferred-${randomUUID()}.bin`,
    ]);
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,5,'wrapped',$5)`,
      [versionId, file.rows[0]!.id, fixture.driveId, preservedObjectKey, fixture.agentId],
    );
    const preservedStagingKey = `staging/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    await pool.query(
      `INSERT INTO upload_intents
         (api_key_id,account_id,agent_id,drive_id,path,staging_key,ciphertext_size,wrapped_key,
          conditional_mode,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,7,'wrapped','unconditional',now()+interval '1 hour')`,
      [
        survivor.keyId,
        survivor.accountId,
        survivor.agentId,
        fixture.driveId,
        `/pending-${randomUUID()}.bin`,
        preservedStagingKey,
      ],
    );
    const orphanObjectKey = `objects/${fixture.accountId}/${fixture.driveId}/${randomUUID()}`;
    const orphanAccountKey = `objects/${fixture.accountId}/${randomUUID()}`;
    const orphanStagingKey = `staging/${fixture.accountId}/${randomUUID()}`;
    for (const key of [
      preservedObjectKey,
      preservedStagingKey,
      orphanObjectKey,
      orphanAccountKey,
      orphanStagingKey,
    ])
      await putVersionedObject(key, 'payload');

    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => {
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          fixture.accountId,
        ]);
      }),
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    // The account and its job completed; every unreferenced object under its
    // prefixes is gone while the two keys the surviving drive still references
    // are preserved byte-for-byte.
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    for (const key of [preservedObjectKey, preservedStagingKey])
      expect(
        (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ContentLength,
      ).toBe('payload'.length);
    for (const [prefix, kept] of [
      [`objects/${fixture.accountId}/`, preservedObjectKey],
      [`staging/${fixture.accountId}/`, preservedStagingKey],
    ] as const) {
      const listed = await s3.send(
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix }),
      );
      expect(
        [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])].map((entry) => entry.Key),
      ).toEqual([kept]);
    }

    // The completed-job sweep applies the same reference check: a late orphan
    // is reclaimed while the transferred drive's objects still survive.
    await putVersionedObject(`objects/${fixture.accountId}/late-orphan`, 'late');
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const swept = await pool.query<{ last_error: string | null }>(
      'SELECT last_error FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(swept.rows[0]!.last_error).toBeNull();
    for (const key of [preservedObjectKey, preservedStagingKey])
      expect(
        (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ContentLength,
      ).toBe('payload'.length);
    const afterSweep = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: `objects/${fixture.accountId}/` }),
    );
    expect(
      [...(afterSweep.Versions ?? []), ...(afterSweep.DeleteMarkers ?? [])].map(
        (entry) => entry.Key,
      ),
    ).toEqual([preservedObjectKey]);
  });

  it('reclaims pending-only transferred-drive staging under the former owner prefix', async () => {
    const survivorUserId = `e2e_${randomUUID()}`;
    const bystanderUserId = `e2e_${randomUUID()}`;
    const survivor = await createConsoleFixture(survivorUserId);
    const bystander = await createConsoleFixture(bystanderUserId);
    // mergeInto's durable effect with no committed versions: the drive and
    // its uncommitted upload intents moved to the surviving account while
    // staged bytes keep keys under staging/<former-owner>/<drive>/. With no
    // version rows there is nothing to re-derive that prefix from, so
    // foreignPrefixes must also read live upload intents — otherwise the
    // survivor's purge never visits it and the staged bytes leak.
    const formerOwner = randomUUID();
    const transferredDrive = await pool.query(
      'INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id',
      [survivor.accountId, `drive-${randomUUID()}`],
    );
    const driveId = transferredDrive.rows[0]!.id as string;
    const pendingKey = `staging/${formerOwner}/${driveId}/pending`;
    const liveKey = `staging/${formerOwner}/${driveId}/live`;
    const orphanKey = `staging/${formerOwner}/${driveId}/orphan`;
    // The survivor's own pending upload: its intent cascades with the account
    // purge, so the staged bytes must be reclaimed with it.
    await pool.query(
      `INSERT INTO upload_intents
         (api_key_id,account_id,agent_id,drive_id,path,staging_key,ciphertext_size,wrapped_key,
          conditional_mode,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,7,'wrapped','unconditional',now()+interval '1 hour')`,
      [
        survivor.keyId,
        survivor.accountId,
        survivor.agentId,
        driveId,
        `/pending-${randomUUID()}.bin`,
        pendingKey,
      ],
    );
    // A live intent owned by another account still references a key under the
    // same former-owner prefix; that object must survive byte-for-byte. Its
    // drive_id stays on the bystander's own drive: upload_intents.drive_id
    // cascades, so pointing it at the purged drive would delete the intent
    // row along with the account instead of preserving the reference.
    await pool.query(
      `INSERT INTO upload_intents
         (api_key_id,account_id,agent_id,drive_id,path,staging_key,ciphertext_size,wrapped_key,
          conditional_mode,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,7,'wrapped','unconditional',now()+interval '1 hour')`,
      [
        bystander.keyId,
        bystander.accountId,
        bystander.agentId,
        bystander.driveId,
        `/live-${randomUUID()}.bin`,
        liveKey,
      ],
    );
    for (const key of [pendingKey, liveKey, orphanKey]) await putVersionedObject(key, 'payload');

    const queued = await consoleRequest(survivorUserId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => {
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          survivor.accountId,
        ]);
      }),
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    });

    // The survivor's account and job completed; its own pending bytes and the
    // unreferenced orphan under the former owner's prefix are gone, while the
    // bystander's intent row and its staged object are untouched.
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [survivor.accountId])).rowCount,
    ).toBe(0);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect(
      (await pool.query('SELECT 1 FROM upload_intents WHERE staging_key=$1', [liveKey])).rowCount,
    ).toBe(1);
    expect(
      (await pool.query('SELECT 1 FROM upload_intents WHERE staging_key=$1', [pendingKey]))
        .rowCount,
    ).toBe(0);
    const listed = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `staging/${formerOwner}/${driveId}/`,
      }),
    );
    expect(
      [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])].map((entry) => entry.Key),
    ).toEqual([liveKey]);
  });

  it('queues usage reports for every billing month the deletion grace period spans', async () => {
    const userId = `clerk_boundary_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    try {
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, `cus_${randomUUID().replaceAll('-', '')}`],
      );
      // Usage accrued in the month before the request month. Moving
      // deleting_at back across the boundary makes the grace window span two
      // billing months; the worker must bill the earlier month even though it
      // has no billing_periods row of its own.
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,date_trunc('month',now()) - interval '1 day','objects/boundary')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401'],
      );
      const queued = await consoleRequest(userId, 'account', 'DELETE', {
        confirmation: 'DELETE MY ACCOUNT',
      });
      expect(queued.status).toBe(202);
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      await pool.query(
        `UPDATE accounts SET deleting_at = date_trunc('month',now()) - interval '1 day'
          WHERE id=$1`,
        [fixture.accountId],
      );
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      const priorStart = await pool.query<{ period_start: Date }>(
        `SELECT date_trunc('month',now()) - interval '1 month' AS period_start`,
      );
      const priorStartMs = priorStart.rows[0]!.period_start.getTime();
      // billing_meter_reports cascades away with the account row, so the
      // queued periods are observable only while the purge is in flight —
      // inside the post-marker dispatch, before the final account delete.
      let reportPeriods: number[] = [];
      await runDeletionMaintenance({
        objectStore: s3,
        closeBilling: vi.fn(async () => true),
        drainBilling: vi.fn(async () => {
          const reports = await pool.query<{ period_start: Date }>(
            'SELECT period_start FROM billing_meter_reports WHERE account_id=$1',
            [fixture.accountId],
          );
          reportPeriods = reports.rows.map((row) => row.period_start.getTime());
          await pool.query(
            'UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1',
            [fixture.accountId],
          );
        }),
        deleteIdentity: vi.fn(async () => undefined),
        jobIds: [jobId],
      });
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
      expect(reportPeriods).toContain(priorStartMs);
      // Receipts survive the account cascade — the durable record that every
      // month the grace window spans was billed.
      const receipts = await pool.query<{ period_start: Date }>(
        'SELECT period_start FROM deletion_billing_receipts WHERE account_id=$1',
        [fixture.accountId],
      );
      expect(receipts.rows.map((row) => row.period_start.getTime())).toContain(priorStartMs);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
