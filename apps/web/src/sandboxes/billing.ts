import type { PoolClient } from 'pg';
import { PLANS } from '../billing/policy';
import { periodMonth, sandboxOverageCents } from './policy';

// Sandbox overage is part of an account's monthly quote (billing/ledger.ts). The ledger queues the
// difference between that quote and what billing_meter_reports already holds for the month, so
// sandboxes share its idempotency, spend cap, alerts and Stripe delivery. They must not write meter
// reports themselves: the ledger would take those cents off the account's other overage.

type Queryable = Pick<PoolClient, 'query'>;

/** One account's sandbox time in the UTC month that contains `at`. */
export async function sandboxMonth(client: Queryable, accountId: string, at = new Date()) {
  const { rows } = await client.query<{ recorded: string; live: string; billed: string }>(
    `SELECT COALESCE(sum(billable_seconds), 0)::text AS recorded,
            COALESCE(sum(billable_seconds + CASE WHEN ended_at IS NULL
              THEN GREATEST(0, floor(extract(epoch FROM now() - checkpointed_at))) ELSE 0 END), 0)::text AS live,
            COALESCE(sum(billed_cents), 0)::text AS billed
       FROM sandbox_usage_events WHERE account_id = $1 AND period_month = $2`,
    [accountId, periodMonth(at)],
  );
  return {
    /** Confirmed by a daemon report, so time after a crash is never billed. */
    recordedSeconds: Number(rows[0]!.recorded),
    /** Also counts running sandboxes up to now. */
    liveSeconds: Number(rows[0]!.live),
    billedCents: Number(rows[0]!.billed),
  };
}

/**
 * What a month of sandbox time costs beyond the plan. The allowance is that of the highest plan
 * paid for this month, which `baseCents` records. Never less than what was already billed: a later
 * upgrade raises the allowance but returns no charge.
 */
export function sandboxMonthCents(
  month: { seconds: number; billedCents: number },
  baseCents: number,
  centsPerHour?: number,
): bigint {
  const plan =
    baseCents >= PLANS.team.baseCents
      ? 'team'
      : baseCents >= PLANS.developer.baseCents
        ? 'developer'
        : null;
  const owed = plan ? sandboxOverageCents(plan, month.seconds, centsPerHour) : 0;
  return BigInt(Math.max(owed, month.billedCents));
}

/** Marks a month as billed up to `cents`, on its latest row. Repeating it changes nothing. */
export async function recordSandboxBilled(
  client: Queryable,
  accountId: string,
  at: Date,
  cents: bigint,
) {
  await client.query(
    `WITH month AS (
       SELECT id, sum(billed_cents) OVER () AS billed, row_number() OVER (ORDER BY started_at DESC, id) AS n
         FROM sandbox_usage_events WHERE account_id = $1 AND period_month = $2)
     UPDATE sandbox_usage_events u
        SET billed_cents = u.billed_cents + ($3::bigint - month.billed)::int, stripe_reported_at = now()
       FROM month WHERE u.id = month.id AND month.n = 1 AND month.billed < $3::bigint`,
    [accountId, periodMonth(at), cents.toString()],
  );
}
