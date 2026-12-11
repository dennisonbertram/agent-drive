import { getPool, withTransaction } from '../db/client';
import { deleteObject } from './storage';
import { deleteSpentLegacyKeys } from './oauth';

type ExpiredIntent = { id: string; staging_key: string };

export async function cleanupExpiredUploads(limit = 25, accountId?: string) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('Cleanup limit must be an integer between 1 and 100.');
  }

  return withTransaction(async (client) => {
    const params: unknown[] = [];
    const accountClause = accountId ? ` AND account_id = $${params.push(accountId)}` : '';
    params.push(limit);
    const expired = await client.query(
      `SELECT id, staging_key FROM upload_intents
        WHERE expires_at < now() - interval '60 seconds'${accountClause}
        ORDER BY expires_at, id
        LIMIT $${params.length}
        FOR UPDATE SKIP LOCKED`,
      params,
    );

    for (const intent of expired.rows as ExpiredIntent[]) {
      if (!intent.staging_key.startsWith('staging/')) {
        throw new Error('Refusing to remove a non-staging object.');
      }
      await deleteObject(intent.staging_key);
      const removed = await client.query(
        'DELETE FROM upload_intents WHERE id = $1 AND staging_key = $2 RETURNING id',
        [intent.id, intent.staging_key],
      );
      if (removed.rowCount !== 1) throw new Error('Expired upload intent changed during cleanup.');
    }
    return expired.rows.length;
  });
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
