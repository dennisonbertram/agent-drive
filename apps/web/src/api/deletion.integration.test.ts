import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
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

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive';
const pool = new Pool({ connectionString: databaseUrl });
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

// In-memory S3 for prefixes too large to seed through PutObject: versions-mode
// pagination plus exact {Key, VersionId} deletes. Marker semantics follow Ceph
// RGW (encode_list_index_key, cls_rgw.cc): KeyMarker alone resumes after that
// key; KeyMarker + VersionIdMarker resumes after that exact version, but if
// the marker version no longer exists the listing advances past the whole
// key. Commands outside the virtual prefix go to `delegate` (the real store by
// default), and onDelete lets a test interleave a lease change between the
// delete dispatch and the caller's next step. The page's last entry is the
// returned NextKeyMarker/NextVersionIdMarker pair, which the worker treats
// as opaque.
function virtualVersionedStore(
  prefix: string,
  seed: Array<{ key: string; versionId?: string }>,
  onDelete?: (objects: Array<{ Key: string; VersionId?: string }>) => Promise<void>,
  delegate: (command: unknown) => Promise<unknown> = (command) => s3.send(command as never),
) {
  const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const entries = seed
    .map((entry) => ({ Key: entry.key, VersionId: entry.versionId ?? 'v1' }))
    .sort((a, b) =>
      a.Key === b.Key ? byCodeUnit(a.VersionId, b.VersionId) : byCodeUnit(a.Key, b.Key),
    );
  const deleted: Array<{ Key: string; VersionId?: string }> = [];
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof ListObjectVersionsCommand && command.input.Prefix === prefix) {
      const { MaxKeys = 1000, KeyMarker, VersionIdMarker } = command.input;
      let start = 0;
      if (KeyMarker !== undefined) {
        const markerExists =
          VersionIdMarker !== undefined &&
          entries.some((entry) => entry.Key === KeyMarker && entry.VersionId === VersionIdMarker);
        const index = entries.findIndex(
          (entry) =>
            entry.Key > KeyMarker ||
            (markerExists && entry.Key === KeyMarker && entry.VersionId > VersionIdMarker!),
        );
        start = index === -1 ? entries.length : index;
      }
      const page = entries.slice(start, start + MaxKeys);
      const truncated = start + page.length < entries.length;
      const last = page.at(-1);
      return {
        Versions: page.map((entry) => ({ Key: entry.Key, VersionId: entry.VersionId })),
        DeleteMarkers: [],
        IsTruncated: truncated,
        NextKeyMarker: truncated ? last!.Key : undefined,
        NextVersionIdMarker: truncated ? last!.VersionId : undefined,
      };
    }
    if (command instanceof DeleteObjectsCommand) {
      const requested = command.input.Delete?.Objects ?? [];
      // Narrow ObjectIdentifier (Key optional) to keyed entries, keeping each
      // VersionId exactly as sent so deletes stay exact-version.
      const objects = requested.flatMap((object) =>
        object.Key === undefined
          ? []
          : [
              {
                Key: object.Key,
                ...(object.VersionId === undefined ? {} : { VersionId: object.VersionId }),
              },
            ],
      );
      if (
        objects.length &&
        objects.length === requested.length &&
        objects.every((object) => object.Key.startsWith(prefix))
      ) {
        for (const object of objects) {
          const index = entries.findIndex(
            (entry) => entry.Key === object.Key && entry.VersionId === object.VersionId,
          );
          if (index !== -1) entries.splice(index, 1);
        }
        deleted.push(...objects);
        await onDelete?.(objects);
        return { Errors: [] };
      }
    }
    return delegate(command);
  });
  return {
    send,
    deleted,
    remaining: () => entries.length,
    has: (key: string, versionId = 'v1') =>
      entries.some((entry) => entry.Key === key && entry.VersionId === versionId),
  };
}

// Live versions on another account's drive referencing `count` keys
// `${keyPrefix}00000`... — foreign references that make a purge preserve them.
async function preserveKeys(
  owner: { driveId: string; agentId: string },
  keyPrefix: string,
  count: number,
) {
  const file = await pool.query<{ id: string }>(
    'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
    [owner.driveId, `/ref-${randomUUID()}`],
  );
  await pool.query(
    `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
     SELECT gen_random_uuid(), $1, $2, $3::text || lpad(g::text, 5, '0'), 5, 'wrapped', $4
       FROM generate_series(0, $5::int - 1) AS g`,
    [file.rows[0]!.id, owner.driveId, keyPrefix, owner.agentId, count],
  );
  return Array.from(
    { length: count },
    (_, index) => `${keyPrefix}${String(index).padStart(5, '0')}`,
  );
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

    // Completed jobs stop being re-swept once a clean sweep has landed at or
    // after irreversible_started_at + 24 hours. Here the cutoff is one hour
    // past and the final post-cutoff sweep already ran two minutes ago, so
    // the job is no longer selected.
    await pool.query(
      `UPDATE deletion_jobs
          SET irreversible_started_at=now()-interval '25 hours',
              completed_at=now()-interval '25 hours',
              last_swept_at=now()-interval '2 minutes',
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

    // Age the irreversible start and completion past the 24-hour confirmation
    // tail with a dirty sweep marker and a leftover object. The account row is
    // gone and can never re-enter the active purge, so this sweep is the only
    // path that reclaims the object — it must still be selected.
    await putVersionedObject(`objects/${fixture.accountId}/aged-late`, 'aged leftover');
    await pool.query(
      `UPDATE deletion_jobs
          SET irreversible_started_at = now() - interval '25 hours',
              completed_at = now() - interval '25 hours',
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

    // The clean sweep is the durable terminal checkpoint: a sweep stamped at
    // or after irreversible_started_at + 24h means the job is done. Rewind
    // last_swept_at to a post-cutoff, throttle-satisfying instant — still
    // eligible by timestamp alone — and prove the eligibility clause, not the
    // one-minute throttle, is what keeps the job unselected.
    const cutoff = new Date(Date.now() - 2 * 60_000);
    await pool.query('UPDATE deletion_jobs SET last_swept_at=$2 WHERE id=$1', [jobId, cutoff]);
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    const afterClean = await pool.query<{ last_swept_at: Date | null }>(
      'SELECT last_swept_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(afterClean.rows[0]?.last_swept_at?.getTime()).toBe(cutoff.getTime());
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

    // The clean checkpoint is terminal: a sweep stamped at or after
    // irreversible_started_at + 24h (here completed_at - 25h + 24h = an hour
    // ago) is not selected again even with the sweep throttle satisfied.
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes' WHERE id=$1`,
      [jobId],
    );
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

  it('keeps a preserved-prefix purge retryable until every eligible entry is deleted', async () => {
    const userId = `e2e_${randomUUID()}`;
    const survivorUserId = `e2e_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const survivor = await createConsoleFixture(survivorUserId);
    // Same merge simulation as the transferred-drive preservation test: the
    // drive and its agents move to the survivor while the version's object
    // key stays under the deleted account's prefix, so the purge must skip it.
    await pool.query('UPDATE drives SET account_id=$2 WHERE id=$1', [
      fixture.driveId,
      survivor.accountId,
    ]);
    await pool.query(
      `UPDATE agents SET account_id=$2, name=name||'-'||substr(id::text,1,8)
        WHERE account_id=$1`,
      [fixture.accountId, survivor.accountId],
    );
    const preservedKey = `objects/${fixture.accountId}/0-preserved`;
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      fixture.driveId,
      `/pres-${randomUUID()}`,
    ]);
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,5,'wrapped',$5)`,
      [randomUUID(), file.rows[0]!.id, fixture.driveId, preservedKey, fixture.agentId],
    );
    // 149 unreferenced orphans sort after the preserved key. Page one holds
    // the preserved entry plus 99 orphans; page two holds the remaining 50.
    // The per-invocation budget (100 deletions) therefore ends mid-page with
    // 49 eligible entries still unprocessed — the prefix is not clean.
    const orphanKeys = Array.from(
      { length: 149 },
      (_, index) => `objects/${fixture.accountId}/1-orphan-${String(index).padStart(3, '0')}`,
    );
    for (const key of [preservedKey, ...orphanKeys]) await putVersionedObject(key, 'payload');

    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const adapters = {
      objectStore: s3,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => {
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          fixture.accountId,
        ]);
      }),
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    };
    await runDeletionMaintenance(adapters);

    // The first pass must not report clean: the job stays active and retryable
    // with its listing position checkpointed for the next invocation.
    const midJob = await pool.query<{ completed_at: Date | null }>(
      'SELECT completed_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(midJob.rows[0]?.completed_at).toBeNull();
    const progress = await pool.query<{ prefix: string; mode: string }>(
      'SELECT prefix,mode FROM deletion_s3_progress WHERE job_id=$1',
      [jobId],
    );
    expect(progress.rows).toEqual([{ prefix: `objects/${fixture.accountId}/`, mode: 'versions' }]);
    const midListing = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    const midKeys = [...(midListing.Versions ?? []), ...(midListing.DeleteMarkers ?? [])].map(
      (entry) => entry.Key,
    );
    expect(midKeys).toHaveLength(50);
    expect(midKeys).toContain(preservedKey);
    expect(midKeys).toContain(orphanKeys[148]);
    expect(midKeys).not.toContain(orphanKeys[0]);

    // The resumed pass finishes the prefix: every orphan is reclaimed, the
    // referenced object survives, and the progress group clears with completion.
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance(adapters);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    const finalListing = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect(
      [...(finalListing.Versions ?? []), ...(finalListing.DeleteMarkers ?? [])].map(
        (entry) => entry.Key,
      ),
    ).toEqual([preservedKey]);
    expect(
      (await pool.query('SELECT 1 FROM deletion_s3_progress WHERE job_id=$1', [jobId])).rowCount,
    ).toBe(0);
  });

  it('resumes a preserved-prefix purge past more preserved entries than one scan budget', async () => {
    const userId = `e2e_${randomUUID()}`;
    const survivor = await createConsoleFixture(`e2e_${randomUUID()}`);
    const fixture = await createConsoleFixture(userId);
    await pool.query('UPDATE drives SET account_id=$2 WHERE id=$1', [
      fixture.driveId,
      survivor.accountId,
    ]);
    await pool.query(
      `UPDATE agents SET account_id=$2, name=name||'-'||substr(id::text,1,8)
        WHERE account_id=$1`,
      [fixture.accountId, survivor.accountId],
    );
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      fixture.driveId,
      `/bulk-${randomUUID()}`,
    ]);
    // 10,050 live references under the prefix — more preserved leading entries
    // than one pass's 100-page scan budget — followed by a single orphan.
    const preservedCount = 10050;
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       SELECT gen_random_uuid(), $1, $2,
              'objects/' || $3 || '/pres-' || lpad(g::text, 5, '0'), 5, 'wrapped', $4
         FROM generate_series(0, $5 - 1) AS g`,
      [file.rows[0]!.id, fixture.driveId, fixture.accountId, fixture.agentId, preservedCount],
    );
    const prefix = `objects/${fixture.accountId}/`;
    const orphanKey = `${prefix}zzz-orphan`;
    const store = virtualVersionedStore(prefix, [
      ...Array.from({ length: preservedCount }, (_, index) => ({
        key: `${prefix}pres-${String(index).padStart(5, '0')}`,
      })),
      { key: orphanKey },
    ]);

    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const adapters = {
      objectStore: { send: store.send } as unknown as S3Client,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => {
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          fixture.accountId,
        ]);
      }),
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    };
    // Pass one walks exactly the 100-page budget of preserved entries and
    // stops with the orphan still unreached; the durable cursor must carry
    // the listing position instead of restarting at the head.
    await runDeletionMaintenance(adapters);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).toBeNull();
    // Every page's service marker is a preserved entry that survives, so the
    // checkpoint is the last page's opaque service pair, unchanged.
    const cursor = await pool.query<{
      mode: string;
      key_marker: string | null;
      version_id_marker: string | null;
    }>(
      `SELECT mode,key_marker,version_id_marker FROM deletion_s3_progress
        WHERE job_id=$1 AND prefix=$2`,
      [jobId, prefix],
    );
    expect(cursor.rows).toEqual([
      { mode: 'versions', key_marker: `${prefix}pres-09999`, version_id_marker: 'v1' },
    ]);
    expect(store.deleted).toHaveLength(0);

    // Pass two resumes after the checkpoint: the preserved tail is skipped by
    // reference, the orphan is reclaimed, and the job completes.
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance(adapters);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect(store.deleted.map((entry) => entry.Key)).toEqual([orphanKey]);
    expect(store.remaining()).toBe(preservedCount);
    expect(
      (await pool.query('SELECT 1 FROM deletion_s3_progress WHERE job_id=$1', [jobId])).rowCount,
    ).toBe(0);
  });

  it('does not advance the S3 cursor when the worker lease is lost mid-pass', async () => {
    const userId = `e2e_${randomUUID()}`;
    const survivorUserId = `e2e_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const survivor = await createConsoleFixture(survivorUserId);
    await pool.query('UPDATE drives SET account_id=$2 WHERE id=$1', [
      fixture.driveId,
      survivor.accountId,
    ]);
    await pool.query(
      `UPDATE agents SET account_id=$2, name=name||'-'||substr(id::text,1,8)
        WHERE account_id=$1`,
      [fixture.accountId, survivor.accountId],
    );
    const prefix = `objects/${fixture.accountId}/`;
    // Page one is 100 preserved entries (no deletes, cursor advances to its
    // end). Page two is 99 eligible entries ending on a preserved key, so its
    // service marker survives the batch and the guarded write would advance
    // the cursor to it. The orphan tail keeps page two truncated.
    const keys = (name: string, count: number) =>
      Array.from(
        { length: count },
        (_, index) => `${prefix}${name}${String(index).padStart(3, '0')}`,
      );
    const pageEndKey = `${prefix}1-pres-end`;
    const preservedKeys = [...keys('0-pres-', 100), pageEndKey];
    const orphanKeys = [...keys('1-orph-', 99), ...keys('2-orph-', 50)];
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      fixture.driveId,
      `/pres-${randomUUID()}`,
    ]);
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       SELECT gen_random_uuid(), $1, $2, key, 5, 'wrapped', $3
         FROM unnest($4::text[]) AS key`,
      [file.rows[0]!.id, fixture.driveId, fixture.agentId, preservedKeys],
    );
    let jobId = '';
    let deleteCalls = 0;
    let successorLease = '';
    const store = virtualVersionedStore(
      prefix,
      [...preservedKeys, ...orphanKeys].map((key) => ({ key })),
      async () => {
        deleteCalls += 1;
        // A successor claims the job between page two's delete dispatch and
        // the cursor write, holding its own different, still-live lease. The
        // stale worker must not persist page two's position, and must not
        // release or overwrite the successor's claim.
        if (deleteCalls === 1) {
          const taken = await pool.query<{ lease_until: string }>(
            `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '2 hours'
              WHERE id=$1 RETURNING lease_until::text AS lease_until`,
            [jobId],
          );
          successorLease = taken.rows[0]!.lease_until;
        }
      },
    );

    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const adapters = {
      objectStore: { send: store.send } as unknown as S3Client,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => {
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          fixture.accountId,
        ]);
      }),
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    };
    await runDeletionMaintenance(adapters);

    // The stale pass stopped at the guarded write: the cursor still points at
    // page one's end — page two's input — not page two's surviving service
    // marker, and the job remains retryable.
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).toBeNull();
    const cursor = await pool.query<{
      key_marker: string | null;
      version_id_marker: string | null;
    }>(
      'SELECT key_marker,version_id_marker FROM deletion_s3_progress WHERE job_id=$1 AND prefix=$2',
      [jobId, prefix],
    );
    expect(cursor.rows).toEqual([{ key_marker: `${prefix}0-pres-099`, version_id_marker: 'v1' }]);
    // Only page two's batch was dispatched: the stale pass did not continue.
    expect(deleteCalls).toBe(1);
    expect(store.has(pageEndKey)).toBe(true);
    // The successor's claim is untouched: same exact future lease, no error
    // or retry backoff written by the stale worker's failure path.
    const successorView = await pool.query<{
      lease_until: string;
      last_error: string | null;
      live: boolean;
    }>(
      `SELECT lease_until::text AS lease_until, last_error,
              lease_until > clock_timestamp() AS live
         FROM deletion_jobs WHERE id=$1`,
      [jobId],
    );
    expect(successorView.rows[0]).toEqual({
      lease_until: successorLease,
      last_error: null,
      live: true,
    });
    // While that lease is live no other worker may claim the job.
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const blocked = vi.fn(async (command: unknown) => s3.send(command as never));
    await runDeletionMaintenance({
      ...adapters,
      objectStore: { send: blocked } as unknown as S3Client,
    });
    expect(blocked).not.toHaveBeenCalled();

    // The successor's run ends and releases its claim; the next scheduled
    // worker resumes from the committed position and finishes: the entries
    // the stale worker deleted are already gone, the orphan tail is
    // reclaimed, preserved keys are never dispatched, and the progress group
    // clears with completion.
    await pool.query('UPDATE deletion_jobs SET lease_until=NULL,not_before=now() WHERE id=$1', [
      jobId,
    ]);
    await runDeletionMaintenance(adapters);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect(store.deleted.map((entry) => entry.Key).sort()).toEqual([...orphanKeys].sort());
    expect(store.remaining()).toBe(preservedKeys.length);
    expect(
      (await pool.query('SELECT 1 FROM deletion_s3_progress WHERE job_id=$1', [jobId])).rowCount,
    ).toBe(0);
  });

  it('replays a budget-cut preserved page and rejects a stale cursor clear', async () => {
    const userId = `e2e_${randomUUID()}`;
    const survivorUserId = `e2e_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const survivor = await createConsoleFixture(survivorUserId);
    await pool.query('UPDATE drives SET account_id=$2 WHERE id=$1', [
      fixture.driveId,
      survivor.accountId,
    ]);
    await pool.query(
      `UPDATE agents SET account_id=$2, name=name||'-'||substr(id::text,1,8)
        WHERE account_id=$1`,
      [fixture.accountId, survivor.accountId],
    );
    const prefix = `objects/${fixture.accountId}/`;
    // Page one: 98 orphans then two preserved keys, so its service marker
    // (the last preserved key) survives and the cursor advances to it. Page
    // two: 100 of 150 further orphans; the per-invocation budget ends it
    // after two deletes — a truncated page whose output must NOT be
    // persisted, or its unprocessed orphans would be skipped.
    const preservedKeys = [`${prefix}0-pres`, `${prefix}1-pres`];
    const pageOneEnd = preservedKeys[1]!;
    const keys = (name: string, count: number) =>
      Array.from(
        { length: count },
        (_, index) => `${prefix}${name}${String(index).padStart(3, '0')}`,
      );
    const orphanKeys = [...keys('0-orph-', 98), ...keys('2-orph-', 150)];
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      fixture.driveId,
      `/pres-${randomUUID()}`,
    ]);
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       SELECT gen_random_uuid(), $1, $2, key, 5, 'wrapped', $3
         FROM unnest($4::text[]) AS key`,
      [file.rows[0]!.id, fixture.driveId, fixture.agentId, preservedKeys],
    );
    let jobId = '';
    let deleteCalls = 0;
    let successorLease = '';
    const store = virtualVersionedStore(
      prefix,
      [...preservedKeys, ...orphanKeys].map((key) => ({ key })),
      async () => {
        deleteCalls += 1;
        // Pass three issues exactly one delete dispatch (48 orphans). A
        // successor claims the job there with its own different, still-live
        // lease, so the stale exhaustion-time write must be rejected.
        if (deleteCalls === 4) {
          const taken = await pool.query<{ lease_until: string }>(
            `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '2 hours'
              WHERE id=$1 RETURNING lease_until::text AS lease_until`,
            [jobId],
          );
          successorLease = taken.rows[0]!.lease_until;
        }
      },
    );

    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    const adapters = {
      objectStore: { send: store.send } as unknown as S3Client,
      closeBilling: vi.fn(async () => true),
      drainBilling: vi.fn(async () => {
        await pool.query('UPDATE billing_meter_reports SET reported_at=now() WHERE account_id=$1', [
          fixture.accountId,
        ]);
      }),
      deleteIdentity: vi.fn(async () => undefined),
      jobIds: [jobId],
    };
    const cursorAt = async () =>
      (
        await pool.query<{
          key_marker: string | null;
          version_id_marker: string | null;
          finished: boolean;
        }>(
          `SELECT key_marker, version_id_marker, finished_at IS NOT NULL AS finished
             FROM deletion_s3_progress WHERE job_id=$1 AND prefix=$2`,
          [jobId, prefix],
        )
      ).rows;
    const atPageTwo = [{ key_marker: pageOneEnd, version_id_marker: 'v1', finished: false }];
    const orphansLeft = () => orphanKeys.filter((key) => store.has(key)).length;

    // Pass one: page one completes and checkpoints its surviving service
    // marker; page two's budget covers two deletes of 100 eligible entries,
    // so the cursor must stay at page two's input, not page two's end.
    await runDeletionMaintenance(adapters);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).toBeNull();
    expect(await cursorAt()).toEqual(atPageTwo);
    expect(orphansLeft()).toBe(148);

    // Pass two replays page two from its input: the 100 orphans it lists all
    // delete, including its service marker, so the checkpoint keeps the
    // input pair instead of advancing to a deleted marker version.
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance(adapters);
    expect(await cursorAt()).toEqual(atPageTwo);
    expect(orphansLeft()).toBe(48);

    // Pass three deletes the tail but a successor claimed the job during
    // that delete: the exhaustion-time write is rejected, the checkpoint is
    // neither advanced nor marked finished, and the successor's claim is not
    // released or overwritten by the stale worker's failure path.
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance(adapters);
    const afterStale = await pool.query<{
      completed_at: Date | null;
      lease_until: string;
      last_error: string | null;
    }>(
      'SELECT completed_at, lease_until::text AS lease_until, last_error FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(afterStale.rows[0]).toEqual({
      completed_at: null,
      lease_until: successorLease,
      last_error: null,
    });
    expect(await cursorAt()).toEqual(atPageTwo);
    expect(orphansLeft()).toBe(0);
    expect(deleteCalls).toBe(4);

    // The successor's run ends and releases its claim; the next scheduled
    // worker resumes past the checkpoint, finds the prefix exhausted, and
    // completes — every orphan reclaimed, the referenced object preserved.
    await pool.query('UPDATE deletion_jobs SET lease_until=NULL,not_before=now() WHERE id=$1', [
      jobId,
    ]);
    await runDeletionMaintenance(adapters);
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect(store.deleted.map((entry) => entry.Key).sort()).toEqual([...orphanKeys].sort());
    expect(store.remaining()).toBe(preservedKeys.length);
    expect(
      (await pool.query('SELECT 1 FROM deletion_s3_progress WHERE job_id=$1', [jobId])).rowCount,
    ).toBe(0);
  });

  it('quotes drive deletion usage for the job request month across a month boundary', async () => {
    const userId = `e2e_drive_billing_${randomUUID()}`;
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
      // The job's request lands in the month before the current one; usage
      // accrued then must still be quoted even though no billing_periods row
      // exists for it. Timestamps are computed on UTC bounds so the fixture
      // means the same instant in any session timezone.
      const nowUtc = new Date();
      const requestAt = new Date(
        Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), 1) - 3_600_000,
      );
      const requestMonthStart = Date.UTC(requestAt.getUTCFullYear(), requestAt.getUTCMonth(), 1);
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,$4,'objects/drive-request-month')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401', requestAt],
      );
      const driveName = (
        await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
      ).rows[0]!.name;
      const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
        confirmation: driveName,
      });
      expect(queued.status).toBe(202);
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      await pool.query('UPDATE deletion_jobs SET requested_at=$2, not_before=now() WHERE id=$1', [
        jobId,
        requestAt,
      ]);
      await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
      // The account survives a drive deletion, so its meter reports remain
      // directly observable: the request month's usage was quoted.
      const reports = await pool.query<{ period_start: Date }>(
        'SELECT period_start FROM billing_meter_reports WHERE account_id=$1',
        [fixture.accountId],
      );
      expect(reports.rows.map((row) => row.period_start.getTime())).toContain(requestMonthStart);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bills deletion months on UTC bounds under a non-UTC session timezone', async () => {
    const userId = `clerk_tz_${randomUUID()}`;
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
      // deleting_at sits in the last UTC hour of the prior month — already the
      // next day in Asia/Tokyo — so session-timezone month truncation would
      // shift the billing window off the request month entirely.
      const nowUtc = new Date();
      const requestAt = new Date(
        Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), 1) - 3_600_000,
      );
      const requestMonthStart = Date.UTC(requestAt.getUTCFullYear(), requestAt.getUTCMonth(), 1);
      await pool.query(
        `INSERT INTO billing_egress_events (id,account_id,bytes_sent,occurred_at,object_key)
         VALUES ($1,$2,$3,$4,'objects/tz-boundary')`,
        [`egress-${randomUUID()}`, fixture.accountId, '107374182401', requestAt],
      );
      const queued = await consoleRequest(userId, 'account', 'DELETE', {
        confirmation: 'DELETE MY ACCOUNT',
      });
      expect(queued.status).toBe(202);
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      await pool.query('UPDATE accounts SET deleting_at=$2 WHERE id=$1', [
        fixture.accountId,
        requestAt,
      ]);
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      // Run the worker on a fresh pool whose sessions start in Asia/Tokyo via
      // startup options: month generation must not depend on the session
      // timezone. vi.resetModules gives the re-imported worker its own
      // getPool() singleton, leaving the shared pool untouched.
      // Same database as the shared pool (CI leaves DATABASE_URL unset and
      // relies on the local default).
      const separator = databaseUrl.includes('?') ? '&' : '?';
      vi.stubEnv(
        'DATABASE_URL',
        `${databaseUrl}${separator}options=${encodeURIComponent('-c timezone=Asia/Tokyo')}`,
      );
      vi.resetModules();
      const tzDeletion = await import('./deletion');
      const tzDb = await import('../db/client');
      let reportPeriods: number[] = [];
      try {
        const zone = await tzDb.getPool().query<{ TimeZone: string }>('SHOW timezone');
        expect(zone.rows[0]!.TimeZone).toBe('Asia/Tokyo');
        await tzDeletion.runDeletionMaintenance({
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
      } finally {
        await tzDb.getPool().end();
      }
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
      expect(reportPeriods).toContain(requestMonthStart);
      const receipts = await pool.query<{ period_start: Date }>(
        'SELECT period_start FROM deletion_billing_receipts WHERE account_id=$1',
        [fixture.accountId],
      );
      expect(receipts.rows.map((row) => row.period_start.getTime())).toContain(requestMonthStart);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a completed job sweepable until a clean sweep lands after the 24-hour cutoff', async () => {
    const userId = `e2e_sweep_cutoff_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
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

    // Irreversible deletion began 25 hours ago, so the confirmation cutoff is
    // one hour past. A clean sweep already landed at hour 23 — before the
    // cutoff — so it cannot be the final sweep: the job must stay eligible.
    await pool.query(
      `UPDATE deletion_jobs
          SET irreversible_started_at = now() - interval '25 hours',
              completed_at = now() - interval '25 hours',
              last_swept_at = now() - interval '2 hours',
              last_error = NULL,
              lease_until = NULL
        WHERE id = $1`,
      [jobId],
    );
    // A late upload lands after that pre-cutoff clean sweep.
    await putVersionedObject(`objects/${fixture.accountId}/post-cutoff-late`, 'late upload');
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });

    // The post-cutoff worker still selects the job and reclaims the object.
    const swept = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${fixture.accountId}/`,
      }),
    );
    expect([...(swept.Versions ?? []), ...(swept.DeleteMarkers ?? [])]).toHaveLength(0);
    const state = await pool.query<{ last_error: string | null; last_swept_at: Date | null }>(
      'SELECT last_error,last_swept_at FROM deletion_jobs WHERE id=$1',
      [jobId],
    );
    expect(state.rows[0]?.last_error).toBeNull();
    expect(state.rows[0]?.last_swept_at).not.toBeNull();

    // That sweep landed after the cutoff, so the job is now terminal: rewind
    // last_swept_at to a post-cutoff, throttle-satisfying instant and prove
    // the eligibility clause — not the throttle — keeps it unselected.
    const terminal = new Date(Date.now() - 2 * 60_000);
    await pool.query('UPDATE deletion_jobs SET last_swept_at=$2 WHERE id=$1', [jobId, terminal]);
    const send = vi.fn(async (command: unknown) => s3.send(command as never));
    await runDeletionMaintenance({
      objectStore: { send } as unknown as S3Client,
      jobIds: [jobId],
    });
    expect(send).not.toHaveBeenCalled();
    expect(
      (
        await pool.query<{ last_swept_at: Date | null }>(
          'SELECT last_swept_at FROM deletion_jobs WHERE id=$1',
          [jobId],
        )
      ).rows[0]?.last_swept_at?.getTime(),
    ).toBe(terminal.getTime());
  });

  it('rolls back the account cascade when the lease expires inside the final transaction', async () => {
    const userId = `clerk_final_lease_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const queued = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(queued.status).toBe(202);
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    // Test-only seam: expire this job's lease inside the final transaction —
    // after the first billing receipt insert, before the cascades and the
    // conditional completion write. The completion UPDATE must then match zero
    // rows and roll the whole transaction back.
    const fn = `expire_final_lease_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $fn$
      BEGIN
        IF NEW.account_id = '${fixture.accountId}'::uuid THEN
          UPDATE deletion_jobs SET lease_until = clock_timestamp() - interval '1 second'
           WHERE id = '${jobId}'::uuid AND completed_at IS NULL;
        END IF;
        RETURN NEW;
      END $fn$ LANGUAGE plpgsql`);
    await pool.query(
      `CREATE TRIGGER ${fn}_trg AFTER INSERT ON deletion_billing_receipts
       FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    try {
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
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${fn}_trg ON deletion_billing_receipts`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }

    // Nothing partial committed: the account row, its receipts, and its
    // identity tombstone all rolled back with the failed completion write,
    // while the earlier irreversible marker stays durable.
    const job = await pool.query<{
      completed_at: Date | null;
      irreversible_started_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,irreversible_started_at,last_error FROM deletion_jobs WHERE id=$1', [
      jobId,
    ]);
    expect(job.rows[0]?.completed_at).toBeNull();
    expect(job.rows[0]?.irreversible_started_at).not.toBeNull();
    expect(job.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(1);
    expect(
      (
        await pool.query('SELECT 1 FROM deletion_billing_receipts WHERE account_id=$1', [
          fixture.accountId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query('SELECT 1 FROM console_user_tombstones WHERE external_user_hash=$1', [
          tokenHash(userId),
        ])
      ).rowCount,
    ).toBe(0);

    // The rolled-back lease leaves the job reclaimable: a clean retry completes
    // the same deletion without resurrecting anything.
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
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect(
      (await pool.query('SELECT 1 FROM accounts WHERE id=$1', [fixture.accountId])).rowCount,
    ).toBe(0);
  });

  it('rolls back the drive cascade when the lease expires inside the final transaction', async () => {
    const userId = `e2e_drive_final_lease_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    const driveName = (
      await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
    ).rows[0]!.name;
    const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
      confirmation: driveName,
    });
    expect(queued.status).toBe(202);
    const jobId = ((await json(queued)).deletion as { id: string }).id;
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    // Test-only seam: expire this job's lease inside the drive's final
    // transaction — at the api_keys update, after the claim check and before
    // the drive delete and the conditional completion write.
    const fn = `expire_drive_lease_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $fn$
      BEGIN
        IF NEW.id = '${fixture.keyId}'::uuid THEN
          UPDATE deletion_jobs SET lease_until = clock_timestamp() - interval '1 second'
           WHERE id = '${jobId}'::uuid AND completed_at IS NULL;
        END IF;
        RETURN NEW;
      END $fn$ LANGUAGE plpgsql`);
    await pool.query(
      `CREATE TRIGGER ${fn}_trg AFTER UPDATE ON api_keys
       FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    try {
      await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${fn}_trg ON api_keys`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }

    // Nothing from the cascade committed: the drive row survives, the job is
    // not complete, and the irreversible marker stays durable.
    const job = await pool.query<{
      completed_at: Date | null;
      irreversible_started_at: Date | null;
      last_error: string | null;
    }>('SELECT completed_at,irreversible_started_at,last_error FROM deletion_jobs WHERE id=$1', [
      jobId,
    ]);
    expect(job.rows[0]?.completed_at).toBeNull();
    expect(job.rows[0]?.irreversible_started_at).not.toBeNull();
    expect(job.rows[0]?.last_error).toBe('Deletion cleanup is retryable.');
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount).toBe(
      1,
    );

    // A clean retry finishes the same deletion.
    await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
    await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
    expect(
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at,
    ).not.toBeNull();
    expect((await pool.query('SELECT 1 FROM drives WHERE id=$1', [fixture.driveId])).rowCount).toBe(
      0,
    );
  });

  it('does not let a sweep that resumed a pre-cutoff cursor become the final sweep', async () => {
    const fixture = await createConsoleFixture(`e2e_${randomUUID()}`);
    const survivor = await createConsoleFixture(`e2e_${randomUUID()}`);
    // A completed drive job whose drive row is gone. A live version on another
    // account's drive still references a key under the deleted drive's prefix,
    // so the sweep takes the preserving, cursor-checkpointed path.
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    const prefix = `objects/${fixture.accountId}/${fixture.driveId}/`;
    const preservedKey = `${prefix}0-pres`;
    const behindKey = `${prefix}1-late-behind-cursor`;
    const aheadKey = `${prefix}7-ahead-of-cursor`;
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      survivor.driveId,
      `/ref-${randomUUID()}`,
    ]);
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,5,'wrapped',$5)`,
      [randomUUID(), file.rows[0]!.id, survivor.driveId, preservedKey, survivor.agentId],
    );
    const store = virtualVersionedStore(
      prefix,
      [preservedKey, behindKey, aheadKey].map((key) => ({ key })),
    );
    // Irreversible deletion began 25 hours ago, so the cutoff is one hour
    // past. A sweep claim two hours ago — before the cutoff — began a scan,
    // checkpointed a cursor past behindKey, and ran out of budget (dirty);
    // behindKey then landed behind that cursor.
    const job = await pool.query<{ id: string }>(
      `INSERT INTO deletion_jobs
         (kind,target_id,account_id,not_before,irreversible_started_at,completed_at,
          last_swept_at,last_error,lease_until)
       VALUES ('drive',$1,$2,now(),now()-interval '25 hours',now()-interval '25 hours',
               now()-interval '2 minutes','Deletion cleanup is retryable.',NULL)
       RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const jobId = job.rows[0]!.id;
    await pool.query(
      `INSERT INTO deletion_s3_progress (job_id,prefix,mode,key_marker,scan_started_at)
       VALUES ($1,$2,'versions',$3,now()-interval '2 hours')`,
      [jobId, prefix, `${prefix}5-cursor`],
    );
    const adapters = {
      objectStore: { send: store.send } as unknown as S3Client,
      jobIds: [jobId],
    };
    const sweepState = async () =>
      (
        await pool.query<{ before_cutoff: boolean; last_error: string | null }>(
          `SELECT last_swept_at < irreversible_started_at + interval '24 hours' AS before_cutoff,
                  last_error
             FROM deletion_jobs WHERE id=$1`,
          [jobId],
        )
      ).rows[0];

    // Pass one resumes the cursor: it reclaims aheadKey and reaches the end of
    // the listing clean, but never re-lists behindKey. Its coverage dates from
    // the pre-cutoff scan start, so it cannot be the final sweep.
    await runDeletionMaintenance(adapters);
    expect(store.deleted.map((entry) => entry.Key)).toEqual([aheadKey]);
    expect(await sweepState()).toEqual({ before_cutoff: true, last_error: null });
    expect(
      (await pool.query('SELECT 1 FROM deletion_s3_progress WHERE job_id=$1', [jobId])).rowCount,
    ).toBe(0);

    // Pass two rescans from the head after the cutoff, reclaims behindKey,
    // and its clean stamp is the post-cutoff terminal checkpoint.
    await runDeletionMaintenance(adapters);
    expect(store.deleted.map((entry) => entry.Key)).toEqual([aheadKey, behindKey]);
    expect(store.remaining()).toBe(1);
    expect(await sweepState()).toEqual({ before_cutoff: false, last_error: null });

    // Terminal: even with the throttle satisfied the job is not selected.
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes' WHERE id=$1`,
      [jobId],
    );
    const send = vi.fn(async (command: unknown) => s3.send(command as never));
    await runDeletionMaintenance({
      objectStore: { send } as unknown as S3Client,
      jobIds: [jobId],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('resumes a saved list-mode cursor after a cold-start version-listing 501', async () => {
    const fixture = await createConsoleFixture(`e2e_${randomUUID()}`);
    const survivor = await createConsoleFixture(`e2e_${randomUUID()}`);
    // Completed drive job with a foreign reference under its prefix, so the
    // sweep takes the preserving, cursor-checkpointed path.
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    const prefix = `objects/${fixture.accountId}/${fixture.driveId}/`;
    const file = await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
      survivor.driveId,
      `/ref-${randomUUID()}`,
    ]);
    await pool.query(
      `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,$4,5,'wrapped',$5)`,
      [randomUUID(), file.rows[0]!.id, survivor.driveId, `${prefix}0-pres`, survivor.agentId],
    );
    const job = await pool.query<{ id: string }>(
      `INSERT INTO deletion_jobs
         (kind,target_id,account_id,not_before,irreversible_started_at,completed_at,
          last_swept_at,last_error,lease_until)
       VALUES ('drive',$1,$2,now(),now()-interval '25 hours',now()-interval '25 hours',
               now()-interval '2 minutes','Deletion cleanup is retryable.',NULL)
       RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const jobId = job.rows[0]!.id;
    // An earlier process on this backend already fell back to V2 and saved a
    // list-mode checkpoint from a scan that began two hours ago.
    await pool.query(
      `INSERT INTO deletion_s3_progress (job_id,prefix,mode,continuation_token,scan_started_at)
       VALUES ($1,$2,'list','saved-v2-token',now()-interval '2 hours')`,
      [jobId, prefix],
    );
    // Backend without version listing: ListObjectVersions answers 501 and V2
    // records the continuation token of every request for this prefix.
    const v2Tokens: Array<string | undefined> = [];
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof ListObjectVersionsCommand && command.input.Prefix === prefix)
        throw Object.assign(new Error('not implemented'), { name: 'NotImplemented' });
      if (command instanceof ListObjectsV2Command && command.input.Prefix === prefix) {
        v2Tokens.push(command.input.ContinuationToken);
        return { Contents: [], IsTruncated: false };
      }
      return s3.send(command as never);
    });
    // Cold module: versionListingSupported starts true again, so the saved
    // list-mode cursor is ignored until the 501 probe flips the fallback.
    vi.resetModules();
    const cold = await import('./deletion');
    const coldDb = await import('../db/client');
    try {
      await cold.runDeletionMaintenance({
        objectStore: { send } as unknown as S3Client,
        jobIds: [jobId],
      });
    } finally {
      await coldDb.getPool().end();
    }

    // The V2 fallback resumed the saved token instead of restarting at the head.
    expect(v2Tokens).toEqual(['saved-v2-token']);
    // The resumed scan kept its pre-cutoff origin: clean, but not terminal.
    const state = await pool.query<{ before_cutoff: boolean; last_error: string | null }>(
      `SELECT last_swept_at < irreversible_started_at + interval '24 hours' AS before_cutoff,
              last_error
         FROM deletion_jobs WHERE id=$1`,
      [jobId],
    );
    expect(state.rows[0]).toEqual({ before_cutoff: true, last_error: null });
    expect(
      (await pool.query('SELECT 1 FROM deletion_s3_progress WHERE job_id=$1', [jobId])).rowCount,
    ).toBe(0);
  });

  it('never re-quotes settled months before a drive deletion request', async () => {
    const userId = `e2e_drive_history_${randomUUID()}`;
    const fixture = await createConsoleFixture(userId);
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '100');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
    try {
      const customer = `cus_${randomUUID().replaceAll('-', '')}`;
      await pool.query(
        `INSERT INTO billing_accounts (account_id,plan,stripe_customer_id)
         VALUES ($1,'developer',$2)`,
        [fixture.accountId, customer],
      );
      // A settled month two months before the request: its 50 GiB storage
      // peak sat inside the 100 GiB developer allowance, and its delivered
      // report is the month's history.
      const nowUtc = new Date();
      const settledStart = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth() - 2, 1));
      await pool.query(
        `INSERT INTO billing_periods (account_id,period_start,plan,peak_storage_bytes,rates,base_cents)
         VALUES ($1,$2,'developer',$3,$4::jsonb,2000)`,
        [
          fixture.accountId,
          settledStart,
          String(50n * 1024n ** 3n),
          JSON.stringify({ drive: '100', storage: '100', egress: '100', operations: '100' }),
        ],
      );
      const settledReport = randomUUID();
      await pool.query(
        `INSERT INTO billing_meter_reports (id,account_id,period_start,stripe_customer_id,cents,reported_at)
         VALUES ($1,$2,$3,$4,1,now()-interval '40 days')`,
        [settledReport, fixture.accountId, settledStart, customer],
      );
      const driveName = (
        await pool.query<{ name: string }>('SELECT name FROM drives WHERE id=$1', [fixture.driveId])
      ).rows[0]!.name;
      const queued = await consoleRequest(userId, `drives/${fixture.driveId}`, 'DELETE', {
        confirmation: driveName,
      });
      expect(queued.status).toBe(202);
      const jobId = ((await json(queued)).deletion as { id: string }).id;
      // The allowance changes after settlement: re-quoting the settled month
      // with a 10 GiB storage allowance would bill 40 GiB of new overage.
      await pool.query('UPDATE billing_accounts SET storage_limit_bytes=$2 WHERE account_id=$1', [
        fixture.accountId,
        String(10n * 1024n ** 3n),
      ]);
      await pool.query('UPDATE deletion_jobs SET not_before=now() WHERE id=$1', [jobId]);
      await runDeletionMaintenance({ objectStore: s3, jobIds: [jobId] });
      expect(
        (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
          .completed_at,
      ).not.toBeNull();
      const history = await pool.query<{ id: string }>(
        'SELECT id FROM billing_meter_reports WHERE account_id=$1 AND period_start=$2',
        [fixture.accountId, settledStart],
      );
      expect(history.rows).toEqual([{ id: settledReport }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('re-lists a key whose versions straddle a page after deleting the page-end version', async () => {
    const fixture = await createConsoleFixture(`e2e_${randomUUID()}`);
    const survivor = await createConsoleFixture(`e2e_${randomUUID()}`);
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    const prefix = `objects/${fixture.accountId}/${fixture.driveId}/`;
    // From the head, page one is 97 preserved keys + split-a v1..v3 (v4, v5
    // follow). Its service marker names split-a v3, which the page deletes;
    // resuming from that pair, the store (RGW semantics) would skip the rest
    // of split-a. The same holds later for split-b behind 98 more preserved
    // keys. The worker must keep the page's input pair and re-list instead.
    const firstPreserved = await preserveKeys(survivor, `${prefix}0-pres-`, 97);
    const secondPreserved = await preserveKeys(survivor, `${prefix}2-pres-`, 98);
    const splitA = `${prefix}1-split-a`;
    const splitB = `${prefix}3-split-b`;
    const versions = ['v1', 'v2', 'v3', 'v4', 'v5'];
    const store = virtualVersionedStore(prefix, [
      ...[...firstPreserved, ...secondPreserved].map((key) => ({ key })),
      ...versions.flatMap((versionId) => [
        { key: splitA, versionId },
        { key: splitB, versionId },
      ]),
    ]);
    const job = await pool.query<{ id: string }>(
      `INSERT INTO deletion_jobs
         (kind,target_id,account_id,not_before,irreversible_started_at,completed_at,lease_until)
       VALUES ('drive',$1,$2,now(),now(),now(),NULL) RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const jobId = job.rows[0]!.id;
    // The second listing of the prefix fails once: the pass stops right after
    // committing page one's position, so the retry starts from that cursor.
    let lists = 0;
    const flaky = vi.fn(async (command: unknown) => {
      if (
        command instanceof ListObjectVersionsCommand &&
        command.input.Prefix === prefix &&
        ++lists === 2
      )
        throw new Error('transient list');
      return store.send(command);
    });
    await runDeletionMaintenance({
      objectStore: { send: flaky } as unknown as S3Client,
      jobIds: [jobId],
    });

    // Page one's eligible versions are gone; the versions past its deleted
    // marker are untouched. The committed position is page one's unchanged
    // input pair — the head — not the deleted split-a v3 marker, and the
    // write still records the scan (an unfinished progress row exists).
    for (const versionId of ['v1', 'v2', 'v3']) expect(store.has(splitA, versionId)).toBe(false);
    for (const versionId of ['v4', 'v5']) expect(store.has(splitA, versionId)).toBe(true);
    const cursor = await pool.query<{
      key_marker: string | null;
      version_id_marker: string | null;
      finished: boolean;
    }>(
      `SELECT key_marker, version_id_marker, finished_at IS NOT NULL AS finished
         FROM deletion_s3_progress WHERE job_id=$1 AND prefix=$2`,
      [jobId, prefix],
    );
    expect(cursor.rows).toEqual([{ key_marker: null, version_id_marker: null, finished: false }]);

    // Across the retry, the resumed pass re-lists from that position: it
    // reaches split-a v4, v5, advances on a surviving service marker, replays
    // split-b's page after deleting its marker version, and reclaims every
    // remaining version; preserved keys are never deleted.
    await pool.query(
      `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
        WHERE id=$1`,
      [jobId],
    );
    await runDeletionMaintenance({
      objectStore: { send: store.send } as unknown as S3Client,
      jobIds: [jobId],
    });
    for (const versionId of versions) {
      expect(store.has(splitA, versionId)).toBe(false);
      expect(store.has(splitB, versionId)).toBe(false);
    }
    expect(store.remaining()).toBe(firstPreserved.length + secondPreserved.length);
    expect(store.deleted).toHaveLength(versions.length * 2);
    expect(
      (await pool.query('SELECT last_error FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .last_error,
    ).toBeNull();
  });

  it('finishes a sweep whose prefixes need several passes and run out of phase after a crash', async () => {
    const fixture = await createConsoleFixture(`e2e_${randomUUID()}`);
    const survivor = await createConsoleFixture(`e2e_${randomUUID()}`);
    await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    const objectsPrefix = `objects/${fixture.accountId}/${fixture.driveId}/`;
    const stagingPrefix = `staging/${fixture.accountId}/${fixture.driveId}/`;
    // Each prefix holds more preserved entries than one pass's 100-page scan
    // budget, then one orphan: each needs two invocations to finish.
    const preservedCount = 10050;
    const objectsPreserved = await preserveKeys(survivor, `${objectsPrefix}pres-`, preservedCount);
    const stagingPreserved = await preserveKeys(survivor, `${stagingPrefix}pres-`, preservedCount);
    const objectsStore = virtualVersionedStore(objectsPrefix, [
      ...objectsPreserved.map((key) => ({ key })),
      { key: `${objectsPrefix}zzz-orphan` },
    ]);
    const stagingStore = virtualVersionedStore(
      stagingPrefix,
      [...stagingPreserved.map((key) => ({ key })), { key: `${stagingPrefix}zzz-orphan` }],
      undefined,
      objectsStore.send,
    );
    const job = await pool.query<{ id: string }>(
      `INSERT INTO deletion_jobs
         (kind,target_id,account_id,not_before,irreversible_started_at,completed_at,lease_until)
       VALUES ('drive',$1,$2,now(),now(),now(),NULL) RETURNING id`,
      [fixture.driveId, fixture.accountId],
    );
    const jobId = job.rows[0]!.id;
    let crash = true;
    const send = vi.fn(async (command: unknown) => {
      // Invocation one crashes on its first staging listing, after objects
      // used its whole scan budget: the two prefixes are now out of phase.
      if (
        crash &&
        command instanceof ListObjectVersionsCommand &&
        command.input.Prefix === stagingPrefix
      ) {
        crash = false;
        throw new Error('worker crashed');
      }
      return stagingStore.send(command);
    });
    const adapters = { objectStore: { send } as unknown as S3Client, jobIds: [jobId] };
    const rearm = () =>
      pool.query(
        `UPDATE deletion_jobs SET last_swept_at=now()-interval '2 minutes',lease_until=NULL
          WHERE id=$1`,
        [jobId],
      );
    const objectsLists = () =>
      objectsStore.send.mock.calls.filter(
        ([command]) =>
          command instanceof ListObjectVersionsCommand && command.input.Prefix === objectsPrefix,
      ).length;
    const progress = async () =>
      (
        await pool.query<{ prefix: string; finished: boolean }>(
          `SELECT prefix, finished_at IS NOT NULL AS finished
             FROM deletion_s3_progress WHERE job_id=$1 ORDER BY prefix`,
          [jobId],
        )
      ).rows;

    await runDeletionMaintenance(adapters);
    // Invocation two: objects finishes, staging uses its whole budget. The
    // finished objects prefix keeps its marker instead of being cleared.
    await rearm();
    await runDeletionMaintenance(adapters);
    expect(await progress()).toEqual([
      { prefix: objectsPrefix, finished: true },
      { prefix: stagingPrefix, finished: false },
    ]);
    expect(objectsStore.has(`${objectsPrefix}zzz-orphan`)).toBe(false);

    // Invocation three skips the finished objects prefix (no listing at all)
    // and finishes staging, so the whole pass completes: clean, group cleared.
    const listsBefore = objectsLists();
    await rearm();
    await runDeletionMaintenance(adapters);
    expect(objectsLists()).toBe(listsBefore);
    expect(stagingStore.has(`${stagingPrefix}zzz-orphan`)).toBe(false);
    expect(objectsStore.remaining()).toBe(preservedCount);
    expect(stagingStore.remaining()).toBe(preservedCount);
    expect(
      (await pool.query('SELECT last_error FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .last_error,
    ).toBeNull();
    expect(await progress()).toEqual([]);
  });

  it('re-sweeps a legacy clean sweep that finished after the cutoff but began before it', async () => {
    const legacy = await createConsoleFixture(`e2e_${randomUUID()}`);
    const confirmed = await createConsoleFixture(`e2e_${randomUUID()}`);
    for (const fixture of [legacy, confirmed])
      await pool.query('DELETE FROM drives WHERE id=$1', [fixture.driveId]);
    // Irreversible deletion began 25 hours ago, so the cutoff is one hour
    // past. Older releases stamped last_swept_at with a clean sweep's FINISH
    // time and left clean_sweep_started_at unset; last_attempt_at is that
    // sweep's claim. The legacy job's sweep started 90 minutes ago (before
    // the cutoff) and finished 30 minutes ago (after it); the confirmed job's
    // sweep started 50 minutes ago, after the cutoff.
    const insertLegacy = async (fixture: { driveId: string; accountId: string }, start: string) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO deletion_jobs
             (kind,target_id,account_id,not_before,irreversible_started_at,completed_at,
              last_attempt_at,last_swept_at,last_error,lease_until)
           VALUES ('drive',$1,$2,now(),now()-interval '25 hours',now()-interval '25 hours',
                   now()-$3::interval,now()-interval '30 minutes',NULL,NULL)
           RETURNING id`,
          [fixture.driveId, fixture.accountId, start],
        )
      ).rows[0]!.id;
    const legacyJob = await insertLegacy(legacy, '90 minutes');
    const confirmedJob = await insertLegacy(confirmed, '50 minutes');
    // A late upload the pre-cutoff scan may have missed.
    const lateKey = `objects/${legacy.accountId}/${legacy.driveId}/late-${randomUUID()}`;
    await putVersionedObject(lateKey, 'late upload');

    // The confirmed legacy job carries valid evidence of a post-cutoff start.
    const untouched = vi.fn(async (command: unknown) => s3.send(command as never));
    await runDeletionMaintenance({
      objectStore: { send: untouched } as unknown as S3Client,
      jobIds: [confirmedJob],
    });
    expect(untouched).not.toHaveBeenCalled();

    // The terminal-looking legacy job is still selected and reclaims the
    // late object; its new clean sweep records a post-cutoff scan start.
    await runDeletionMaintenance({ objectStore: s3, jobIds: [legacyJob] });
    const remaining = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: `objects/${legacy.accountId}/${legacy.driveId}/`,
      }),
    );
    expect([...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])]).toHaveLength(0);
    const state = await pool.query<{ last_error: string | null; past_cutoff: boolean }>(
      `SELECT last_error,
              clean_sweep_started_at >= irreversible_started_at + interval '24 hours'
                AS past_cutoff
         FROM deletion_jobs WHERE id=$1`,
      [legacyJob],
    );
    expect(state.rows[0]).toEqual({ last_error: null, past_cutoff: true });
  });
});
