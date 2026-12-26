import { ApiError } from '../api/errors';
import { canonicalPath, stringField } from '../api/validation';
import { billingOrigin, monthBounds, PLANS, type PlanName } from '../billing/policy';
import type { SandboxStatus } from './provider';

export const SANDBOX_PLANS = {
  free: null,
  developer: { includedSeconds: 100 * 3600, maxConcurrent: 5 },
  team: { includedSeconds: 1000 * 3600, maxConcurrent: 25 },
} as const;

/** Statuses that hold a machine, and so count toward the concurrency limit. */
export const CONCURRENT_STATUSES: readonly SandboxStatus[] = [
  'creating',
  'starting',
  'awaiting_seal',
  'running',
  'stopping',
];

function sandboxPaymentRequired(message: string, detail?: 'plan_required'): never {
  throw new ApiError('payment_required', message, 402, {
    upgradeUrl: `${billingOrigin()}/console/billing`,
    ...(detail && { detail }),
  });
}

/** The account's sandbox allowance, or 402 when its plan has none or is not active. */
export function sandboxPlan(plan: PlanName, subscriptionStatus: string | null) {
  const allowance = SANDBOX_PLANS[plan];
  if (!allowance)
    sandboxPaymentRequired('Sandboxes need a Developer or Team plan.', 'plan_required');
  if (!['active', 'trialing'].includes(subscriptionStatus ?? ''))
    sandboxPaymentRequired(
      'Your subscription needs attention before you can run sandboxes.',
      'plan_required',
    );
  return allowance;
}

/**
 * Gate for create and wake. Included hours are not a limit: hours beyond them are billed. The
 * caller must count `concurrent` while holding a lock on the account, or two requests can both pass.
 */
export function assertSandboxAllowed(account: {
  plan: PlanName;
  subscriptionStatus: string | null;
  /** Sandboxes in CONCURRENT_STATUSES, not counting the one being started. */
  concurrent: number;
  spendCapCents: number | null;
  /** This month's total bill so far, including sandbox overage. */
  totalCents: bigint;
}) {
  const allowance = sandboxPlan(account.plan, account.subscriptionStatus);
  if (account.spendCapCents !== null && account.totalCents >= BigInt(account.spendCapCents))
    sandboxPaymentRequired('Your monthly spend cap has been reached.');
  if (account.concurrent >= allowance.maxConcurrent)
    throw new ApiError(
      'rate_limited',
      `Your plan runs up to ${allowance.maxConcurrent} sandboxes at once. Stop one to start another.`,
      429,
      { detail: 'concurrency_limit_exceeded' },
    );
  return allowance;
}

/** Stopped sandboxes still hold a disk and an app at the provider, so they are limited too. */
export function assertSandboxTotal(maxConcurrent: number, total: number) {
  const limit = 10 * maxConcurrent;
  if (total >= limit)
    throw new ApiError(
      'rate_limited',
      `Your plan keeps up to ${limit} sandboxes. Delete one to create another.`,
      429,
      // Cast until the `detail` union in api/errors.ts lists this value.
      { detail: 'sandbox_limit_exceeded' as string as 'concurrency_limit_exceeded' },
    );
}

/** Hours included by the highest plan paid for a month, as sandboxMonthCents bills them. */
export function sandboxIncludedHours(baseCents: number): number {
  const plan = (['team', 'developer'] as const).find((name) => baseCents >= PLANS[name].baseCents);
  return plan ? SANDBOX_PLANS[plan].includedSeconds / 3600 : 0;
}

export function sandboxName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/u.test(value))
    throw new ApiError(
      'validation_error',
      'name must be 3 to 48 lowercase letters, digits or hyphens, and start and end with a letter or digit.',
    );
  return value;
}

/**
 * The folders a sandbox may write, as stored in sandbox_drives. A dedicated drive is writable from
 * its root. `/` is never accepted for a shared drive, where it would lift the write scope.
 *
 * Do not copy `['/']` to api_keys.write_paths: there an empty list means the whole drive, and `/`
 * matches nothing.
 */
export function sandboxWritePaths(options: {
  name: string;
  writePath?: unknown;
  readOnly?: boolean;
  dedicatedDrive?: boolean;
}): string[] {
  const { writePath, readOnly, dedicatedDrive } = options;
  if (readOnly) {
    if (writePath !== undefined)
      throw new ApiError('validation_error', 'writePath cannot be set on a read-only sandbox.');
    return [];
  }
  if (writePath === undefined)
    return [dedicatedDrive ? '/' : `/sandboxes/${sandboxName(options.name)}`];
  // Also rejects control characters, which canonicalPath allows.
  const path = stringField({ writePath }, 'writePath', { required: true, max: 1024 })!;
  if (path === '/' && dedicatedDrive) return ['/'];
  return [canonicalPath(path.endsWith('/') ? path.slice(0, -1) : path, 'writePath')];
}

/**
 * What the sandbox's own API key may do. A dedicated drive's `['/']` becomes an empty list, which is
 * how api_keys spells "the whole drive"; a read-only key gets no scope that could write.
 */
export function sandboxKeyGrant(options: { writePaths: string[]; readOnly: boolean }) {
  const { writePaths, readOnly } = options;
  if (readOnly) return { scopes: ['read'], writePaths: [] };
  if (!writePaths.length) throw new Error('A writable sandbox needs a write path.');
  return {
    scopes: ['read', 'write', 'delete'],
    writePaths: writePaths.includes('/') ? [] : writePaths,
  };
}

function secondsBetween(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new ApiError(
      'validation_error',
      `${name} must be a whole number of seconds from ${min} to ${max}.`,
    );
  return value;
}

/** Undefined means the sandbox does not expire; headless callers must pass `required`. */
export function sandboxTtl(value: unknown, required = false): number | undefined {
  if (value === undefined && !required) return undefined;
  return secondsBetween(value, 'ttlSec', 60, 86_400);
}

export function sandboxIdleTimeout(value: unknown = 1800): number {
  return secondsBetween(value, 'idleTimeoutSec', 300, 3600);
}

export function sandboxOverageRate(): number {
  const value = process.env.SANDBOX_OVERAGE_CENTS_PER_HOUR || '5';
  if (!/^\d{1,5}$/u.test(value))
    throw new ApiError('internal_error', 'The sandbox overage rate is not configured correctly.');
  return Number(value);
}

/**
 * Overage owed for one account and UTC calendar month. Pass the month's total seconds across all
 * sandboxes and bill the difference from what was already billed: rounding each sandbox or
 * checkpoint up separately would overcharge.
 */
export function sandboxOverageCents(
  plan: Exclude<PlanName, 'free'>,
  monthSeconds: number,
  centsPerHour = sandboxOverageRate(),
): number {
  const overageSeconds = Math.max(0, monthSeconds - SANDBOX_PLANS[plan].includedSeconds);
  // Multiply first: dividing first can leave a fraction that rounds an exact cent up.
  return Math.ceil((overageSeconds * centsPerHour) / 3600);
}

/** `YYYY-MM` in UTC, as stored in sandbox_usage_events.period_month. */
export function periodMonth(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/**
 * Splits running time at UTC month boundaries. Seconds are differences of whole epoch seconds, so
 * consecutive checkpoints always add up to the full duration.
 */
export function splitSandboxUsage(from: Date, to: Date) {
  const parts: { periodMonth: string; startedAt: Date; endedAt: Date; billableSeconds: number }[] =
    [];
  for (let start = from; start < to; ) {
    const monthEnd = monthBounds(start).end;
    const end = monthEnd < to ? monthEnd : to;
    parts.push({
      periodMonth: periodMonth(start),
      startedAt: start,
      endedAt: end,
      billableSeconds: Math.floor(end.getTime() / 1000) - Math.floor(start.getTime() / 1000),
    });
    start = end;
  }
  return parts;
}
