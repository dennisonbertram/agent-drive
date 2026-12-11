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
import { monthBounds } from '../billing/policy';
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
  requested_at: Date;
  completed_at: Date | null;
};

// UTC month starts from the month containing `since` through the month before
// the current one — the deletion billing window. Computed in JS on UTC
// boundaries: date_trunc/generate_series over timestamptz follows the session
// timezone and could shift the window across a month boundary. "Current" is
// the database clock billingState itself uses, so app/DB clock skew at a
// month boundary cannot drop the month before the one billingState treats as
// current.
async function billingWindowMonths(client: PoolClient, since: Date) {
  const clock = await client.query<{ now: Date }>('SELECT now() AS now');
  const months: Date[] = [];
  const last = monthBounds(clock.rows[0]!.now).start;
  last.setUTCMonth(last.getUTCMonth() - 1);
  for (
    let cursor = monthBounds(since).start;
    cursor.getTime() <= last.getTime();
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))
  ) {
    months.push(new Date(cursor));
  }
  return months;
}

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

type S3Progress = {
  mode: 'versions' | 'list';
  keyMarker: string | null;
  versionIdMarker: string | null;
  continuationToken: string | null;
  finished: boolean;
};

// Durable listing position for one (job, prefix) pair, committed after every
// processed page so a pass that exhausts its scan budget resumes where it
// stopped instead of re-walking preserved entries from the head. Reads are
// unguarded: a stale worker resuming an old position only re-lists entries it
// already handled, and deletes are idempotent.
//
// Versions-mode cursors are the service's opaque NextKeyMarker +
// NextVersionIdMarker pair, persisted and sent back unchanged. A pair only
// replaces the page's input pair once the whole page was processed and the
// exact (Key, VersionId) it names was not deleted by that page's batch: some
// implementations (Ceph RGW) advance past the whole key when the marker
// version no longer exists, which would skip the key's remaining versions.
// Otherwise the input pair is kept and the same page is listed again; its
// deleted entries are gone, so the replay makes progress. Every advanced pair
// therefore names a preserved entry (or the first entry not returned).
//
// A finished row (finished_at set) records that its prefix was exhausted in
// the current logical pass, with the pass's scan_started_at kept. Later
// invocations skip that prefix until every prefix of the job's pass is
// finished and the group is cleared atomically under the exact live claim
// (the completion transaction for purges, the clean-sweep checkpoint for
// sweeps). Clearing each prefix on its own would let two prefixes that each
// need several invocations restart out of phase forever.
async function loadS3Progress(jobId: string, prefix: string) {
  const { rows } = await getPool().query<S3Progress>(
    `SELECT mode, key_marker AS "keyMarker", version_id_marker AS "versionIdMarker",
            continuation_token AS "continuationToken", finished_at IS NOT NULL AS finished
       FROM deletion_s3_progress WHERE job_id=$1 AND prefix=$2`,
    [jobId, prefix],
  );
  return rows[0] ?? null;
}

// Every progress write first locks the job row and re-verifies the exact
// claimed lease token is still live, all inside one transaction with the
// cursor write: a worker that lost its claim cannot persist a position a
// successor would resume from. The job row is locked before the progress row —
// the same order the final cascade transaction uses — so the two cannot
// deadlock. S3 listing and deletes never happen inside this transaction.
async function withS3ProgressClaim<T>(
  job: Pick<DeletionJob, 'id' | 'lease_until'>,
  write: (client: PoolClient) => Promise<T>,
) {
  return withTransaction(async (client) => {
    const claim = await client.query(
      `SELECT id FROM deletion_jobs
        WHERE id=$1 AND lease_until=$2::timestamptz
          AND lease_until > clock_timestamp()
        FOR UPDATE`,
      [job.id, job.lease_until],
    );
    if (!claim.rowCount) throw new Error('Deletion claim expired.');
    return write(client);
  });
}

// scan_started_at is when the scan this cursor belongs to began from the head:
// the claim time (deletion_jobs.last_attempt_at, written only by the claim
// that owns this lease) for a scan this invocation started, or the stored
// value carried forward while resuming. Entries behind the cursor are not
// re-listed on resume, so a clean result only proves the prefix was clean of
// objects present when the scan began — the completed-job sweep stamps that
// instant, not its finish time, as last_swept_at.
// `finished` marks the prefix exhausted for this logical pass (markers
// cleared); otherwise the row is an in-progress cursor.
async function saveS3Progress(
  job: Pick<DeletionJob, 'id' | 'lease_until'>,
  prefix: string,
  progress: Omit<S3Progress, 'finished'>,
  resumed: boolean,
  finished = false,
) {
  await withS3ProgressClaim(job, (client) =>
    client.query(
      `INSERT INTO deletion_s3_progress
         (job_id, prefix, mode, key_marker, version_id_marker, continuation_token,
          scan_started_at, finished_at, updated_at)
       SELECT $1,$2,$3,$4,$5,$6,j.last_attempt_at,
              CASE WHEN $8::boolean THEN clock_timestamp() END,clock_timestamp()
         FROM deletion_jobs j WHERE j.id=$1
       ON CONFLICT (job_id, prefix) DO UPDATE SET
         mode=EXCLUDED.mode, key_marker=EXCLUDED.key_marker,
         version_id_marker=EXCLUDED.version_id_marker,
         continuation_token=EXCLUDED.continuation_token,
         scan_started_at=CASE WHEN $7::boolean THEN deletion_s3_progress.scan_started_at
                              ELSE EXCLUDED.scan_started_at END,
         finished_at=EXCLUDED.finished_at,
         updated_at=EXCLUDED.updated_at`,
      [
        job.id,
        prefix,
        progress.mode,
        finished ? null : progress.keyMarker,
        finished ? null : progress.versionIdMarker,
        finished ? null : progress.continuationToken,
        resumed,
        finished,
      ],
    ),
  );
}

// Drops an unfinished cursor that no longer applies (the prefix lost every
// foreign reference and is now rescanned from the head in one pass).
async function clearS3Progress(job: Pick<DeletionJob, 'id' | 'lease_until'>, prefix: string) {
  await withS3ProgressClaim(job, (client) =>
    client.query(
      'DELETE FROM deletion_s3_progress WHERE job_id=$1 AND prefix=$2 AND finished_at IS NULL',
      [job.id, prefix],
    ),
  );
}

// purgePrefix variant for prefixes holding keys another account still
// references: paginates the whole prefix with S3 key markers (the plain
// purgePrefix re-lists from the head because deleted rows shrink it; preserved
// rows never do), deletes every unpreserved entry in bounded batches, and
// reports empty only after a full scan finds nothing left to remove. The S3
// position is checkpointed in deletion_s3_progress after each processed page
// so preserved entries larger than one pass's scan budget cannot pin every
// invocation to the same head page.
async function purgePrefixPreserving(
  store: S3Client,
  prefix: string,
  preserved: ReadonlySet<string>,
  beforeBatch: (() => Promise<void>) | undefined,
  job: Pick<DeletionJob, 'id' | 'lease_until'> | undefined,
  existing: S3Progress | null,
) {
  let removed = 0;
  let pages = 0;
  let useVersions = versionListingSupported;
  // Versions-mode input pair for the next request; undefined means the head.
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  let continuationToken: string | undefined;
  // Whether this pass continues the stored scan (keeping its scan_started_at)
  // or starts a new one from the head (a mode mismatch or the fallback below).
  let resumed = false;
  if (existing && existing.mode === (useVersions ? 'versions' : 'list')) {
    resumed = true;
    keyMarker = existing.keyMarker ?? undefined;
    versionIdMarker = existing.versionIdMarker ?? undefined;
    continuationToken = existing.continuationToken ?? undefined;
  }
  // Exhausted: keep the row as this prefix's finished marker for the logical
  // pass (see loadS3Progress) rather than deleting it.
  const finish = async () => {
    if (job)
      await saveS3Progress(
        job,
        prefix,
        {
          mode: useVersions ? 'versions' : 'list',
          keyMarker: null,
          versionIdMarker: null,
          continuationToken: null,
        },
        resumed,
        true,
      );
    return true;
  };
  while (pages < PRESERVE_SCAN_PAGE_LIMIT && removed < batchSize) {
    pages += 1;
    let entries: Array<{ Key: string; VersionId?: string | undefined }>;
    let truncated: boolean;
    // The service's outgoing pair for a truncated versions page. It replaces
    // the input pair only after the checks below; until then the input pair
    // stays intact so the page can be listed again.
    let next: { Key: string; VersionId: string } | undefined;
    if (useVersions) {
      try {
        const listed = await store.send(
          new ListObjectVersionsCommand({
            Bucket: storageBucket(),
            Prefix: prefix,
            MaxKeys: batchSize,
            ...(keyMarker !== undefined
              ? {
                  KeyMarker: keyMarker,
                  ...(versionIdMarker !== undefined ? { VersionIdMarker: versionIdMarker } : {}),
                }
              : {}),
          }),
        );
        entries = [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])]
          .filter((entry) => entry.Key)
          .map((entry) => ({ Key: entry.Key!, VersionId: entry.VersionId }));
        truncated = !!listed.IsTruncated;
        // A truncated listing without both continuation markers cannot be
        // resumed safely: persisting nothing would restart the next pass at
        // the head and re-scan the same preserved entries forever.
        if (truncated) {
          if (listed.NextKeyMarker === undefined || listed.NextVersionIdMarker === undefined)
            throw new Error('Object version listing did not return continuation markers.');
          next = { Key: listed.NextKeyMarker, VersionId: listed.NextVersionIdMarker };
        }
      } catch (error) {
        if (!isUnimplemented(error)) throw error;
        versionListingSupported = false;
        useVersions = false;
        // Switch to the plain listing. versionListingSupported resets on every
        // cold start, so a backend without version listing reaches this probe
        // each process: a saved list-mode checkpoint (ignored above while the
        // flag still read true) must be resumed here, keeping its scan origin,
        // or repeated cold invocations would restart at the head and never
        // get past the scan budget. Only without a usable list-mode cursor —
        // none saved, or a versions-mode one that does not apply to V2 — does
        // the scan restart from the head; deleted objects stay gone and
        // preserved keys are skipped again by the set.
        keyMarker = undefined;
        versionIdMarker = undefined;
        resumed = existing?.mode === 'list';
        continuationToken = resumed ? (existing!.continuationToken ?? undefined) : undefined;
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
      if (truncated && listed.NextContinuationToken === undefined)
        throw new Error('Object listing did not return a continuation token.');
      continuationToken = listed.NextContinuationToken;
    }
    // A page is only fully processed when every eligible entry fit the
    // remaining delete budget. A truncated page cut short by the budget must
    // be replayed: persisting its Next markers would skip the unprocessed tail
    // forever. Leaving the cursor at this page's input position is safe —
    // exact-version deletes are idempotent and preserved entries are
    // re-filtered on the replay.
    let pageComplete = true;
    let batch: typeof entries = [];
    if (!entries.length) {
      if (!truncated) return finish();
    } else {
      const eligible = entries.filter((entry) => !preserved.has(entry.Key));
      batch = eligible.slice(0, batchSize - removed);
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
      pageComplete = eligible.length === batch.length;
      if (!truncated) {
        // Clean only when this final page's eligible entries all fit the
        // remaining budget: preserved references may be ignored, but an
        // eligible entry left unprocessed means the prefix is not clean.
        return pageComplete ? finish() : false;
      }
    }
    // An incomplete page keeps its input pair (in memory and in the DB); the
    // budget is spent, so the loop ends and the next invocation replays it.
    if (!pageComplete) continue;
    // The whole page was processed. Advance to the service's pair only if the
    // exact entry it names was not deleted by this batch — it may also name
    // the first entry not returned, which is never in the batch. If it was
    // deleted, keep the input pair and list the same page again: its deleted
    // entries are gone, so the replay makes progress.
    const out = next;
    if (out && !batch.some((entry) => entry.Key === out.Key && entry.VersionId === out.VersionId)) {
      keyMarker = out.Key;
      versionIdMarker = out.VersionId;
    }
    // Commit the position — advanced or the unchanged input pair — under the
    // exact live lease. Persisting an unchanged input pair still records this
    // scan's origin (scan_started_at) so its provenance survives a replay.
    // Deletes replay idempotently if this write or a later step fails.
    if (job) {
      await saveS3Progress(
        job,
        prefix,
        {
          mode: useVersions ? 'versions' : 'list',
          keyMarker: useVersions ? (keyMarker ?? null) : null,
          versionIdMarker: useVersions ? (versionIdMarker ?? null) : null,
          continuationToken: useVersions ? null : (continuationToken ?? null),
        },
        resumed,
      );
      resumed = true;
    }
  }
  return false;
}

export async function purgePrefix(
  store: S3Client,
  prefix: string,
  beforeBatch?: () => Promise<void>,
  preservedOwnerId?: string,
  job?: Pick<DeletionJob, 'id' | 'lease_until'>,
) {
  if (preservedOwnerId) {
    const existing = job ? await loadS3Progress(job.id, prefix) : null;
    // Already exhausted in this logical pass: skip until the whole group is
    // finished and cleared (see loadS3Progress).
    if (existing?.finished) return true;
    const preserved = await foreignReferencedKeys(prefix, preservedOwnerId);
    if (preserved.size)
      return purgePrefixPreserving(store, prefix, preserved, beforeBatch, job, existing);
    // No live foreign references remain under this prefix: any saved position
    // is stale (the preserved set that justified it is gone), so drop it and
    // let the plain head-rescan below reclaim everything, including entries a
    // preserving pass had skipped.
    if (job && existing) await clearS3Progress(job, prefix);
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
    empty = (await purgePrefix(store, prefix, beforeBatch, job.account_id, job)) && empty;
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
    job,
  );
  await renewClaim(job);
  const stagingEmpty = await purgePrefix(
    store,
    `staging/${job.account_id}/${job.target_id}/`,
    guard,
    job.account_id,
    job,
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
    // Quote exactly the UTC months from the job's request month through the
    // current (finalization) month — including months without a
    // billing_periods row, so execution crossing a month boundary cannot omit
    // usage. Months before the request are settled history and are never
    // re-quoted: billingState applies the account's current allowance (for
    // example a changed storage_limit_bytes), which could otherwise queue a
    // new report against an already-settled month. The account survives a
    // drive deletion, so its regular billing keeps owning earlier months.
    for (const periodStart of [
      undefined,
      ...(await billingWindowMonths(client, new Date(job.requested_at))),
    ]) {
      const state = await billingState(client, job.account_id, periodStart);
      await queueBillingDeliveries(client, state);
    }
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
    // Same final guard as the account purge: completion is recorded in this
    // transaction, conditional on the exact claimed lease still being live
    // now — the billing work above can outlive the lease taken at the top.
    // Zero rows rolls back the whole metadata cascade. processJob sees the
    // already-completed row and accepts it. The job row is already locked
    // here, so cursor cleanup keeps the deletion_jobs -> deletion_s3_progress
    // order.
    const completed = await client.query(
      `UPDATE deletion_jobs SET completed_at=now(), lease_until=NULL, last_error=NULL
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp()
        RETURNING id`,
      [job.id, job.lease_until],
    );
    if (!completed.rowCount) throw new Error('Deletion claim expired.');
    await client.query('DELETE FROM deletion_s3_progress WHERE job_id=$1', [job.id]);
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
    const objectsEmpty = await purgePrefix(store, `objects/${targetId}/`, guard, targetId, job);
    await renewClaim(job);
    const stagingEmpty = await purgePrefix(store, `staging/${targetId}/`, guard, targetId, job);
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
    // The window is generated on explicit UTC month bounds — session
    // timezone must never shift which periods get billed.
    const windowMonths = await billingWindowMonths(client, new Date(account.rows[0]!.deleting_at!));
    const periodStarts = [
      undefined,
      ...windowMonths,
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
  const objectsEmpty = await purgePrefix(store, `objects/${targetId}/`, guard, targetId, job);
  await renewClaim(job);
  const stagingEmpty = await purgePrefix(store, `staging/${targetId}/`, guard, targetId, job);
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
    // Explicit UTC bounds, same as the marker transaction.
    const windowMonths = await billingWindowMonths(client, new Date(locked.rows[0]!.deleting_at!));
    for (const periodStart of [
      undefined,
      ...windowMonths,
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
    // (lease cleared) as done rather than failing the claim check. The update
    // is conditional on the exact claimed lease still being live at the moment
    // completion is recorded — the billing/receipt work above can outlive the
    // lease, and a worker that lost the claim must roll back the whole cascade
    // rather than commit a completion it no longer owns.
    const completed = await client.query(
      `UPDATE deletion_jobs SET completed_at=now(), lease_until=NULL, last_error=NULL
        WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
          AND lease_until > clock_timestamp()
        RETURNING id`,
      [job.id, job.lease_until],
    );
    if (!completed.rowCount) throw new Error('Deletion claim expired.');
    // The purge's logical pass is complete: clear its whole progress group —
    // finished markers, plus stragglers such as a foreign prefix that stopped
    // being derived mid-purge — atomically with completion under the exact
    // live claim, so the first sweep scans from the head. If this transaction
    // rolls back (or returns false above for pending reports) the finished
    // markers survive and the retry skips those prefixes. This runs after the job-row lock so
    // every transaction touches deletion_jobs before deletion_s3_progress —
    // the same order the cursor transactions use.
    await client.query('DELETE FROM deletion_s3_progress WHERE job_id=$1', [job.id]);
    return true;
  });
  return accountRemoved;
}

async function processJob(job: DeletionJob, adapters: Adapters) {
  const store = adapters.objectStore ?? storageClient();
  const done =
    job.kind === 'drive' ? await purgeDrive(store, job) : await purgeAccount(store, job, adapters);
  if (done) {
    // Progress rows go in the same transaction as the completion, so a sweep
    // that claims the freshly completed job cannot have its new cursor
    // deleted by this worker afterwards.
    const completed = await withTransaction(async (client) => {
      const row = await client.query(
        `UPDATE deletion_jobs SET completed_at=now(),lease_until=NULL,last_error=NULL
          WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NULL
            AND lease_until > clock_timestamp()
          RETURNING id`,
        [job.id, job.lease_until],
      );
      if (row.rowCount)
        await client.query('DELETE FROM deletion_s3_progress WHERE job_id=$1', [job.id]);
      return row.rowCount;
    });
    if (!completed) {
      // Account purges and drive purges that removed the drive row record
      // completion inside their final transaction, which also clears the
      // lease — the row is already done. Verify rather than fail so a
      // committed deletion is not reported as a lost claim.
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
  // late-arriving objects, anchored at irreversible_started_at — the moment
  // object deletion became unavoidable — not at completed_at. A completed job
  // stays eligible until a clean sweep that began at or after that cutoff: a
  // clean sweep stamps last_swept_at and clean_sweep_started_at with the
  // start of its scan (resumed cursors and prefixes finished by earlier
  // claims included), so a scan begun before the cutoff cannot be the final
  // one and keeps the job selectable even with last_error cleared. Once a
  // clean scan that started past the cutoff is recorded the job is terminal
  // and drops out. A completed job whose sweep last came back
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
  // irreversible_started_at is NULL only for jobs completed before the
  // checkpoint existed; those fall back to completed_at, preserving the
  // original 24-hours-after-completion tail.
  //
  // Terminal evidence is the START of the last clean sweep's scan:
  // clean_sweep_started_at for sweeps recorded by this code. Older releases
  // stamped last_swept_at with the clean sweep's finish time, which can land
  // after the cutoff for a scan begun before it, so for those rows
  // (clean_sweep_started_at NULL) the bound is last_attempt_at — the claim
  // that ran that clean sweep — and only when it is not after last_swept_at.
  // A later last_attempt_at means some other claim ran after the clean sweep
  // and the sweep's own start is unknown; a NULL one has no evidence at all.
  // Either way the job stays eligible for one more head-to-tail sweep. No
  // backfill: the old rows are read conservatively in place.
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
          AND (kind IN ('account', 'drive')
               AND (last_swept_at IS NULL
                    OR last_error = 'Deletion cleanup is retryable.'
                    OR (COALESCE(clean_sweep_started_at,
                                 CASE WHEN last_attempt_at <= last_swept_at
                                      THEN last_attempt_at END)
                        >= COALESCE(irreversible_started_at, completed_at)
                           + interval '24 hours') IS NOT TRUE))
        ORDER BY last_attempt_at NULLS FIRST, requested_at, id
        FOR UPDATE SKIP LOCKED LIMIT 2
     )
     UPDATE deletion_jobs SET lease_until=clock_timestamp()+interval '10 minutes',
         last_attempt_at=clock_timestamp(),
         last_error=CASE WHEN completed_at IS NOT NULL
                         THEN 'Deletion cleanup is retryable.' ELSE last_error END
      WHERE id IN (SELECT id FROM active_jobs UNION ALL SELECT id FROM sweep_jobs)
     RETURNING id, kind, target_id, account_id, lease_until::text AS lease_until,
         requested_at, completed_at`,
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
            (await purgePrefix(store, prefix, () => assertSweepClaim(job), job.account_id, job)) &&
            empty;
        }
        if (empty) {
          // Every prefix of this logical pass is finished. A clean result only
          // covers objects present when its scan began: a resumed cursor or a
          // prefix finished by an earlier claim is dated by its row's
          // scan_started_at, a scan started now by this claim's last_attempt_at
          // (set by the claim, untouched until here; LEAST ignores a NULL
          // subquery). Stamp that start — never the finish time — so a scan
          // begun before the 24-hour cutoff can never be the final one, and
          // clear the group in the same transaction under the exact live
          // claim. The UPDATE locks the job row before the progress rows are
          // touched, the same order every cursor write uses. Account and drive
          // completion drop every progress row, so any row here belongs to
          // this job's own sweeps.
          await withTransaction(async (client) => {
            const stamped = await client.query(
              `UPDATE deletion_jobs
                  SET last_swept_at=LEAST(last_attempt_at,
                        (SELECT min(p.scan_started_at) FROM deletion_s3_progress p
                          WHERE p.job_id=deletion_jobs.id)),
                      clean_sweep_started_at=LEAST(last_attempt_at,
                        (SELECT min(p.scan_started_at) FROM deletion_s3_progress p
                          WHERE p.job_id=deletion_jobs.id)),
                      lease_until=NULL,last_error=NULL
                WHERE id=$1 AND lease_until=$2::timestamptz AND completed_at IS NOT NULL
                  AND lease_until > clock_timestamp()
                RETURNING id`,
              [job.id, job.lease_until],
            );
            if (!stamped.rowCount) throw new Error('Deletion claim expired.');
            await client.query('DELETE FROM deletion_s3_progress WHERE job_id=$1', [job.id]);
          });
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
