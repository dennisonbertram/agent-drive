import { randomUUID } from 'node:crypto';
import { getPool, withTransaction } from '../db/client';
import { abortMultipartUploads, deleteObject } from './storage';
import { deleteSpentLegacyKeys } from './oauth';

type ExpiredIntent = { id: string; staging_key: string; stop_retrying_abort: boolean };

export type CleanupExpiredUploadsOptions = {
  deleteObject?: (key: string) => Promise<void>;
  abortMultipartUploads?: (key: string) => Promise<unknown>;
  warn?: (message: string) => void;
  leaseSeconds?: number;
};

/**
 * S3 upload-cleanup state machine (no DB transaction held across S3 I/O):
 * 1. Claim tx: select expired intents with FOR UPDATE SKIP LOCKED where cleanup_lease_until is
 *    NULL or expired, stamp cleanup_lease_owner + cleanup_lease_until, and commit immediately.
 * 2. External S3 delete outside tx: verify staging/ prefix and still-owned lease, abort any
 *    unfinished multipart upload on the staging key, then call deleteObject (idempotent in S3).
 *    If the abort fails, keep the intent (its staging key is the only record of the upload) and
 *    push its lease out an hour so other intents are not starved; a week past expiry, give up
 *    and leave the parts to the bucket's AbortIncompleteMultipartUpload lifecycle rule. On
 *    delete failure, release the lease under the owner fence.
 * 3. Fenced completion: DELETE only if id, staging_key, cleanup_lease_owner, and live
 *    cleanup_lease_until all still match. Lease expiry makes worker crashes retryable.
 */
export async function cleanupExpiredUploads(
  limit = 25,
  accountId?: string,
  options: CleanupExpiredUploadsOptions = {},
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('Cleanup limit must be an integer between 1 and 100.');
  }
  const leaseSeconds = options.leaseSeconds ?? 300;
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
    throw new RangeError('Cleanup leaseSeconds must be an integer between 1 and 3600.');
  }
  const removeObject = options.deleteObject ?? deleteObject;
  const abortUploads = options.abortMultipartUploads ?? abortMultipartUploads;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const leaseOwner = randomUUID();

  const claimed = await withTransaction(async (client) => {
    const params: unknown[] = [leaseOwner, leaseSeconds];
    const accountClause = accountId ? ` AND account_id = $${params.push(accountId)}` : '';
    params.push(limit);
    const result = await client.query<ExpiredIntent>(
      `WITH candidates AS (
         SELECT id FROM upload_intents
          WHERE expires_at < now() - interval '60 seconds'
            AND (cleanup_lease_until IS NULL OR cleanup_lease_until <= clock_timestamp())${accountClause}
          ORDER BY expires_at, id
          LIMIT $${params.length}
          FOR UPDATE SKIP LOCKED
       )
       UPDATE upload_intents u
          SET cleanup_lease_owner = $1::uuid,
              cleanup_lease_until = clock_timestamp() + make_interval(secs => $2)
         FROM candidates c
        WHERE u.id = c.id
        RETURNING u.id, u.staging_key,
                  u.expires_at < now() - interval '7 days' AS stop_retrying_abort`,
      params,
    );
    return result.rows;
  });

  let cleaned = 0;
  for (const intent of claimed) {
    if (!intent.staging_key.startsWith('staging/')) {
      await getPool().query(
        `UPDATE upload_intents
            SET cleanup_lease_owner = NULL, cleanup_lease_until = NULL
          WHERE id = $1 AND cleanup_lease_owner = $2::uuid`,
        [intent.id, leaseOwner],
      );
      throw new Error('Refusing to remove a non-staging object.');
    }
    const stillOwned = await getPool().query(
      `SELECT 1 FROM upload_intents
        WHERE id = $1 AND staging_key = $2
          AND cleanup_lease_owner = $3::uuid
          AND cleanup_lease_until > clock_timestamp()`,
      [intent.id, intent.staging_key, leaseOwner],
    );
    if (!stillOwned.rowCount) continue;

    // An abandoned multipart upload keeps its parts billed until aborted.
    try {
      await abortUploads(intent.staging_key);
    } catch {
      if (!intent.stop_retrying_abort) {
        await getPool().query(
          `UPDATE upload_intents
              SET cleanup_lease_until = clock_timestamp() + interval '1 hour'
            WHERE id = $1 AND cleanup_lease_owner = $2::uuid`,
          [intent.id, leaseOwner],
        );
        warn('Could not abort a multipart upload for an expired intent; retrying in an hour.');
        continue;
      }
      warn('Gave up aborting a week-old multipart upload; the bucket lifecycle rule will.');
    }
    try {
      await removeObject(intent.staging_key);
    } catch (error) {
      await getPool().query(
        `UPDATE upload_intents
            SET cleanup_lease_owner = NULL, cleanup_lease_until = NULL
          WHERE id = $1 AND cleanup_lease_owner = $2::uuid`,
        [intent.id, leaseOwner],
      );
      throw error;
    }

    const removed = await getPool().query(
      `DELETE FROM upload_intents
        WHERE id = $1 AND staging_key = $2
          AND cleanup_lease_owner = $3::uuid
          AND cleanup_lease_until > clock_timestamp()
        RETURNING id`,
      [intent.id, intent.staging_key, leaseOwner],
    );
    if (removed.rowCount === 1) cleaned += 1;
  }
  return cleaned;
}

export async function cleanupAllExpiredUploads(batchSize = 25) {
  let total = 0;
  while (true) {
    const cleaned = await cleanupExpiredUploads(batchSize);
    total += cleaned;
    if (cleaned < batchSize) return total;
  }
}

const UPLOAD_CLEANUP_INTERVAL_MS = 60_000;
const UPLOAD_CLEANUP_FAILURE_RETRY_MS = 5_000;

type OpportunisticUploadCleanupOptions = {
  run?: () => Promise<number>;
  warn?: (message: string) => void;
  now?: () => number;
};

export function createOpportunisticUploadCleanup(options: OpportunisticUploadCleanupOptions = {}) {
  const run = options.run ?? cleanupExpiredUploads;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const now = options.now ?? (() => Date.now());

  let nextEligibleAt = 0;
  let running = false;
  return async function maybeCleanupExpiredUploads(): Promise<boolean> {
    const startedAt = now();
    if (running || startedAt < nextEligibleAt) return false;
    running = true;
    nextEligibleAt = startedAt + UPLOAD_CLEANUP_INTERVAL_MS;
    try {
      await run();
    } catch {
      nextEligibleAt = now() + UPLOAD_CLEANUP_FAILURE_RETRY_MS;
      warn('Expired upload cleanup failed. A later request will retry.');
    } finally {
      running = false;
    }
    return true;
  };
}

export const maybeCleanupExpiredUploads = createOpportunisticUploadCleanup();

export async function cleanupDeviceAuthorizations() {
  const removed = await getPool().query(
    "DELETE FROM device_authorizations WHERE created_at < now() - interval '24 hours'",
  );
  // Remote MCP authorization codes live 10 minutes; a day keeps replay detection meaningful.
  const codes = await getPool().query(
    "DELETE FROM oauth_codes WHERE created_at < now() - interval '24 hours'",
  );
  // Legacy server-openable drive keys that no connection needs any more (docs/crypto.md).
  const legacy = await deleteSpentLegacyKeys();
  return (removed.rowCount ?? 0) + (codes.rowCount ?? 0) + legacy;
}

// Cron hygiene for the token and webhook limiters' expired partner_rate_limits
// buckets (billing limiter keys are left alone). Candidates are locked SKIP
// LOCKED and expiry is rechecked in the DELETE, so a bucket being renewed is
// never erased. ponytail: filters with a scan of partner_rate_limits (no
// window_start index); the table holds only buckets touched in the last hour
// because each run deletes the rest. Add an index if that stops being small.
export async function cleanupPartnerRateLimits(limit = 1000) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
    throw new RangeError('Cleanup limit must be an integer between 1 and 10000.');
  }
  // MATERIALIZED: an IN (... LIMIT) subquery may be rescanned by the planner and
  // delete more than `limit` rows. Expiry is rechecked on the locked row.
  const removed = await getPool().query(
    `WITH candidates AS MATERIALIZED (
       SELECT partner FROM partner_rate_limits
        WHERE (partner LIKE 'oauth-token:%' OR partner LIKE 'webhook:%')
          AND window_start < now() - interval '1 hour'
        LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     DELETE FROM partner_rate_limits p USING candidates c
      WHERE p.partner = c.partner AND p.window_start < now() - interval '1 hour'`,
    [limit],
  );
  return removed.rowCount ?? 0;
}
