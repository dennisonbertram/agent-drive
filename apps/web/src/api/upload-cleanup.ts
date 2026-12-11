import type { QueryResult, QueryResultRow } from 'pg';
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
// Each page walks one limiter namespace in primary-key order from a keyset
// cursor — a bounded index range scan, never a full-table scan or sort —
// locks its candidates FOR UPDATE SKIP LOCKED, and rechecks expiry in the
// DELETE, so a concurrent window renewal can never be erased: a row
// mid-renewal is skipped, and a row whose window was already refreshed fails
// the recheck. Fresh buckets consume page slots just like stale ones, so a
// durable cursor — not a restart-at-head scan — is what keeps a run of
// permanently-active keys from starving stale keys behind them: the cursor
// advances over fresh and stale rows alike and wraps at the namespace end.
//
// Each namespace is bounded on both sides so a page is a genuine range scan
// of the prefix alone: [prefix, successor). The successor increments the
// last letter of the namespace stem rather than the ':' byte — under
// collations that give punctuation only a variable weight, 'oauth-token;'
// would sort by its alphanumeric tail and could hide 'oauth-token:z…' rows,
// while 'oauth-tokeo' is decided by 'n' < 'o' at a primary-weighted position
// before any suffix is consulted, so it bounds the namespace under both
// bytewise and alphabetic-primary orderings. LIKE stays as the exact
// membership guard for the handful of near-miss keys inside the range.
const PARTNER_CLEANUP_PREFIXES = [
  { prefix: 'oauth-token:', successor: 'oauth-tokeo' },
  { prefix: 'webhook:', successor: 'webhool' },
] as const;

type PartnerRateLimitPage = {
  removed: number;
  scanned: number;
  lastPartner: string | null;
};

type Queryable = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
};

// One bounded page of a limiter namespace: the next `limit` partner keys in
// primary-key order after `after` inside [prefix, successor), locked SKIP
// LOCKED, expired buckets deleted under the same recheck. `scanned` counts
// matching rows returned — keys outside the namespace the range scan passes
// over never consume page slots — and `lastPartner` is the keyset cursor for
// the following page, whether or not its row was deleted.
async function partnerRateLimitPage(
  client: Queryable,
  prefix: string,
  successor: string,
  after: string,
  limit: number,
) {
  const result = await client.query<PartnerRateLimitPage>(
    `WITH candidates AS (
       SELECT partner FROM partner_rate_limits
        WHERE partner >= $2 AND partner < $3 AND partner LIKE $1 AND partner > $4
        ORDER BY partner
        LIMIT $5
        FOR UPDATE SKIP LOCKED
     ), swept AS (
       DELETE FROM partner_rate_limits prl
        USING candidates c
        WHERE prl.partner = c.partner
          AND prl.window_start < now() - interval '1 hour'
        RETURNING prl.partner
     )
     SELECT count(*)::int AS removed,
            (SELECT count(*)::int FROM candidates) AS scanned,
            (SELECT partner FROM candidates ORDER BY partner DESC LIMIT 1) AS "lastPartner"
       FROM swept`,
    [`${prefix}%`, prefix, successor, after, limit],
  );
  return result.rows[0]!;
}

export async function cleanupPartnerRateLimits(limit = 100) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new RangeError('Cleanup limit must be an integer between 1 and 1000.');
  }
  let removed = 0;
  for (const { prefix, successor } of PARTNER_CLEANUP_PREFIXES) {
    removed += (await partnerRateLimitPage(getPool(), prefix, successor, prefix, limit)).removed;
  }
  return removed;
}

// Bound the work one maintenance invocation can do: batchSize caps rows per
// page and this caps pages per namespace per call, so a large backlog is
// drained over successive cron runs instead of holding the worker
// indefinitely.
const PARTNER_RATE_LIMIT_MAX_BATCHES = 10;

// One namespace pass inside a single transaction: the cursor row is created
// lazily, locked FOR UPDATE for the whole pass (serializing concurrent
// cleaners so the second resumes where the first committed rather than
// rescanning the same range), advanced past every scanned key — stale or
// fresh — and persisted with the deletes atomically, so a crash rolls the
// pass back and the next invocation simply rescans. A short page means the
// exclusive successor bound was reached: the first one wraps the scan back
// to the namespace head within the same invocation's page budget, the second
// means a full cycle completed and the durable position resets to the head.
async function cleanupPartnerNamespace(
  prefix: string,
  successor: string,
  batchSize: number,
  maxBatches: number,
) {
  return withTransaction(async (client) => {
    await client.query(
      `INSERT INTO partner_rate_limit_cleanup_cursors (namespace, cursor)
       VALUES ($1, $1)
       ON CONFLICT (namespace) DO NOTHING`,
      [prefix],
    );
    const cursor = await client.query<{ cursor: string }>(
      `SELECT cursor FROM partner_rate_limit_cleanup_cursors
        WHERE namespace = $1
        FOR UPDATE`,
      [prefix],
    );
    let after = cursor.rows[0]!.cursor;
    // A cursor outside the namespace bounds (hand-edited or left by an older
    // namespace layout) restarts at the head; it can never skip the range.
    if (after < prefix || after >= successor) after = prefix;

    let removed = 0;
    let wrapped = false;
    let cycleComplete = false;
    for (let batch = 0; batch < maxBatches && !cycleComplete; batch += 1) {
      const page = await partnerRateLimitPage(client, prefix, successor, after, batchSize);
      removed += page.removed;
      if (page.lastPartner !== null) after = page.lastPartner;
      if (page.scanned < batchSize) {
        if (wrapped) cycleComplete = true;
        else {
          wrapped = true;
          after = prefix;
        }
      }
    }
    const nextCursor = cycleComplete ? prefix : after;
    await client.query(
      `UPDATE partner_rate_limit_cleanup_cursors
          SET cursor = $2, updated_at = now()
        WHERE namespace = $1`,
      [prefix, nextCursor],
    );
    return removed;
  });
}

export async function cleanupAllPartnerRateLimits(
  batchSize = 100,
  maxBatches = PARTNER_RATE_LIMIT_MAX_BATCHES,
) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError('Cleanup limit must be an integer between 1 and 1000.');
  }
  let total = 0;
  for (const { prefix, successor } of PARTNER_CLEANUP_PREFIXES) {
    total += await cleanupPartnerNamespace(prefix, successor, batchSize, maxBatches);
  }
  return total;
}
