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

// partner_rate_limits hygiene for the per-IP token limiter and the per-token
// webhook burst limiter. It lives here — bounded maintenance off the request
// path — rather than inside those request handlers: an expired-bucket scan on
// every public call is table-size work on a hot path, and partner_rate_limits
// is written on every limited request so a blocking index is not an option.
// Each batch locks its candidates FOR UPDATE SKIP LOCKED and rechecks expiry
// in the DELETE, so a concurrent window renewal can never be erased: a row
// mid-renewal is skipped, and a row whose window was already refreshed fails
// the recheck.
export async function cleanupPartnerRateLimits(limit = 100) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new RangeError('Cleanup limit must be an integer between 1 and 1000.');
  }
  const result = await getPool().query<{ removed: number }>(
    `WITH candidates AS (
       SELECT partner FROM partner_rate_limits
        WHERE (partner LIKE 'oauth-token:%' OR partner LIKE 'webhook:%')
          AND window_start < now() - interval '1 hour'
        ORDER BY window_start
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     ), swept AS (
       DELETE FROM partner_rate_limits prl
        USING candidates c
        WHERE prl.partner = c.partner
          AND prl.window_start < now() - interval '1 hour'
        RETURNING prl.partner
     )
     SELECT count(*)::int AS removed FROM swept`,
    [limit],
  );
  return result.rows[0]!.removed;
}

// Bound the work one maintenance invocation can do: batchSize caps rows per
// statement and this caps batches per call, so a large backlog is drained over
// successive cron runs instead of holding the worker indefinitely. The
// SKIP LOCKED candidate scan means a locked or renewed row simply ends the
// pass early — the next invocation resumes where this one stopped.
const PARTNER_RATE_LIMIT_MAX_BATCHES = 10;

export async function cleanupAllPartnerRateLimits(
  batchSize = 100,
  maxBatches = PARTNER_RATE_LIMIT_MAX_BATCHES,
) {
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const cleaned = await cleanupPartnerRateLimits(batchSize);
    total += cleaned;
    if (cleaned < batchSize) return total;
  }
  return total;
}
