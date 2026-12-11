import { getPool } from '../db/client';

/**
 * One-minute fixed window in partner_rate_limits, anchored at the first request
 * (no minute-boundary burst). Returns 0 when the request is admitted, otherwise
 * the seconds until the window resets.
 *
 * A key that is already over its limit in a live window is answered from a
 * plain read: the INSERT selects no row, so a flood of rejected requests takes
 * no row lock and writes nothing. Counts are capped at limit + 1. Expired
 * buckets are reclaimed by cron (cleanupPartnerRateLimits), never on this path.
 */
export async function hitRateWindow(partner: string, limit: number) {
  const { rows } = await getPool().query<{ requests: number; retry_after: number }>(
    `WITH blocked AS (
       SELECT requests, window_start FROM partner_rate_limits
        WHERE partner = $1::text AND requests > $2::int
          AND window_start > now() - interval '1 minute'
     ), hit AS (
       INSERT INTO partner_rate_limits (partner, window_start, requests)
       SELECT $1::text, now(), 1 WHERE NOT EXISTS (SELECT 1 FROM blocked)
       ON CONFLICT (partner) DO UPDATE SET
         window_start = CASE
           WHEN partner_rate_limits.window_start <= now() - interval '1 minute' THEN now()
           ELSE partner_rate_limits.window_start END,
         requests = CASE
           WHEN partner_rate_limits.window_start <= now() - interval '1 minute' THEN 1
           ELSE LEAST(partner_rate_limits.requests + 1, $2::int + 1) END
       RETURNING requests, window_start
     )
     SELECT requests,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int
              AS retry_after
       FROM (SELECT requests, window_start FROM hit
             UNION ALL SELECT requests, window_start FROM blocked) w`,
    [partner, limit],
  );
  const row = rows[0]!;
  return row.requests > limit ? row.retry_after : 0;
}
