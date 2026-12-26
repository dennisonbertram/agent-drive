import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, responseForError } from '../api/errors';
import {
  assertSandboxAllowed,
  assertSandboxTotal,
  sandboxIdleTimeout,
  sandboxIncludedHours,
  sandboxName,
  sandboxOverageCents,
  sandboxOverageRate,
  sandboxTtl,
  sandboxWritePaths,
  splitSandboxUsage,
} from './policy';
import { InMemorySandboxProvider } from './provider';

const paid = {
  plan: 'developer',
  subscriptionStatus: 'active',
  concurrent: 0,
  spendCapCents: null,
  totalCents: 2000n,
} as const;

function thrown(run: () => unknown): ApiError {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('Expected an ApiError.');
}

afterEach(() => vi.unstubAllEnvs());

describe('sandbox plan gate', () => {
  it('TEST-001: refuses a free account with 402 plan_required before provisioning', async () => {
    const provider = new InMemorySandboxProvider();
    const create = async () => {
      assertSandboxAllowed({ ...paid, plan: 'free', subscriptionStatus: null, totalCents: 0n });
      return provider.create({
        sandboxId: '11111111-1111-4111-8111-111111111111',
        image: 'image',
        size: 'shared-2x-4g',
        bootToken: 'token',
        replayState: 'replay-state',
        apiOrigin: 'https://agentdrive.xyz',
      });
    };
    const response = responseForError(await create().catch((error: unknown) => error));
    expect(response.status).toBe(402);
    expect((await response.json()).error).toMatchObject({
      code: 'payment_required',
      detail: 'plan_required',
      upgradeUrl: expect.stringContaining('/console/billing'),
    });
    expect(provider.machines.size).toBe(0);
  });

  it.each(['past_due', 'canceled', 'unpaid', 'incomplete', null])(
    'refuses a paid plan whose subscription is %s',
    (subscriptionStatus) => {
      const error = thrown(() => assertSandboxAllowed({ ...paid, subscriptionStatus }));
      expect(error).toMatchObject({ status: 402, details: { detail: 'plan_required' } });
    },
  );

  it.each([
    ['developer', 'active', 5, 100],
    ['team', 'trialing', 25, 1000],
  ] as const)('allows %s (%s) up to %i at once', (plan, subscriptionStatus, max, hours) => {
    const account = { ...paid, plan, subscriptionStatus };
    expect(assertSandboxAllowed({ ...account, concurrent: max - 1 })).toEqual({
      includedSeconds: hours * 3600,
      maxConcurrent: max,
    });
    expect(thrown(() => assertSandboxAllowed({ ...account, concurrent: max }))).toMatchObject({
      code: 'rate_limited',
      status: 429,
      details: { detail: 'concurrency_limit_exceeded' },
    });
  });

  it.each([
    ['developer', 50],
    ['team', 250],
  ] as const)('keeps at most ten times the concurrency of %s: %i', (plan, limit) => {
    const { maxConcurrent } = assertSandboxAllowed({ ...paid, plan });
    expect(() => assertSandboxTotal(maxConcurrent, limit - 1)).not.toThrow();
    expect(thrown(() => assertSandboxTotal(maxConcurrent, limit))).toMatchObject({
      code: 'rate_limited',
      status: 429,
      details: { detail: 'sandbox_limit_exceeded' },
    });
  });

  it.each([
    [0, 0],
    [1999, 0],
    [2000, 100],
    [20000, 1000],
  ])('a month paid at %i cents includes %i hours', (baseCents, hours) => {
    expect(sandboxIncludedHours(baseCents)).toBe(hours);
  });

  it('stops at the account spend cap', () => {
    expect(() =>
      assertSandboxAllowed({ ...paid, spendCapCents: 2500, totalCents: 2499n }),
    ).not.toThrow();
    const error = thrown(() =>
      assertSandboxAllowed({ ...paid, spendCapCents: 2500, totalCents: 2500n }),
    );
    expect(error.status).toBe(402);
    expect(error.details.detail).toBeUndefined();
  });
});

describe('sandbox input validation', () => {
  it.each(['abc', 'pr-bot', '0a0', 'a--b', 'a'.repeat(48)])('accepts the name %s', (name) => {
    expect(sandboxName(name)).toBe(name);
  });
  it.each(['', 'ab', 'a'.repeat(49), '-abc', 'abc-', 'Abc', 'a_b', 'a/b', 'abc\n', 'äbc', 7, null])(
    'rejects the name %j',
    (name) => {
      expect(thrown(() => sandboxName(name)).code).toBe('validation_error');
    },
  );

  it('defaults the write path by drive type', () => {
    expect(sandboxWritePaths({ name: 'pr-bot' })).toEqual(['/sandboxes/pr-bot']);
    expect(sandboxWritePaths({ name: 'pr-bot', dedicatedDrive: true })).toEqual(['/']);
    expect(sandboxWritePaths({ name: 'pr-bot', readOnly: true })).toEqual([]);
  });
  it('normalizes a trailing slash and allows the root only on a dedicated drive', () => {
    expect(sandboxWritePaths({ name: 'bot', writePath: '/reports/q1/' })).toEqual(['/reports/q1']);
    expect(sandboxWritePaths({ name: 'bot', writePath: '/', dedicatedDrive: true })).toEqual(['/']);
    expect(thrown(() => sandboxWritePaths({ name: 'bot', writePath: '/' })).status).toBe(400);
  });
  it.each(['', 'a', '//', '/a//', '/a//b', '/a/../b', '/./a', '/a\\b', '/a\nb', '/a\0', null, 5])(
    'rejects the write path %j',
    (writePath) => {
      expect(thrown(() => sandboxWritePaths({ name: 'bot', writePath })).status).toBe(400);
    },
  );
  it('rejects a write path on a read-only sandbox', () => {
    expect(
      thrown(() => sandboxWritePaths({ name: 'bot', writePath: '/a', readOnly: true })).status,
    ).toBe(400);
  });

  it('bounds the TTL and requires it when asked', () => {
    expect(sandboxTtl(undefined)).toBeUndefined();
    expect(sandboxTtl(60)).toBe(60);
    expect(sandboxTtl(86_400)).toBe(86_400);
    for (const value of [59, 86_401, 60.5, '300', Number.NaN, null])
      expect(thrown(() => sandboxTtl(value)).code).toBe('validation_error');
    expect(thrown(() => sandboxTtl(undefined, true)).code).toBe('validation_error');
  });
  it('bounds the idle timeout and defaults to 30 minutes', () => {
    expect(sandboxIdleTimeout()).toBe(1800);
    expect(sandboxIdleTimeout(300)).toBe(300);
    expect(sandboxIdleTimeout(3600)).toBe(3600);
    for (const value of [299, 3601, 300.5, '1800', null])
      expect(thrown(() => sandboxIdleTimeout(value)).code).toBe('validation_error');
  });
});

describe('sandbox usage and overage', () => {
  it('TEST-014: 102 developer hours, checkpointed hourly, bill 10 cents', () => {
    const start = Date.UTC(2026, 0, 3, 0, 0, 0, 250);
    let seconds = 0;
    let billed = 0;
    for (let hour = 0; hour < 102; hour++) {
      const parts = splitSandboxUsage(
        new Date(start + hour * 3_600_000),
        new Date(start + (hour + 1) * 3_600_000),
      );
      seconds += parts.reduce((sum, part) => sum + part.billableSeconds, 0);
      billed = sandboxOverageCents('developer', seconds, 5);
    }
    expect(seconds).toBe(102 * 3600);
    expect(billed).toBe(10);
  });

  it('charges nothing within the allowance and rounds the total up to a cent', () => {
    expect(sandboxOverageCents('developer', 0, 5)).toBe(0);
    expect(sandboxOverageCents('developer', 100 * 3600, 5)).toBe(0);
    expect(sandboxOverageCents('developer', 100 * 3600 + 1, 5)).toBe(1);
    expect(sandboxOverageCents('developer', 100 * 3600 + 720, 5)).toBe(1);
    expect(sandboxOverageCents('developer', 100 * 3600 + 721, 5)).toBe(2);
    expect(sandboxOverageCents('team', 1000 * 3600, 5)).toBe(0);
    expect(sandboxOverageCents('team', 1001 * 3600, 5)).toBe(5);
  });

  it('splits running time at UTC month and year boundaries', () => {
    expect(
      splitSandboxUsage(new Date('2026-12-31T23:00:00Z'), new Date('2027-02-01T00:30:00Z')).map(
        (part) => [part.periodMonth, part.billableSeconds],
      ),
    ).toEqual([
      ['2026-12', 3600],
      ['2027-01', 31 * 86_400],
      ['2027-02', 1800],
    ]);
    const now = new Date();
    expect(splitSandboxUsage(now, now)).toEqual([]);
  });

  it('loses no time across checkpoints that fall between whole seconds', () => {
    const at = [0, 1500, 2900, 4000].map((ms) => new Date(ms));
    const total = [0, 1, 2]
      .flatMap((i) => splitSandboxUsage(at[i]!, at[i + 1]!))
      .reduce((sum, part) => sum + part.billableSeconds, 0);
    expect(total).toBe(4);
  });

  it('reads the overage rate from the environment, 5 cents by default', () => {
    vi.stubEnv('SANDBOX_OVERAGE_CENTS_PER_HOUR', '');
    expect(sandboxOverageRate()).toBe(5);
    vi.stubEnv('SANDBOX_OVERAGE_CENTS_PER_HOUR', '12');
    expect(sandboxOverageRate()).toBe(12);
    for (const value of ['-1', '1.5', 'free']) {
      vi.stubEnv('SANDBOX_OVERAGE_CENTS_PER_HOUR', value);
      expect(thrown(sandboxOverageRate).code).toBe('internal_error');
    }
  });
});
