import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getPool, withTransaction } from '../db/client';
import { queueBillingDeliveries, billingState } from '../billing/ledger';
import { closeStripeBillingForDeletion } from '../billing/providers';
import { drainOutboxes } from '../billing/maintenance';
import { storageBucket, storageClient } from './storage';
import { consoleIdentityDeletionConfigured, deleteConsoleIdentity } from '../console/identity';

const batchSize = 100;
let versionListingSupported = true;

function isUnimplemented(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return candidate.name === 'NotImplemented' || candidate.$metadata?.httpStatusCode === 501;
}

type Adapters = {
  objectStore?: S3Client;
  closeBilling?: typeof closeStripeBillingForDeletion;
  deleteIdentity?: typeof deleteConsoleIdentity;
  drainBilling?: typeof drainOutboxes;
  jobIds?: string[];
};

type DeletionJob = {
  id: string;
  kind: string;
  target_id: string;
  account_id: string;
  lease_until: string;
  completed_at: Date | null;
};

async function renewClaim(job: Pick<DeletionJob, 'id' | 'lease_until'>) {
  const claim = await getPool().query<{ lease_until: string }>(
    `UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '10 minutes'
      WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
        AND lease_until > clock_timestamp()
      RETURNING lease_until::text AS lease_until`,
    [job.id, job.lease_until],
  );
  if (!claim.rows[0]) throw new Error('Deletion claim expired.');
  job.lease_until = claim.rows[0].lease_until;
}

async function assertSweepClaim(job: Pick<DeletionJob, 'id' | 'lease_until'>) {
  const claim = await getPool().query(
    `SELECT 1 FROM deletion_jobs
      WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NOT NULL
        AND lease_until > clock_timestamp()`,
    [job.id, job.lease_until],
  );
  if (!claim.rowCount) throw new Error('Deletion claim expired.');
}

// Exact object keys under `prefix` that live rows still reference through a
// different account. A drive moved by a partner claim merge keeps its
// versions.object_key and uncommitted upload_intents.staging_key pointing at
// the former owner's prefix, and those bytes belong to the surviving account:
// a prefix sweep must skip them rather than trusting the prefix alone.
// Committed intents are excluded — their staging bytes are garbage once the
// version row exists. Returns an empty set when nothing foreign is referenced,
// which is every ordinary purge.
async function foreignReferencedKeys(prefix: string, ownerAccountId: string) {
  const { rows } = await getPool().query<{ key: string }>(
    `SELECT v.object_key AS key
       FROM versions v JOIN drives d ON d.id = v.drive_id
      WHERE v.object_key LIKE $1 AND d.account_id <> $2::uuid
     UNION
     SELECT u.staging_key
       FROM upload_intents u JOIN drives d ON d.id = u.drive_id
      WHERE u.staging_key LIKE $1 AND u.committed_version_id IS NULL
        AND (u.account_id <> $2::uuid OR d.account_id <> $2::uuid)`,
    [`${prefix}%`, ownerAccountId],
  );
  return new Set(rows.map((row) => row.key));
}

// Listing pages one guarded pass may walk per call. Preserved keys are skipped
// by set membership, not by cursor, so each call re-lists them from the head;
// the budget only needs to cover the preserved set itself, which in practice
// is empty or a single transferred drive's objects.
const PRESERVE_SCAN_PAGE_LIMIT = 100;

// purgePrefix variant for prefixes holding keys another account still
// references: paginates the whole prefix with S3 key markers (the plain
// purgePrefix re-lists from the head because deleted rows shrink it; preserved
// rows never do), deletes every unpreserved entry in bounded batches, and
// reports empty only after a full scan finds nothing left to remove.
async function purgePrefixPreserving(
  store: S3Client,
  prefix: string,
  preserved: ReadonlySet<string>,
  beforeBatch?: () => Promise<void>,
) {
  let removed = 0;
  let pages = 0;
  let useVersions = versionListingSupported;
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  let continuationToken: string | undefined;
  while (pages < PRESERVE_SCAN_PAGE_LIMIT && removed < batchSize) {
    pages += 1;
    let entries: Array<{ Key: string; VersionId?: string | undefined }>;
    let truncated: boolean;
    if (useVersions) {
      try {
        const listed = await store.send(
          new ListObjectVersionsCommand({
            Bucket: storageBucket(),
            Prefix: prefix,
            MaxKeys: batchSize,
            ...(keyMarker !== undefined
              ? { KeyMarker: keyMarker, VersionIdMarker: versionIdMarker }
              : {}),
          }),
        );
        entries = [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])]
          .filter((entry) => entry.Key)
          .map((entry) => ({ Key: entry.Key!, VersionId: entry.VersionId }));
        truncated = !!listed.IsTruncated;
        keyMarker = listed.NextKeyMarker;
        versionIdMarker = listed.NextVersionIdMarker;
      } catch (error) {
        if (!isUnimplemented(error)) throw error;
        versionListingSupported = false;
        useVersions = false;
        // Restart the scan on the plain listing; already-deleted objects stay
        // gone and preserved keys are skipped again by the set.
        keyMarker = undefined;
        versionIdMarker = undefined;
        continuationToken = undefined;
        continue;
      }
    } else {
      const listed = await store.send(
        new ListObjectsV2Command({
          Bucket: storageBucket(),
          Prefix: prefix,
          MaxKeys: batchSize,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }),
      );
      entries = (listed.Contents ?? []).flatMap((entry) => (entry.Key ? [{ Key: entry.Key }] : []));
      truncated = !!listed.IsTruncated;
      continuationToken = listed.NextContinuationToken;
    }
    if (!entries.length) return true;
    const batch = entries
      .filter((entry) => !preserved.has(entry.Key))
      .slice(0, batchSize - removed);
    if (batch.length) {
      // Same re-verification as purgePrefix: a cancelled target or a lost
      // lease must stop object deletion rather than race the check.
      await beforeBatch?.();
      const deleted = await store.send(
        new DeleteObjectsCommand({
          Bucket: storageBucket(),
          Delete: { Objects: batch, Quiet: true },
        }),
      );
      if (deleted.Errors?.length) throw new Error('Object deletion was incomplete.');
      removed += batch.length;
    }
    if (!truncated) return true;
  }
  return false;
}

export async function purgePrefix(
  store: S3Client,
  prefix: string,
  beforeBatch?: () => Promise<void>,
  preservedOwnerId?: string,
) {
  if (preservedOwnerId) {
    const preserved = await foreignReferencedKeys(prefix, preservedOwnerId);
    if (preserved.size) return purgePrefixPreserving(store, prefix, preserved, beforeBatch);
  }
  let removed = 0;
  while (removed < batchSize) {
    let useVersions = versionListingSupported;
    let objects: Array<{ Key: string; VersionId?: string | undefined }>;
    let isTruncated: boolean;
    if (useVersions) {
      try {
        const listed = await store.send(
          new ListObjectVersionsCommand({
            Bucket: storageBucket(),
            Prefix: prefix,
            MaxKeys: batchSize,
          }),
        );
        objects = [
          ...(listed.Versions ?? []).map((entry) => ({
            Key: entry.Key!,
            VersionId: entry.VersionId,
          })),
          ...(listed.DeleteMarkers ?? []).map((entry) => ({
            Key: entry.Key!,
            VersionId: entry.VersionId,
          })),
        ].filter((entry) => entry.Key);
        isTruncated = !!listed.IsTruncated;
      } catch (error) {
        if (!isUnimplemented(error)) throw error;
        versionListingSupported = false;
        useVersions = false;
        const listed = await store.send(
          new ListObjectsV2Command({
            Bucket: storageBucket(),
            Prefix: prefix,
            MaxKeys: batchSize,
          }),
        );
        objects = (listed.Contents ?? []).flatMap((entry) =>
          entry.Key ? [{ Key: entry.Key }] : [],
        );
        isTruncated = !!listed.IsTruncated;
      }
    } else {
      const listed = await store.send(
        new ListObjectsV2Command({
          Bucket: storageBucket(),
          Prefix: prefix,
          MaxKeys: batchSize,
        }),
      );
      objects = (listed.Contents ?? []).flatMap((entry) => (entry.Key ? [{ Key: entry.Key }] : []));
      isTruncated = !!listed.IsTruncated;
    }
    if (!objects.length) return true;
    const batch = objects.slice(0, batchSize - removed);
    // Re-verify the deletion is still authorized immediately before this
    // irreversible batch: a cancelled target or a lost lease must stop object
    // deletion rather than race the check.
    await beforeBatch?.();
    const deleted = await store.send(
      new DeleteObjectsCommand({
        Bucket: storageBucket(),
        Delete: { Objects: batch, Quiet: true },
      }),
    );
    if (deleted.Errors?.length) throw new Error('Object deletion was incomplete.');
    removed += batch.length;
    if (isTruncated || removed >= batchSize) {
      if (useVersions) {
        const check = await store.send(
          new ListObjectVersionsCommand({ Bucket: storageBucket(), Prefix: prefix, MaxKeys: 1 }),
        );
        if (!check.Versions?.length && !check.DeleteMarkers?.length) return true;
      } else {
        const check = await store.send(
          new ListObjectsV2Command({ Bucket: storageBucket(), Prefix: prefix, MaxKeys: 1 }),
        );
        if (!check.Contents?.length) return true;
      }
      return false;
    }
  }
  return false;
}

function safeError(error: unknown) {
  void error;
  return 'Deletion cleanup is retryable.';
}

/**
 * Object prefixes of the account's drives (or one drive) under another account's id: a drive moved
 * into this account by a partner claim merge keeps its earlier objects under the old account id.
 * Read from version rows and live uncommitted upload intents, so call before
 * the drive rows are deleted.
 */
async function foreignPrefixes(accountId: string, driveId: string | null) {
  const { rows } = await getPool().query<{ owner: string; drive_id: string }>(
    `SELECT DISTINCT split_part(v.object_key, '/', 2) AS owner, v.drive_id
       FROM versions v JOIN drives d ON d.id = v.drive_id
      WHERE d.account_id = $1 AND ($2::uuid IS NULL OR d.id = $2)
        AND v.object_key LIKE 'objects/%' AND split_part(v.object_key, '/', 2) <> $1::text
      UNION
      SELECT DISTINCT split_part(u.staging_key, '/', 2) AS owner, u.drive_id
        FROM upload_intents u JOIN drives d ON d.id = u.drive_id
       WHERE d.account_id = $1 AND ($2::uuid IS NULL OR d.id = $2)
         AND u.committed_version_id IS NULL
         AND u.staging_key LIKE 'staging/%'
         AND split_part(u.staging_key, '/', 2) <> $1::text`,
    [accountId, driveId],
  );
  // ponytail: former owners are read from version object keys and live
  // uncommitted staging keys, so an orphan object under
  // objects/<former>/<drive>/ or staging/<former>/<drive>/ survives only if a
  // commit's copy succeeded and both its DB insert and cleanup delete failed,
  // in a drive with no versions or pending uploads under that prefix. The
  // post-deletion sweep cannot re-derive these (rows are gone). Upgrade path:
  // a drives.former_account_ids column written by the merge and read here and
  // by the sweep.
  return rows.flatMap((row) => [
    `objects/${row.owner}/${row.drive_id}/`,
    `staging/${row.owner}/${row.drive_id}/`,
  ]);
}

// Lease + deletion-state check run before every irreversible drive-purge step.
// The drive must still be marked deleting under a live account; a drive row
// already gone means the database side finished (the account purge cascades
// it), so only the lease is still owed.
async function assertDrivePurgeActive(job: DeletionJob) {
  const { rowCount } = await getPool().query(
    `SELECT 1 FROM deletion_jobs j
       LEFT JOIN drives d ON d.id = $2 AND d.account_id = j.account_id
       LEFT JOIN accounts a ON a.id = j.account_id
      WHERE j.id = $1 AND j.lease_until = $3::timestamptz
        AND j.completed_at IS NULL AND j.lease_until > clock_timestamp()
        AND j.irreversible_started_at IS NOT NULL
        AND (d.id IS NULL OR (d.deleting_at IS NOT NULL AND a.deleting_at IS NULL))`,
    [job.id, job.target_id, job.lease_until],
  );
  if (!rowCount) throw new Error('Deletion target is not marked for deletion.');
}

// Commits the irreversible-phase marker under the account and job row locks in
// canonical order (account -> job). From this commit on, cancellation must fail
// closed: the marker is never cleared and deleting_at is never restored by the
// purge. The marker is retained across retries so a resumed run continues the
// same phase. `beforeMarker` runs inside the same transaction after the locks
// are held and before the marker is written, so work that must become visible
// atomically with the marker — like queued billing deliveries — can never be
// observed by a concurrent worker while the job still appears reversible.
async function markAccountIrreversible(
  job: DeletionJob,
  targetId: string,
  beforeMarker?: (client: PoolClient) => Promise<void>,
) {
  await withTransaction(async (client) => {
    const account = await client.query<{ deleting_at: Date | null }>(
      'SELECT deleting_at FROM accounts WHERE id=$1 FOR UPDATE',
      [targetId],
    );
    if (!account.rows[0]?.deleting_at)
      throw new Error('Deletion target is not marked for deletion.');
    const claim = await client.query(
      `SELECT 1 FROM deletion_jobs
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp() FOR UPDATE`,
      [job.id, job.lease_until],
    );
    if (!claim.rowCount) throw new Error('Deletion claim expired.');
    await beforeMarker?.(client);
    // The callback above can run long enough for the lease to expire, so the
    // marker write re-verifies the exact claimed lease — plus completion and
    // expiry — at write time. Zero rows means this worker no longer owns the
    // job: throw so the marker and every queued delivery roll back together
    // and a live claimant retries instead of this worker draining providers
    // for a claim it lost.
    const marked = await client.query(
      `UPDATE deletion_jobs SET irreversible_started_at=COALESCE(irreversible_started_at, now())
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp()`,
      [job.id, job.lease_until],
    );
    if (!marked.rowCount) throw new Error('Deletion claim expired.');
  });
}

// Same phase marker for drive purges, locked account -> drive -> job to match
// the final transaction's FOR UPDATE OF a,d order. An account already marked
// deleting yields to the account purge, matching assertDrivePurgeActive.
//
// A missing drive row is not permission to continue: it is acceptable only
// with durable evidence already committed — this job's own irreversible
// marker (an earlier run reached the irreversible phase, so the row was
// removed by this job's final transaction or a verified cascade), or the
// owning account purge's atomic completion, which deletes every drive row in
// the same transaction that records the account job's completed_at. Anything
// else fails closed here, before the marker commits and before any object
// batch, so the job is retained for investigation rather than silently
// deleting storage for a target nobody can account for.
async function markDriveIrreversible(job: DeletionJob) {
  await withTransaction(async (client) => {
    const account = await client.query<{ deleting_at: Date | null }>(
      'SELECT deleting_at FROM accounts WHERE id=$1 FOR UPDATE',
      [job.account_id],
    );
    if (account.rows[0]?.deleting_at)
      throw new Error('Deletion target is not marked for deletion.');
    const drive = await client.query<{ deleting_at: Date | null }>(
      'SELECT deleting_at FROM drives WHERE id=$1 AND account_id=$2 FOR UPDATE',
      [job.target_id, job.account_id],
    );
    if (drive.rows[0] && !drive.rows[0].deleting_at)
      throw new Error('Deletion target is not marked for deletion.');
    const claim = await client.query<{ irreversible_started_at: Date | null }>(
      `SELECT irreversible_started_at FROM deletion_jobs
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp() FOR UPDATE`,
      [job.id, job.lease_until],
    );
    if (!claim.rowCount) throw new Error('Deletion claim expired.');
    if (!drive.rowCount && !claim.rows[0]!.irreversible_started_at) {
      // The account-purge completion check binds this job's own account_id:
      // only the account job that owns this drive's account can vouch for the
      // cascade, and its completed_at is written atomically with the account
      // and drive removals. The absent-account join keeps the evidence honest
      // even if a future completion path ever stops being atomic.
      const accountDone = await client.query(
        `SELECT 1 FROM deletion_jobs j LEFT JOIN accounts a ON a.id = j.target_id
          WHERE j.kind='account' AND j.target_id=$1 AND j.account_id=$1
            AND j.completed_at IS NOT NULL AND a.id IS NULL`,
        [job.account_id],
      );
      if (!accountDone.rowCount) throw new Error('Deletion target is not marked for deletion.');
    }
    // Same write-time lease re-check as markAccountIrreversible: the
    // account-purge evidence lookup above can outlive the lease, and an
    // expired claim must roll back rather than commit a marker this worker
    // no longer owns.
    const marked = await client.query(
      `UPDATE deletion_jobs SET irreversible_started_at=COALESCE(irreversible_started_at, now())
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp()`,
      [job.id, job.lease_until],
    );
    if (!marked.rowCount) throw new Error('Deletion claim expired.');
  });
}

// Lease + deletion-state check run before every irreversible account-purge step.
// A still-present account must remain marked deleting under a live claim, and
// the irreversible-phase marker must be committed — object batches never begin
// before it. An absent account is acceptable only as the job's own atomic
// final state: completed_at is written in the same transaction that removes
// the account row, so completed + absent is proof the finalization committed —
// and it is checked without the worker lease, which that transaction clears.
// Step checkpoints and billing receipts are written before account removal, so
// they are not completion evidence; an active job whose account vanished any
// other way fails closed.
async function assertAccountPurgeActive(job: DeletionJob): Promise<'present' | 'gone'> {
  const { rows } = await getPool().query<{
    present: string | null;
    deleting_at: Date | null;
    irreversible_started_at: Date | null;
  }>(
    `SELECT a.id AS present, a.deleting_at, j.irreversible_started_at
       FROM deletion_jobs j LEFT JOIN accounts a ON a.id = $2
      WHERE j.id = $1 AND j.lease_until = $3::timestamptz
        AND j.completed_at IS NULL AND j.lease_until > clock_timestamp()`,
    [job.id, job.target_id, job.lease_until],
  );
  const state = rows[0];
  if (!state) {
    // No live claim: either the lease is gone or the job already finalized.
    // Accept only the latter, and only with the account actually absent.
    const done = await getPool().query(
      `SELECT 1 FROM deletion_jobs j LEFT JOIN accounts a ON a.id = $2
        WHERE j.id = $1 AND j.completed_at IS NOT NULL AND a.id IS NULL`,
      [job.id, job.target_id],
    );
    if (done.rowCount) return 'gone';
    throw new Error('Deletion claim expired.');
  }
  if (state.present !== null) {
    if (!state.deleting_at || !state.irreversible_started_at)
      throw new Error('Deletion target is not marked for deletion.');
    return 'present';
  }
  throw new Error('Deletion target is not marked for deletion.');
}

// Per-batch guard for purgePrefix: Promise<void> so a 'gone' observation —
// the job finalized concurrently and this worker's claim is meaningless —
// stops the batch explicitly instead of being swallowed as a return value.
function accountPurgeGuard(job: DeletionJob) {
  return async () => {
    if ((await assertAccountPurgeActive(job)) === 'gone')
      throw new Error('Deletion claim expired.');
  };
}

async function purgeForeign(
  store: S3Client,
  job: DeletionJob,
  driveId: string | null,
  beforeBatch?: () => Promise<void>,
) {
  let empty = true;
  for (const prefix of await foreignPrefixes(job.account_id, driveId)) {
    await renewClaim(job);
    empty = (await purgePrefix(store, prefix, beforeBatch, job.account_id)) && empty;
  }
  return empty;
}

async function purgeDrive(store: S3Client, job: DeletionJob) {
  const active = await getPool().query(
    `SELECT 1 FROM drives d JOIN accounts a ON a.id=d.account_id
      WHERE d.id=$1 AND d.account_id=$2 AND d.deleting_at IS NOT NULL
        AND a.deleting_at IS NULL`,
    [job.target_id, job.account_id],
  );
  const target = await getPool().query<{ account_id: string }>(
    'SELECT account_id FROM drives WHERE id=$1',
    [job.target_id],
  );
  if (target.rows[0] && target.rows[0].account_id !== job.account_id)
    throw new Error('Deletion target ownership does not match.');
  if (target.rowCount && !active.rowCount)
    throw new Error('Deletion target is not marked for deletion.');
  await renewClaim(job);
  await markDriveIrreversible(job);
  const guard = () => assertDrivePurgeActive(job);
  await renewClaim(job);
  const objectEmpty = await purgePrefix(
    store,
    `objects/${job.account_id}/${job.target_id}/`,
    guard,
    job.account_id,
  );
  await renewClaim(job);
  const stagingEmpty = await purgePrefix(
    store,
    `staging/${job.account_id}/${job.target_id}/`,
    guard,
    job.account_id,
  );
  const foreignEmpty = await purgeForeign(store, job, job.target_id, guard);
  if (!objectEmpty || !stagingEmpty || !foreignEmpty) return false;
  if (!target.rowCount) return true;
  await withTransaction(async (client) => {
    const locked = await client.query(
      `SELECT d.id FROM drives d JOIN accounts a ON a.id=d.account_id
        WHERE d.id=$1 AND d.account_id=$2 AND d.deleting_at IS NOT NULL
          AND a.deleting_at IS NULL FOR UPDATE OF a,d`,
      [job.target_id, job.account_id],
    );
    if (!locked.rowCount) throw new Error('Deletion target is not marked for deletion.');
    const claim = await client.query(
      `SELECT 1 FROM deletion_jobs
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp() FOR UPDATE`,
      [job.id, job.lease_until],
    );
    if (!claim.rowCount) throw new Error('Deletion claim expired.');
    await client.query(
      `INSERT INTO billing_egress_attributions (object_key_hash,account_id,agent_id)
       SELECT encode(sha256(convert_to(v.object_key,'UTF8')),'hex'),$2,v.agent_id
         FROM versions v WHERE v.drive_id=$1
       ON CONFLICT (object_key_hash) DO NOTHING`,
      [job.target_id, job.account_id],
    );
    const state = await billingState(client, job.account_id);
    await queueBillingDeliveries(client, state);
    await client.query(
      `UPDATE billing_egress_events SET drive_id=NULL, object_key='deleted'
        WHERE drive_id=$1`,
      [job.target_id],
    );
    await client.query('DELETE FROM file_events WHERE drive_id = $1', [job.target_id]);
    // Keep the canonical codes -> keys -> requests lock order shared with
    // agent revoke. This drive's codes are already consumed by the
    // drive-delete request and no new code can be authorized or exchanged
    // for a deleting drive, so live code-row contention is not reachable
    // today; the explicit delete keeps codes ahead of keys now that the
    // drive delete below — whose cascade also removes codes and offer/request
    // rows — runs after the key update.
    await client.query('DELETE FROM oauth_codes WHERE drive_id = $1 AND account_id = $2', [
      job.target_id,
      job.account_id,
    ]);
    // Key rows before the drive delete: deleting the drive cascades
    // device_offers and SET NULLs approved_offer_id on request rows. Agent
    // revoke locks keys before those request rows, so the purge must take
    // key locks first or the two transactions invert and can deadlock.
    await client.query(
      'UPDATE api_keys SET drive_ids = array_remove(drive_ids, $1::uuid) WHERE account_id = $2',
      [job.target_id, job.account_id],
    );
    await client.query('DELETE FROM drives WHERE id = $1 AND account_id = $2', [
      job.target_id,
      job.account_id,
    ]);
  });
  return true;
}

async function purgeAccount(store: S3Client, job: DeletionJob, adapters: Adapters) {
  const targetId = job.target_id;
  if (job.account_id !== targetId) throw new Error('Deletion target ownership does not match.');
  const account = await getPool().query<{
    external_clerk_user_id: string | null;
    deleting_at: Date | null;
  }>('SELECT external_clerk_user_id, deleting_at FROM accounts WHERE id = $1', [targetId]);
  if (!account.rows[0]) {
    // The account row is already gone. Completion is accepted only as this
    // job's own atomic final state (completed_at written with the account
    // removal); anything else fails closed rather than claiming the deletion.
    await assertAccountPurgeActive(job);
    const guard = accountPurgeGuard(job);
    await renewClaim(job);
    const objectsEmpty = await purgePrefix(store, `objects/${targetId}/`, guard, targetId);
    await renewClaim(job);
    const stagingEmpty = await purgePrefix(store, `staging/${targetId}/`, guard, targetId);
    await assertAccountPurgeActive(job);
    return objectsEmpty && stagingEmpty;
  }
  if (!account.rows[0].deleting_at) throw new Error('Deletion target is not marked for deletion.');
  const ambiguous = await getPool().query(
    `SELECT 1 FROM billing_accounts
      WHERE account_id=$1 AND checkout_idempotency_key IS NOT NULL
        AND checkout_session_id IS NULL LIMIT 1`,
    [targetId],
  );
  if (ambiguous.rowCount) throw new Error('Billing reconciliation is required.');
  const periods = await getPool().query<{ period_start: Date }>(
    'SELECT period_start FROM billing_periods WHERE account_id=$1 ORDER BY period_start',
    [targetId],
  );
  await renewClaim(job);
  // Commit the irreversible-phase marker and the queued billing deliveries in
  // one short transaction before the first external irreversible action —
  // drainOutboxes submits Stripe meter reports and Resend email, then the
  // Stripe close, Clerk identity, and S3 batches. Queueing the deliveries in
  // an earlier transaction would let a concurrent billing worker dispatch
  // them while this job still appears reversible; committing them with the
  // marker means they become visible only once cancellation already fails
  // closed. The drain itself is global — drainOutboxes has no per-account
  // scope — but the pending check below still gates this account's own
  // deliveries before the purge continues. No provider call runs inside the
  // transaction and no transaction is held across drainOutboxes.
  await markAccountIrreversible(job, targetId, async (client) => {
    // Enumerate every billing month from the deletion request month
    // (deleting_at is stamped by the same request transaction as the job)
    // through the month before the current one — not only months that
    // already have a billing_periods row — so a grace period crossing a
    // month boundary cannot omit usage that never got its own period row.
    // billingState is idempotent per period, so overlapping the existing
    // rows costs nothing; months before the request stay covered by them.
    const windowMonths = await client.query<{ period_start: Date }>(
      `SELECT generate_series(
          date_trunc('month', $1::timestamptz),
          date_trunc('month', now()) - interval '1 month',
          interval '1 month') AS period_start`,
      [account.rows[0]!.deleting_at],
    );
    const periodStarts = [
      undefined,
      ...windowMonths.rows.map((row) => row.period_start),
      ...periods.rows.map((row) => row.period_start),
    ];
    for (const periodStart of periodStarts) {
      const state = await billingState(client, targetId, periodStart, { allowDeleting: true });
      await queueBillingDeliveries(client, state, { notify: false });
    }
  });
  await (adapters.drainBilling ?? drainOutboxes)();
  const pending = await getPool().query(
    'SELECT 1 FROM billing_meter_reports WHERE account_id = $1 AND reported_at IS NULL LIMIT 1',
    [targetId],
  );
  if (pending.rowCount) throw new Error('Billing deliveries remain pending.');
  await renewClaim(job);
  const billingJob = await getPool().query<{
    billing_closed_at: Date | null;
    deleting_at: Date | null;
  }>(
    `SELECT j.billing_closed_at, a.deleting_at
       FROM deletion_jobs j JOIN accounts a ON a.id = $3
      WHERE j.id=$1 AND j.kind=$2 AND j.target_id=$3 AND j.lease_until=$4::timestamptz
        AND j.completed_at IS NULL AND j.lease_until > clock_timestamp()`,
    [job.id, 'account', targetId, job.lease_until],
  );
  const billing = await getPool().query<{ stripe_customer_id: string | null }>(
    'SELECT stripe_customer_id FROM billing_accounts WHERE account_id = $1',
    [targetId],
  );
  if (!billingJob.rows[0]) throw new Error('Deletion claim expired.');
  // Re-verify the deletion mark immediately before the Stripe close.
  if (!billingJob.rows[0].deleting_at)
    throw new Error('Deletion target is not marked for deletion.');
  if (!billingJob.rows[0].billing_closed_at && billing.rows[0]?.stripe_customer_id) {
    await renewClaim(job);
    const closed = await (adapters.closeBilling ?? closeStripeBillingForDeletion)(
      targetId,
      billing.rows[0].stripe_customer_id,
    );
    if (!closed) throw new Error('Stripe billing remains open.');
    const checkpoint = await getPool().query(
      `UPDATE deletion_jobs SET billing_closed_at=now()
        WHERE id=$1 AND kind=$2 AND target_id=$3 AND lease_until=$4::timestamptz
          AND completed_at IS NULL AND lease_until > clock_timestamp()
        RETURNING id`,
      [job.id, 'account', targetId, job.lease_until],
    );
    if (!checkpoint.rowCount) throw new Error('Deletion claim expired.');
  }
  const identity = account.rows[0].external_clerk_user_id;
  const synthetic =
    !!identity &&
    /^e2e_[a-zA-Z0-9_-]+$/u.test(identity) &&
    ['development', 'test'].includes(process.env.NODE_ENV ?? '');
  if (identity && !synthetic) {
    if (!consoleIdentityDeletionConfigured() && !adapters.deleteIdentity)
      throw new Error('Console identity deletion is not configured.');
    await renewClaim(job);
    // Short recheck immediately before the provider dispatch: the deletion
    // mark, the committed irreversible marker, and this worker's live lease
    // must all still hold. The Clerk call itself runs outside any transaction;
    // the checkpoint afterwards re-verifies the same state under row locks.
    const recorded = await getPool().query<{
      identity_deleted_at: Date | null;
      irreversible_started_at: Date | null;
      deleting_at: Date | null;
    }>(
      `SELECT j.identity_deleted_at, j.irreversible_started_at, a.deleting_at
         FROM deletion_jobs j JOIN accounts a ON a.id = $2
        WHERE j.id=$1 AND j.lease_until=$3::timestamptz AND j.completed_at IS NULL
          AND j.lease_until > clock_timestamp()`,
      [job.id, targetId, job.lease_until],
    );
    const preDispatch = recorded.rows[0];
    if (!preDispatch) throw new Error('Deletion claim expired.');
    if (!preDispatch.deleting_at || !preDispatch.irreversible_started_at)
      throw new Error('Deletion target is not marked for deletion.');
    if (!preDispatch.identity_deleted_at) {
      // The irreversible marker is already committed, so cancellation can no
      // longer clear the deletion mark — the provider call runs outside any
      // database transaction. The checkpoint then re-verifies the marker, the
      // lease, and deleting_at under account -> job locks before recording;
      // an invalid/manual unmark fails closed rather than completing.
      await (adapters.deleteIdentity ?? deleteConsoleIdentity)(identity);
      await withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [identity]);
        const accountLock = await client.query<{ deleting_at: Date | null }>(
          'SELECT deleting_at FROM accounts WHERE id=$1 FOR UPDATE',
          [targetId],
        );
        if (!accountLock.rows[0]?.deleting_at)
          throw new Error('Deletion target is not marked for deletion.');
        const claim = await client.query(
          `SELECT 1 FROM deletion_jobs
            WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
              AND irreversible_started_at IS NOT NULL
              AND lease_until > clock_timestamp() FOR UPDATE`,
          [job.id, job.lease_until],
        );
        if (!claim.rowCount) throw new Error('Deletion claim expired.');
        await client.query('UPDATE deletion_jobs SET identity_deleted_at=now() WHERE id=$1', [
          job.id,
        ]);
      });
    }
  }
  const guard = accountPurgeGuard(job);
  await renewClaim(job);
  const objectsEmpty = await purgePrefix(store, `objects/${targetId}/`, guard, targetId);
  await renewClaim(job);
  const stagingEmpty = await purgePrefix(store, `staging/${targetId}/`, guard, targetId);
  const foreignEmpty = await purgeForeign(store, job, null, guard);
  if (!objectsEmpty || !stagingEmpty || !foreignEmpty) return false;
  const accountRemoved = await withTransaction(async (client) => {
    if (identity) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [identity]);
    }
    const locked = await client.query<{ deleting_at: Date | null }>(
      'SELECT id, deleting_at FROM accounts WHERE id=$1 FOR UPDATE',
      [targetId],
    );
    const claim = await client.query(
      `SELECT 1 FROM deletion_jobs
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp() FOR UPDATE`,
      [job.id, job.lease_until],
    );
    if (!claim.rowCount) throw new Error('Deletion claim expired.');
    // An absent account under a still-active claim cannot be attributed to
    // this job: the only legitimate removal is this transaction's own atomic
    // commit, which also records completed_at and therefore can never be
    // observed here. Step checkpoints and billing receipts precede account
    // removal and are not proof — fail closed. A live account whose
    // deleting_at was cleared is an error, not a retry.
    if (!locked.rowCount) throw new Error('Deletion target is not marked for deletion.');
    if (!locked.rows[0]!.deleting_at)
      throw new Error('Deletion target is not marked for deletion.');
    const periods = await client.query<{ period_start: Date }>(
      'SELECT period_start FROM billing_periods WHERE account_id=$1 ORDER BY period_start',
      [targetId],
    );
    // Same request-month window as the marker transaction: receipts must
    // cover every month the grace period can bill, including months that
    // only gained a billing_periods row moments ago or never had usage.
    const windowMonths = await client.query<{ period_start: Date }>(
      `SELECT generate_series(
          date_trunc('month', $1::timestamptz),
          date_trunc('month', now()) - interval '1 month',
          interval '1 month') AS period_start`,
      [locked.rows[0]!.deleting_at],
    );
    for (const periodStart of [
      undefined,
      ...windowMonths.rows.map((row) => row.period_start),
      ...periods.rows.map((row) => row.period_start),
    ]) {
      const state = await billingState(client, targetId, periodStart, { allowDeleting: true });
      const quote = await queueBillingDeliveries(client, state, { notify: false });
      await client.query(
        `INSERT INTO deletion_billing_receipts (account_id,period_start,statement)
         VALUES ($1,$2,$3::jsonb)
         ON CONFLICT (account_id,period_start) DO UPDATE SET statement=EXCLUDED.statement`,
        [
          targetId,
          state.start,
          JSON.stringify({
            plan: state.account.plan,
            periodStart: state.start.toISOString(),
            periodEnd: state.end.toISOString(),
            baseCents: String(state.period.base_cents),
            overageCents: quote.overageCents.toString(),
            totalCents: quote.totalCents.toString(),
            peakDrives: String(state.period.peak_drives),
            peakStorageBytes: String(state.period.peak_storage_bytes),
            observedEgressBytes: state.current.egressBytes.toString(),
            authorizedEgressBytes: String(state.period.authorized_egress_bytes),
            operations: state.current.operations.toString(),
            rates: state.rates
              ? Object.fromEntries(
                  Object.entries(state.rates).map(([name, value]) => [name, String(value)]),
                )
              : null,
          }),
        ],
      );
    }
    const pendingReports = await client.query(
      'SELECT 1 FROM billing_meter_reports WHERE account_id=$1 AND reported_at IS NULL LIMIT 1',
      [targetId],
    );
    if (pendingReports.rowCount) return false;
    if (identity) {
      const hash = createHash('sha256').update(identity).digest('hex');
      await client.query(
        `INSERT INTO console_user_tombstones (external_user_hash)
         VALUES ($1) ON CONFLICT (external_user_hash) DO NOTHING`,
        [hash],
      );
    }
    await client.query(
      'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [targetId],
    );
    await client.query('DELETE FROM shares WHERE account_id=$1', [targetId]);
    await client.query('DELETE FROM audit_events WHERE account_id = $1', [targetId]);
    await client.query('DELETE FROM billing_egress_attributions WHERE account_id=$1', [targetId]);
    await client.query('DELETE FROM drives WHERE account_id = $1', [targetId]);
    await client.query('DELETE FROM accounts WHERE id = $1', [targetId]);
    // Completion is recorded in this same transaction: a lost acknowledgement
    // cannot resurrect the job, and processJob treats the already-completed row
    // (lease cleared) as done rather than failing the claim check.
    await client.query(
      `UPDATE deletion_jobs SET completed_at=now(), lease_until=NULL, last_error=NULL
        WHERE id=$1`,
      [job.id],
    );
    return true;
  });
  return accountRemoved;
}

async function processJob(job: DeletionJob, adapters: Adapters) {
  const store = adapters.objectStore ?? storageClient();
  const done =
    job.kind === 'drive' ? await purgeDrive(store, job) : await purgeAccount(store, job, adapters);
  if (done) {
    const completed = await getPool().query(
      `UPDATE deletion_jobs SET completed_at=now(),lease_until=NULL,last_error=NULL
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp()
        RETURNING id`,
      [job.id, job.lease_until],
    );
    if (!completed.rowCount) {
      // Account purges record completion inside their final transaction, which
      // also clears the lease — the row is already done. Verify rather than
      // fail so a committed deletion is not reported as a lost claim.
      const state = await getPool().query<{ completed_at: Date | null }>(
        'SELECT completed_at FROM deletion_jobs WHERE id=$1',
        [job.id],
      );
      if (!state.rows[0]?.completed_at) throw new Error('Deletion claim expired.');
    }
  } else {
    const released = await getPool().query(
      `UPDATE deletion_jobs SET lease_until=NULL,last_attempt_at=now(),
          not_before=GREATEST(not_before,now()+interval '30 seconds')
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp()
        RETURNING id`,
      [job.id, job.lease_until],
    );
    if (!released.rowCount) throw new Error('Deletion claim expired.');
  }
}

export async function runDeletionMaintenance(adapters: Adapters = {}) {
  // Sweep eligibility: the 24-hour window is the confirmation tail for
  // late-arriving objects. A completed job whose sweep last came back
  // non-empty or errored (last_error = 'Deletion cleanup is retryable.') —
  // or that was never swept at all — stays eligible indefinitely: its
  // target row is gone, so it can never re-enter the active purge and this
  // sweep is the only path that reclaims leftovers. This matters most for
  // drive jobs completed before the irreversible checkpoint: they carry no
  // marker and no account-purge evidence for their missing row, so an
  // active-purge retry would fail closed forever while objects leak. A
  // clean sweep clears last_error and stamps last_swept_at, the durable
  // terminal checkpoint; the job then finishes its 24-hour tail and stops
  // being selected. The claim itself marks every completed job dirty, so a
  // worker that dies after claiming — before any checkpoint or catch-path
  // update can run — still leaves the job eligible beyond the tail instead
  // of stranding it with a recent last_swept_at and a NULL last_error.
  const jobs = await getPool().query<DeletionJob>(
    `WITH active_jobs AS (
       SELECT id FROM deletion_jobs
        WHERE completed_at IS NULL AND not_before <= now()
          AND ($1::uuid[] IS NULL OR id=ANY($1::uuid[]))
          AND (lease_until IS NULL OR lease_until < clock_timestamp())
        ORDER BY last_attempt_at NULLS FIRST, requested_at, id
        FOR UPDATE SKIP LOCKED LIMIT 8
     ), sweep_jobs AS (
       SELECT id FROM deletion_jobs
        WHERE completed_at IS NOT NULL
          AND ($1::uuid[] IS NULL OR id=ANY($1::uuid[]))
          AND (last_swept_at IS NULL OR last_swept_at < now()-interval '1 minute')
          AND (lease_until IS NULL OR lease_until < clock_timestamp())
          AND (completed_at > now() - interval '24 hours'
               OR (kind IN ('account', 'drive')
                   AND (last_swept_at IS NULL
                        OR last_error = 'Deletion cleanup is retryable.')))
        ORDER BY last_attempt_at NULLS FIRST, requested_at, id
        FOR UPDATE SKIP LOCKED LIMIT 2
     )
     UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '10 minutes',
         last_attempt_at=clock_timestamp(),
         last_error=CASE WHEN completed_at IS NOT NULL
                         THEN 'Deletion cleanup is retryable.' ELSE last_error END
      WHERE id IN (SELECT id FROM active_jobs UNION ALL SELECT id FROM sweep_jobs)
     RETURNING id, kind, target_id, account_id, lease_until::text AS lease_until, completed_at`,
    [adapters.jobIds ?? null],
  );
  for (const job of jobs.rows) {
    try {
      if (job.completed_at) {
        if (job.kind === 'account') {
          if (job.target_id !== job.account_id) throw new Error('Deletion target is invalid.');
          const target = await getPool().query('SELECT 1 FROM accounts WHERE id=$1', [
            job.account_id,
          ]);
          if (target.rowCount) throw new Error('Deletion target unexpectedly exists.');
        } else if (job.kind === 'drive') {
          const target = await getPool().query('SELECT 1 FROM drives WHERE id=$1', [job.target_id]);
          if (target.rowCount) throw new Error('Deletion target unexpectedly exists.');
        } else {
          throw new Error('Deletion target is invalid.');
        }
        const store = adapters.objectStore ?? storageClient();
        const prefixes =
          job.kind === 'drive'
            ? [
                `objects/${job.account_id}/${job.target_id}/`,
                `staging/${job.account_id}/${job.target_id}/`,
              ]
            : [`objects/${job.target_id}/`, `staging/${job.target_id}/`];
        let empty = true;
        for (const prefix of prefixes) {
          // Every DeleteObjects re-verifies this worker's own live lease on the
          // completed job immediately before dispatch; a lost lease or a job
          // that finalized elsewhere stops the sweep rather than deleting for
          // a claim it no longer holds.
          empty =
            (await purgePrefix(store, prefix, () => assertSweepClaim(job), job.account_id)) &&
            empty;
        }
        if (empty) {
          const swept = await getPool().query(
            `UPDATE deletion_jobs SET last_swept_at=now(),lease_until=NULL,last_error=NULL
              WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NOT NULL
                AND lease_until > clock_timestamp()
              RETURNING id`,
            [job.id, job.lease_until],
          );
          if (!swept.rowCount) throw new Error('Deletion claim expired.');
        } else {
          // Completion is durable for both kinds: completed_at is only ever
          // written after the target row is gone (atomically with the account
          // removal for account jobs, right after the drive's final
          // transaction for drive jobs), so clearing it would strand the job
          // in an active purge that can never re-verify — a drive job
          // completed before the irreversible checkpoint has no marker and
          // no account-purge evidence for its missing row, so the active
          // retry fails closed forever while objects leak. The sweep stays
          // eligible and retries on the next maintenance pass.
          const reswept = await getPool().query(
            `UPDATE deletion_jobs SET last_swept_at=now(),lease_until=NULL,
                last_error='Deletion cleanup is retryable.'
              WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NOT NULL
                AND lease_until > clock_timestamp()
              RETURNING id`,
            [job.id, job.lease_until],
          );
          if (!reswept.rowCount) throw new Error('Deletion claim expired.');
        }
      } else {
        await processJob(job, adapters);
      }
    } catch (error) {
      // A completed job keeps its completion: only the purge's own commit
      // could remove the target row, so clearing completed_at would strand
      // it in a purge that can never re-verify the missing row — for a drive
      // job completed before the irreversible checkpoint that retry fails
      // closed forever. last_swept_at keeps an errored sweep on the same
      // one-minute throttle as a non-empty one, and the dirty-sweep clause
      // keeps it eligible until a sweep comes back clean.
      await getPool().query(
        `UPDATE deletion_jobs SET
            lease_until=NULL,last_attempt_at=now(),
            not_before=GREATEST(not_before,now()+interval '30 seconds'),
            last_swept_at=CASE WHEN completed_at IS NOT NULL THEN now() ELSE last_swept_at END,
            last_error=$3
          WHERE id=$1 AND lease_until=$2::timestamptz AND lease_until > clock_timestamp()`,
        [job.id, job.lease_until, safeError(error)],
      );
    }
  }
}
