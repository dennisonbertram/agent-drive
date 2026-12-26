import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPool, withTransaction } from '../db/client';
import { ApiError } from '../api/errors';
import {
  accruedOverage,
  billingRates,
  limitExceeded,
  monthBounds,
  paymentRequired,
  planLimits,
  PLANS,
  quoteUsage,
  type PlanName,
  type Usage,
  type Rates,
} from './policy';
import { recordSandboxBilled, sandboxMonth, sandboxMonthCents } from '../sandboxes/billing';
import { sandboxOverageRate } from '../sandboxes/policy';

type BillingAccount = {
  account_id: string;
  plan: PlanName;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string | null;
  stripe_event_created: string;
  stripe_event_id: string | null;
  spend_cap_cents: string | null;
  alert_threshold_cents: string | null;
  alert_email: string | null;
  alert_email_verified_at: Date | null;
  storage_limit_bytes: string | null;
  tier_change_idempotency_key: string | null;
  tier_change_target_plan: 'developer' | 'team' | null;
  tier_change_subscription_id: string | null;
  tier_change_revision: string;
  tier_change_lease_until: Date | null;
  tier_change_created_at: Date | null;
};
type BillingPeriod = {
  account_id: string;
  period_start: Date;
  peak_drives: string;
  peak_storage_bytes: string;
  authorized_egress_bytes: string;
  plan: PlanName;
  baseline_cents: string;
  earned_cents: string;
  base_cents: string;
  /** `sandboxHour` is missing from periods that began before sandboxes were billed. */
  rates: (Record<keyof Rates, string> & { sandboxHour?: string }) | null;
};
const max = (a: bigint, b: bigint) => (a > b ? a : b);
/** A month keeps the sandbox price it started with, across plan changes too. */
const sandboxRate = (rates: BillingPeriod['rates']) =>
  rates?.sandboxHour === undefined ? sandboxOverageRate() : Number(rates.sandboxHour);
const encodeRates = (rates: Rates | null, sandboxHour = sandboxOverageRate()) =>
  rates
    ? JSON.stringify(
        Object.fromEntries(
          Object.entries({ ...rates, sandboxHour }).map(([key, value]) => [key, value.toString()]),
        ),
      )
    : null;
const decodeRates = (rates: BillingPeriod['rates']): Rates | null =>
  rates
    ? {
        drive: BigInt(rates.drive),
        storage: BigInt(rates.storage),
        egress: BigInt(rates.egress),
        operations: BigInt(rates.operations),
      }
    : null;

export async function lockBillingAccount(
  client: PoolClient,
  accountId: string,
  options: { allowDeleting?: boolean } = {},
) {
  const exists = await client.query<{ id: string; deleting_at: Date | null }>(
    'SELECT id, deleting_at FROM accounts WHERE id = $1 FOR UPDATE',
    [accountId],
  );
  if (!exists.rowCount) throw new ApiError('not_found', 'Account not found.');
  if (exists.rows[0]!.deleting_at && !options.allowDeleting)
    throw new ApiError('conflict', 'The account is being deleted.');
  await client.query(
    'INSERT INTO billing_accounts (account_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [accountId],
  );
  const result = await client.query<BillingAccount>(
    'SELECT * FROM billing_accounts WHERE account_id = $1 FOR UPDATE',
    [accountId],
  );
  return result.rows[0]!;
}

export async function billingState(
  client: PoolClient,
  accountId: string,
  periodStart?: Date,
  options: { allowDeleting?: boolean } = {},
) {
  const account = await lockBillingAccount(client, accountId, options);
  const storageLimitBytes =
    account.storage_limit_bytes == null ? null : BigInt(account.storage_limit_bytes);
  const clock = await client.query<{ now: Date }>('SELECT now() AS now');
  const { start, end } = monthBounds(periodStart ?? clock.rows[0]!.now);
  const currentMonth = monthBounds(clock.rows[0]!.now).start.getTime() === start.getTime();
  const current = await client.query<{
    drives: string;
    storage: string;
    operations: string;
    pending_operations: string;
    egress: string;
  }>(
    `SELECT (SELECT count(*) FROM drives WHERE account_id = $1 AND created_at < $3)::text AS drives,
       (SELECT COALESCE(sum(v.ciphertext_size),0) FROM versions v JOIN drives d ON d.id = v.drive_id WHERE d.account_id = $1 AND v.created_at < $3)::text AS storage,
       (SELECT count(*) FROM audit_events WHERE account_id = $1 AND created_at >= $2 AND created_at < $3 AND outcome = 'success' AND action <> 'drive.rename.replay')::text AS operations,
       (SELECT count(*) FROM audit_events WHERE account_id = $1 AND created_at >= $2 AND created_at < $3 AND outcome = 'pending' AND action <> 'drive.rename.replay')::text AS pending_operations,
       (SELECT COALESCE(sum(bytes_sent),0) FROM billing_egress_events WHERE account_id = $1 AND occurred_at >= $2 AND occurred_at < $3)::text AS egress`,
    [accountId, start, end],
  );
  const row = current.rows[0]!;
  const usage: Usage = {
    drives: BigInt(row.drives),
    storageBytes: BigInt(row.storage),
    operations: BigInt(row.operations),
    egressBytes: BigInt(row.egress),
  };
  const period = await client.query<BillingPeriod>(
    `INSERT INTO billing_periods (account_id, period_start, peak_drives, peak_storage_bytes, plan, rates, base_cents)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT (account_id, period_start) DO UPDATE
       SET peak_drives = GREATEST(billing_periods.peak_drives, EXCLUDED.peak_drives),
           peak_storage_bytes = GREATEST(billing_periods.peak_storage_bytes, EXCLUDED.peak_storage_bytes)
     RETURNING *`,
    [
      accountId,
      start,
      usage.drives.toString(),
      usage.storageBytes.toString(),
      account.plan,
      encodeRates(billingRates()),
      PLANS[account.plan].baseCents,
    ],
  );
  let periodRow = period.rows[0]!;
  if (currentMonth && periodRow.plan !== account.plan) {
    const peak = {
      ...usage,
      drives: BigInt(periodRow.peak_drives),
      storageBytes: BigInt(periodRow.peak_storage_bytes),
    };
    const earned = accruedOverage(
      quoteUsage(periodRow.plan, peak, decodeRates(periodRow.rates), storageLimitBytes)
        .overageCents,
      BigInt(periodRow.baseline_cents),
      BigInt(periodRow.earned_cents),
    );
    const rates = billingRates();
    const baseline = quoteUsage(account.plan, peak, rates, storageLimitBytes).overageCents;
    const changed = await client.query<BillingPeriod>(
      `UPDATE billing_periods SET plan = $3, rates = $4::jsonb, earned_cents = $5, baseline_cents = $6,
        base_cents = GREATEST(base_cents,$7) WHERE account_id = $1 AND period_start = $2 RETURNING *`,
      [
        accountId,
        start,
        account.plan,
        encodeRates(rates, sandboxRate(periodRow.rates)),
        earned.toString(),
        baseline.toString(),
        PLANS[account.plan].baseCents,
      ],
    );
    periodRow = changed.rows[0]!;
  }
  const month = await sandboxMonth(client, accountId, start);
  const sandboxCents = (seconds: number) =>
    sandboxMonthCents(
      { seconds, billedCents: month.billedCents },
      Number(periodRow.base_cents),
      sandboxRate(periodRow.rates),
    );
  return {
    account: { ...account, plan: periodRow.plan },
    period: periodRow,
    current: usage,
    pendingOperations: BigInt(row.pending_operations),
    /** Sandbox overage: recorded time is billed, live time also gates starting a sandbox. */
    sandbox: {
      cents: sandboxCents(month.recordedSeconds),
      liveCents: sandboxCents(month.liveSeconds),
    },
    start,
    end,
    rates: decodeRates(periodRow.rates),
    storageLimitBytes,
  };
}
export type BillingState = Awaited<ReturnType<typeof billingState>>;

function peakUsage(state: BillingState): Usage {
  return {
    ...state.current,
    drives: BigInt(state.period.peak_drives),
    storageBytes: BigInt(state.period.peak_storage_bytes),
  };
}

export function quoteState(state: BillingState, usage = peakUsage(state)) {
  const quote = quoteUsage(state.account.plan, usage, state.rates, state.storageLimitBytes);
  const overageCents =
    accruedOverage(
      quote.overageCents,
      BigInt(state.period.baseline_cents),
      BigInt(state.period.earned_cents),
    ) + state.sandbox.cents;
  return { ...quote, overageCents, totalCents: BigInt(state.period.base_cents) + overageCents };
}

/**
 * True for an upload by a sandbox that is stopping, during the 3 minutes it has to flush. Reaching
 * the spend cap is what stops it, so the cap must not also discard its last files. A reservation
 * does not say whose it is; it stores nothing, and the commit checks the key that made it.
 */
async function sandboxFlush(
  client: PoolClient,
  accountId: string,
  options: { excludeIntentId?: string; reserveOnly?: boolean },
) {
  if (!options.excludeIntentId && !options.reserveOnly) return false;
  const { rowCount } = await client.query(
    `SELECT 1 FROM sandboxes s
      WHERE s.account_id = $1 AND s.status = 'stopping'
        AND s.last_active_at > now() - interval '3 minutes'
        AND ($2::uuid IS NULL
             OR s.api_key_id = (SELECT u.api_key_id FROM upload_intents u WHERE u.id = $2::uuid))
      LIMIT 1`,
    [accountId, options.excludeIntentId ?? null],
  );
  return !!rowCount;
}

// Call while holding the account lock, before any intent/drive/file locks; the caller's
// transaction must also contain the mutation so concurrent drives cannot overspend.
export async function enforceWriteBudget(
  client: PoolClient,
  accountId: string,
  options: {
    bytes?: bigint;
    drives?: bigint;
    excludeIntentId?: string;
    reserveOnly?: boolean;
  } = {},
) {
  const state = await billingState(client, accountId);
  const pending = await client.query<{ bytes: string }>(
    `SELECT COALESCE(sum(ciphertext_size),0)::text AS bytes FROM upload_intents
     WHERE account_id = $1 AND committed_version_id IS NULL AND expires_at > now()
       AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [accountId, options.excludeIntentId ?? null],
  );
  const stored = state.current.storageBytes + (options.bytes ?? 0n);
  const projected: Usage = {
    drives: max(BigInt(state.period.peak_drives), state.current.drives + (options.drives ?? 0n)),
    storageBytes: max(
      BigInt(state.period.peak_storage_bytes),
      stored + BigInt(pending.rows[0]!.bytes),
    ),
    operations: state.current.operations + max(1n, state.pendingOperations),
    egressBytes: state.current.egressBytes,
  };
  const rates = state.rates;
  const quote = quoteState(state, projected);
  // Drives being deleted no longer count toward the allowance (peak billing is unchanged).
  const activeDrives = BigInt(
    (
      await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM drives WHERE account_id = $1 AND deleting_at IS NULL',
        [accountId],
      )
    ).rows[0]!.n,
  );
  const allowanceUsage = {
    ...projected,
    drives: activeDrives + (options.drives ?? 0n),
    storageBytes: stored + BigInt(pending.rows[0]!.bytes),
  };
  if (
    quoteUsage(state.account.plan, allowanceUsage, rates, state.storageLimitBytes).overLimit &&
    (state.account.plan === 'free' || !rates)
  ) {
    const { limit, message } = limitExceeded(
      state.account.plan,
      allowanceUsage,
      { drives: activeDrives, storageBytes: state.current.storageBytes },
      state.end,
      undefined,
      state.storageLimitBytes,
    );
    paymentRequired(message, limit);
  }
  if (
    state.account.subscription_status &&
    !['active', 'trialing', 'canceled', 'incomplete_expired'].includes(
      state.account.subscription_status,
    )
  ) {
    paymentRequired('Your subscription needs attention before new writes can be accepted.');
  }
  if (
    state.account.plan !== 'free' &&
    !['active', 'trialing'].includes(state.account.subscription_status ?? '')
  ) {
    paymentRequired('Your subscription needs attention before new writes can be accepted.');
  }
  // The quote bills recorded sandbox time; time since the last checkpoint counts here too.
  const liveCents = state.sandbox.liveCents - state.sandbox.cents;
  if (
    state.account.spend_cap_cents !== null &&
    (quoteState(state).totalCents + liveCents >= BigInt(state.account.spend_cap_cents) ||
      quote.totalCents + liveCents > BigInt(state.account.spend_cap_cents)) &&
    !(await sandboxFlush(client, accountId, options))
  ) {
    paymentRequired(
      'Your monthly write spend cap has been reached. Existing files remain readable.',
    );
  }
  if (!options.reserveOnly) {
    await client.query(
      `UPDATE billing_periods SET peak_drives = GREATEST(peak_drives,$3), peak_storage_bytes = GREATEST(peak_storage_bytes,$4)
       WHERE account_id = $1 AND period_start = $2`,
      [accountId, state.start, projected.drives.toString(), stored.toString()],
    );
  }
  return state;
}

export async function authorizeDownload(
  accountId: string,
  bytes: bigint,
  sign: () => Promise<string>,
) {
  return withTransaction(async (client) => {
    const state = await billingState(client, accountId);
    const authorized = BigInt(state.period.authorized_egress_bytes) + bytes;
    if (
      authorized > PLANS[state.account.plan].egressBytes &&
      (state.account.plan === 'free' ||
        !state.rates ||
        !['active', 'trialing'].includes(state.account.subscription_status ?? ''))
    ) {
      const { limit, message } = limitExceeded(
        state.account.plan,
        { ...state.current, drives: 0n },
        state.current,
        state.end,
        'downloads',
        state.storageLimitBytes,
      );
      paymentRequired(message, limit);
    }
    const url = await sign();
    await client.query(
      'UPDATE billing_periods SET authorized_egress_bytes = $3 WHERE account_id = $1 AND period_start = $2',
      [accountId, state.start, authorized.toString()],
    );
    return url;
  });
}

export async function enforceOperationBudget(client: PoolClient, accountId: string) {
  const state = await billingState(client, accountId);
  if (
    state.current.operations + state.pendingOperations >= PLANS[state.account.plan].operations &&
    (state.account.plan === 'free' ||
      !state.rates ||
      !['active', 'trialing'].includes(state.account.subscription_status ?? ''))
  ) {
    const { limit, message } = limitExceeded(
      state.account.plan,
      state.current,
      state.current,
      state.end,
      'operations',
      state.storageLimitBytes,
    );
    paymentRequired(message, limit);
  }
}

function requestLimitPerMinute(raw: string | undefined, message: string) {
  const value = raw ?? '600';
  if (!/^\d{1,5}$/u.test(value) || Number(value) < 1 || Number(value) > 10000) {
    throw new ApiError('internal_error', message);
  }
  return Number(value);
}

export async function enforceKeyRateLimit(keyId: string | null) {
  if (!keyId) return;
  const limit = requestLimitPerMinute(
    process.env.API_KEY_REQUESTS_PER_MINUTE,
    'The API rate limit is not configured correctly.',
  );
  const result = await getPool().query<{ requests: number; retry_after: number }>(
    `INSERT INTO api_key_rate_limits (api_key_id, window_start, requests)
       VALUES ($1, date_trunc('minute',now()), 1)
     ON CONFLICT (api_key_id) DO UPDATE SET
       window_start = GREATEST(api_key_rate_limits.window_start, date_trunc('minute',now())),
       requests = CASE WHEN api_key_rate_limits.window_start >= date_trunc('minute',now())
         THEN LEAST(api_key_rate_limits.requests + 1,10001) ELSE 1 END
     RETURNING requests, GREATEST(1,CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int AS retry_after`,
    [keyId],
  );
  if (result.rows[0]!.requests > limit) {
    throw new ApiError(
      'rate_limited',
      'This API key has reached its request limit. Retry shortly.',
      429,
      { retryAfter: result.rows[0]!.retry_after },
    );
  }
}

export async function enforceConsoleRateLimit(accountId: string) {
  const limit = requestLimitPerMinute(
    process.env.CONSOLE_REQUESTS_PER_MINUTE,
    'The console rate limit is not configured correctly.',
  );
  const result = await getPool().query<{ requests: number; retry_after: number }>(
    `INSERT INTO console_rate_limits (account_id, window_start, requests)
       VALUES ($1, date_trunc('minute',now()), 1)
     ON CONFLICT (account_id) DO UPDATE SET
       window_start = GREATEST(console_rate_limits.window_start, date_trunc('minute',now())),
       requests = CASE WHEN console_rate_limits.window_start >= date_trunc('minute',now())
         THEN LEAST(console_rate_limits.requests + 1,10001) ELSE 1 END
     RETURNING requests, GREATEST(1,CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int AS retry_after`,
    [accountId],
  );
  if (result.rows[0]!.requests > limit) {
    throw new ApiError(
      'rate_limited',
      'This console session has reached its request limit. Retry shortly.',
      429,
      { retryAfter: result.rows[0]!.retry_after },
    );
  }
}

export async function enforcePartnerRateLimit(partner: string) {
  const limit = requestLimitPerMinute(
    process.env.PARTNER_REQUESTS_PER_MINUTE,
    'The partner rate limit is not configured correctly.',
  );
  const result = await getPool().query<{ requests: number; retry_after: number }>(
    `INSERT INTO partner_rate_limits (partner, window_start, requests)
       VALUES ($1, date_trunc('minute',now()), 1)
     ON CONFLICT (partner) DO UPDATE SET
       window_start = GREATEST(partner_rate_limits.window_start, date_trunc('minute',now())),
       requests = CASE WHEN partner_rate_limits.window_start >= date_trunc('minute',now())
         THEN LEAST(partner_rate_limits.requests + 1,10001) ELSE 1 END
     RETURNING requests, GREATEST(1,CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int AS retry_after`,
    [partner],
  );
  if (result.rows[0]!.requests > limit) {
    throw new ApiError(
      'rate_limited',
      'This partner has reached its request limit. Retry shortly.',
      429,
      { retryAfter: result.rows[0]!.retry_after },
    );
  }
}

/**
 * Per-login limit for the /claim API, which runs before the login may have an account, so it cannot
 * use console_rate_limits (keyed on accounts). It shares the console's per-minute limit and keeps
 * its window in partner_rate_limits under "claim:<sha256 of the login>"; configured partner names
 * cannot contain ":", so the keys never collide.
 */
export async function enforceClaimRateLimit(userId: string) {
  const limit = requestLimitPerMinute(
    process.env.CONSOLE_REQUESTS_PER_MINUTE,
    'The console rate limit is not configured correctly.',
  );
  const key = `claim:${createHash('sha256').update(userId).digest('hex')}`;
  const result = await getPool().query<{ requests: number; retry_after: number }>(
    `INSERT INTO partner_rate_limits (partner, window_start, requests)
       VALUES ($1, date_trunc('minute',now()), 1)
     ON CONFLICT (partner) DO UPDATE SET
       window_start = GREATEST(partner_rate_limits.window_start, date_trunc('minute',now())),
       requests = CASE WHEN partner_rate_limits.window_start >= date_trunc('minute',now())
         THEN LEAST(partner_rate_limits.requests + 1,10001) ELSE 1 END
     RETURNING requests, GREATEST(1,CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int AS retry_after`,
    [key],
  );
  if (result.rows[0]!.requests > limit) {
    throw new ApiError(
      'rate_limited',
      'This console session has reached its request limit. Retry shortly.',
      429,
      { retryAfter: result.rows[0]!.retry_after },
    );
  }
}

export async function enforceShareRateLimit(client: PoolClient, accountId: string) {
  const limit = requestLimitPerMinute(
    process.env.SHARE_REQUESTS_PER_MINUTE ?? '60',
    'The share rate limit is not configured correctly.',
  );
  await lockBillingAccount(client, accountId);
  const result = await client.query<{ requests: number; retry_after: number }>(
    `SELECT count(*)::int AS requests,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (MIN(created_at) + interval '1 minute' - now()))))::int AS retry_after
       FROM audit_events
      WHERE account_id = $1
        AND action = 'share.access'
        AND created_at > now() - interval '1 minute'`,
    [accountId],
  );
  const row = result.rows[0];
  if (row && row.requests >= limit) {
    throw new ApiError(
      'rate_limited',
      'This share link has reached its request limit. Retry shortly.',
      429,
      { retryAfter: row.retry_after || 60 },
    );
  }
}

export const MAX_BILLING_NOTIFICATIONS_PER_PERIOD = 5;

export class EgressAttributionRetryableError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'EgressAttributionRetryableError';
  }
}

export type Transfer = {
  bucket: string;
  requestId: string;
  objectKey: string;
  bytes: bigint;
  occurredAt: Date;
};

export type RecordTransferOptions = {
  maxAttempts?: number;
  beforeLock?: (candidateAccountId: string, attempt: number) => Promise<void>;
};

export async function recordTransfer(transfer: Transfer, options: RecordTransferOptions = {}) {
  if (transfer.bytes < 0n || !Number.isFinite(transfer.occurredAt.getTime()))
    throw new Error('Invalid transfer.');
  if (transfer.bucket !== process.env.S3_BUCKET) return;
  const maxAttempts = options.maxAttempts ?? 5;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer.');
  }
  const objectKeyHash = createHash('sha256').update(transfer.objectKey).digest('hex');
  const eventId = `${transfer.bucket}:${transfer.requestId}`;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const outcome = await withTransaction(async (client) => {
      const findOwner = async () => {
        const live = await client.query<{
          account_id: string;
          agent_id: string | null;
          drive_id: string | null;
        }>(
          'SELECT d.account_id, v.agent_id, v.drive_id FROM versions v JOIN drives d ON d.id = v.drive_id WHERE v.object_key = $1',
          [transfer.objectKey],
        );
        if (live.rows[0]) return { ...live.rows[0], retained: false };
        const retained = await client.query<{ account_id: string; agent_id: string | null }>(
          'SELECT account_id, agent_id FROM billing_egress_attributions WHERE object_key_hash=$1',
          [objectKeyHash],
        );
        return retained.rows[0]
          ? { ...retained.rows[0], drive_id: null, retained: true }
          : undefined;
      };
      const candidate = await findOwner();
      if (!candidate) return 'unattributed' as const;
      if (options.beforeLock) await options.beforeLock(candidate.account_id, attempt);
      const exists = await client.query<{ id: string }>(
        'SELECT id FROM accounts WHERE id = $1 FOR UPDATE',
        [candidate.account_id],
      );
      if (!exists.rowCount) {
        // Source account disappeared (e.g., partner claim merge committed between lookup and lock).
        // Abort this attempt and retry so the new owner can be resolved and locked.
        return 'retry' as const;
      }
      await client.query(
        'INSERT INTO billing_accounts (account_id) VALUES ($1) ON CONFLICT DO NOTHING',
        [candidate.account_id],
      );
      await client.query(
        'SELECT account_id FROM billing_accounts WHERE account_id = $1 FOR UPDATE',
        [candidate.account_id],
      );
      // Re-read after locking the candidate's billing account. A drive purge or partner claim
      // merge may have committed between the first lookup and lock acquisition.
      const owner = await findOwner();
      if (!owner || owner.account_id !== candidate.account_id) {
        return 'retry' as const;
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO billing_egress_events (id,account_id,agent_id,drive_id,object_key,bytes_sent,occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          eventId,
          owner.account_id,
          owner.agent_id,
          owner.drive_id,
          owner.retained ? 'deleted' : transfer.objectKey,
          transfer.bytes.toString(),
          transfer.occurredAt,
        ],
      );
      if (inserted.rowCount === 0) {
        const existing = await client.query<{ bytes_sent: string }>(
          'SELECT bytes_sent::text AS bytes_sent FROM billing_egress_events WHERE id = $1',
          [eventId],
        );
        if (existing.rows[0] && existing.rows[0].bytes_sent !== transfer.bytes.toString()) {
          throw new Error(
            `Egress transfer conflict for ${eventId}: recorded ${existing.rows[0].bytes_sent} bytes, got ${transfer.bytes.toString()}.`,
          );
        }
      }
      return 'recorded' as const;
    });
    if (outcome === 'recorded' || outcome === 'unattributed') return;
  }

  throw new EgressAttributionRetryableError(
    `Egress attribution for ${eventId} did not stabilize after ${maxAttempts} attempts due to concurrent owner changes.`,
  );
}

export async function queueBillingDeliveries(
  client: PoolClient,
  state: BillingState,
  options: { notify?: boolean } = {},
) {
  const quote = quoteState(state);
  if (state.account.stripe_customer_id) {
    const queued = await client.query<{ cents: string }>(
      'SELECT COALESCE(sum(cents),0)::text AS cents FROM billing_meter_reports WHERE account_id = $1 AND period_start = $2',
      [state.account.account_id, state.start],
    );
    const difference = quote.overageCents - BigInt(queued.rows[0]!.cents);
    if (difference > 0n) {
      await client.query(
        `INSERT INTO billing_meter_reports (id,account_id,period_start,stripe_customer_id,cents)
         VALUES ($1,$2,$3,$4,$5)`,
        [
          randomUUID(),
          state.account.account_id,
          state.start,
          state.account.stripe_customer_id,
          difference.toString(),
        ],
      );
    }
    if (state.sandbox.cents > 0n)
      await recordSandboxBilled(client, state.account.account_id, state.start, state.sandbox.cents);
  }
  if (
    options.notify !== false &&
    state.account.alert_email &&
    state.account.alert_email_verified_at !== null &&
    state.account.alert_threshold_cents !== null &&
    quote.totalCents > 0n &&
    quote.totalCents >= BigInt(state.account.alert_threshold_cents)
  ) {
    const countResult = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM billing_notifications WHERE account_id = $1 AND period_start = $2',
      [state.account.account_id, state.start],
    );
    if (countResult.rows[0]!.count < MAX_BILLING_NOTIFICATIONS_PER_PERIOD) {
      await client.query(
        `INSERT INTO billing_notifications (id,account_id,period_start,threshold_cents,email)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (account_id,period_start,threshold_cents) DO NOTHING`,
        [
          randomUUID(),
          state.account.account_id,
          state.start,
          state.account.alert_threshold_cents,
          state.account.alert_email,
        ],
      );
    }
  }
  return quote;
}

/**
 * Pure read-only billing snapshot for GET /api/v1/usage.
 * Takes no row locks (no FOR UPDATE), creates/updates no billing_accounts or billing_periods
 * rows, queues no meter reports or notifications, and writes no statement.
 */
export async function readOnlyBillingSnapshot(accountId: string, periodStart?: Date) {
  const pool = getPool();
  const accountResult = await pool.query<{ id: string; deleting_at: Date | null }>(
    'SELECT id, deleting_at FROM accounts WHERE id = $1',
    [accountId],
  );
  if (!accountResult.rowCount) throw new ApiError('not_found', 'Account not found.');
  if (accountResult.rows[0]!.deleting_at) {
    throw new ApiError('conflict', 'The account is being deleted.');
  }
  const billingResult = await pool.query<{
    plan: PlanName;
    subscription_status: string | null;
    storage_limit_bytes: string | null;
  }>(
    'SELECT plan, subscription_status, storage_limit_bytes FROM billing_accounts WHERE account_id = $1',
    [accountId],
  );
  const accountPlan: PlanName = billingResult.rows[0]?.plan ?? 'free';
  const subscriptionStatus = billingResult.rows[0]?.subscription_status ?? null;
  const storageLimitBytes =
    billingResult.rows[0]?.storage_limit_bytes == null
      ? null
      : BigInt(billingResult.rows[0].storage_limit_bytes);

  const clock = await pool.query<{ now: Date }>('SELECT now() AS now');
  const now = clock.rows[0]!.now;
  const { start, end } = monthBounds(periodStart ?? now);
  const currentMonth = monthBounds(now).start.getTime() === start.getTime();

  const [currentResult, periodResult] = await Promise.all([
    pool.query<{
      drives: string;
      storage: string;
      operations: string;
      egress: string;
    }>(
      `SELECT (SELECT count(*) FROM drives WHERE account_id = $1 AND created_at < $3)::text AS drives,
         (SELECT COALESCE(sum(v.ciphertext_size),0) FROM versions v JOIN drives d ON d.id = v.drive_id WHERE d.account_id = $1 AND v.created_at < $3)::text AS storage,
         (SELECT count(*) FROM audit_events WHERE account_id = $1 AND created_at >= $2 AND created_at < $3 AND outcome = 'success' AND action <> 'drive.rename.replay')::text AS operations,
         (SELECT COALESCE(sum(bytes_sent),0) FROM billing_egress_events WHERE account_id = $1 AND occurred_at >= $2 AND occurred_at < $3)::text AS egress`,
      [accountId, start, end],
    ),
    pool.query<BillingPeriod>(
      'SELECT * FROM billing_periods WHERE account_id = $1 AND period_start = $2',
      [accountId, start],
    ),
  ]);

  const row = currentResult.rows[0]!;
  const current: Usage = {
    drives: BigInt(row.drives),
    storageBytes: BigInt(row.storage),
    operations: BigInt(row.operations),
    egressBytes: BigInt(row.egress),
  };

  const existingPeriod = periodResult.rows[0];
  let effectivePlan: PlanName = existingPeriod ? existingPeriod.plan : accountPlan;
  let effectiveRates: Rates | null = existingPeriod
    ? decodeRates(existingPeriod.rates)
    : billingRates();
  const peakDrives = existingPeriod
    ? max(BigInt(existingPeriod.peak_drives), current.drives)
    : current.drives;
  const peakStorageBytes = existingPeriod
    ? max(BigInt(existingPeriod.peak_storage_bytes), current.storageBytes)
    : current.storageBytes;
  const authorizedEgressBytes = existingPeriod ? existingPeriod.authorized_egress_bytes : '0';
  let baselineCents = existingPeriod ? BigInt(existingPeriod.baseline_cents) : 0n;
  let earnedCents = existingPeriod ? BigInt(existingPeriod.earned_cents) : 0n;
  let baseCents = existingPeriod
    ? BigInt(existingPeriod.base_cents)
    : BigInt(PLANS[accountPlan].baseCents);

  const peak: Usage = {
    ...current,
    drives: peakDrives,
    storageBytes: peakStorageBytes,
  };

  if (existingPeriod && currentMonth && existingPeriod.plan !== accountPlan) {
    earnedCents = accruedOverage(
      quoteUsage(existingPeriod.plan, peak, decodeRates(existingPeriod.rates), storageLimitBytes)
        .overageCents,
      baselineCents,
      earnedCents,
    );
    effectiveRates = billingRates();
    baselineCents = quoteUsage(accountPlan, peak, effectiveRates, storageLimitBytes).overageCents;
    effectivePlan = accountPlan;
    baseCents = max(baseCents, BigInt(PLANS[accountPlan].baseCents));
  }

  const rawQuote = quoteUsage(effectivePlan, peak, effectiveRates, storageLimitBytes);
  const month = await sandboxMonth(pool, accountId, start);
  const overageCents =
    accruedOverage(rawQuote.overageCents, baselineCents, earnedCents) +
    sandboxMonthCents(
      { seconds: month.recordedSeconds, billedCents: month.billedCents },
      Number(baseCents),
      sandboxRate(existingPeriod?.rates ?? null),
    );
  const totalCents = baseCents + overageCents;

  return {
    plan: effectivePlan,
    subscriptionStatus,
    periodStart: start.toISOString(),
    periodEnd: end.toISOString(),
    storageBytes: current.storageBytes.toString(),
    peakStorageBytes: peakStorageBytes.toString(),
    drives: current.drives.toString(),
    egressBytes: current.egressBytes.toString(),
    authorizedEgressBytes,
    operations: current.operations.toString(),
    totalCents: totalCents.toString(),
    overageCents: overageCents.toString(),
    overageConfigured: effectiveRates !== null,
    limits: Object.fromEntries(
      Object.entries(planLimits(effectivePlan, storageLimitBytes)).map(([key, value]) => [
        key,
        String(value),
      ]),
    ),
  };
}

export async function billingSummary(accountId: string, periodStart?: Date) {
  return withTransaction(async (client) => {
    const state = await billingState(client, accountId, periodStart);
    const quote = await queueBillingDeliveries(client, state);
    const agents = await client.query<{
      id: string;
      name: string;
      storage_bytes: string;
      egress_bytes: string;
      operations: string;
    }>(
      `SELECT a.id, a.name,
        (SELECT COALESCE(sum(v.ciphertext_size),0)::text FROM versions v WHERE v.agent_id = a.id AND v.created_at < $3) AS storage_bytes,
        (SELECT COALESCE(sum(e.bytes_sent),0)::text FROM billing_egress_events e WHERE e.agent_id = a.id AND e.occurred_at >= $2 AND e.occurred_at < $3) AS egress_bytes,
        (SELECT count(*)::text FROM audit_events e WHERE e.agent_id = a.id AND e.created_at >= $2 AND e.created_at < $3 AND e.outcome = 'success' AND e.action <> 'drive.rename.replay') AS operations
       FROM agents a WHERE a.account_id = $1 ORDER BY a.name,a.id`,
      [accountId, state.start, state.end],
    );
    const summary = {
      plan: state.account.plan,
      subscriptionStatus: state.account.subscription_status,
      periodStart: state.start.toISOString(),
      periodEnd: state.end.toISOString(),
      storageBytes: state.current.storageBytes.toString(),
      peakStorageBytes: state.period.peak_storage_bytes,
      drives: state.current.drives.toString(),
      egressBytes: state.current.egressBytes.toString(),
      authorizedEgressBytes: state.period.authorized_egress_bytes,
      operations: state.current.operations.toString(),
      egressMeteringConfigured: Boolean(
        state.rates && process.env.S3_LOGS_BUCKET && process.env.S3_LOGS_PREFIX,
      ),
      egressNotMetered: process.env.S3_EGRESS_METERING === 'none',
      totalCents: quote.totalCents.toString(),
      overageCents: quote.overageCents.toString(),
      spendCapCents: state.account.spend_cap_cents,
      alertThresholdCents: state.account.alert_threshold_cents,
      alertEmail: state.account.alert_email,
      overageConfigured: state.rates !== null,
      rates: state.rates
        ? Object.fromEntries(
            Object.entries(state.rates).map(([key, value]) => [key, String(value)]),
          )
        : null,
      checkoutRates: billingRates()
        ? Object.fromEntries(
            Object.entries(billingRates()!).map(([key, value]) => [key, String(value)]),
          )
        : null,
      hasCustomer: !!state.account.stripe_customer_id,
      agents: agents.rows,
      limits: Object.fromEntries(
        Object.entries(planLimits(state.account.plan, state.storageLimitBytes)).map(
          ([key, value]) => [key, String(value)],
        ),
      ),
    };
    await client.query(
      'UPDATE billing_periods SET statement = $3::jsonb WHERE account_id = $1 AND period_start = $2',
      [accountId, state.start, JSON.stringify(summary)],
    );
    return summary;
  });
}
