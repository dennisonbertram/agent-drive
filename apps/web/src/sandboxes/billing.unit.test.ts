import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { queueBillingDeliveries, type BillingState } from '../billing/ledger';
import { PLANS } from '../billing/policy';
import { sandboxMonth, sandboxMonthCents } from './billing';
import { splitSandboxUsage } from './policy';

const HOUR = 3600;
const developer = PLANS.developer.baseCents;
const cents = (hours: number, billedCents = 0, baseCents: number = developer) =>
  sandboxMonthCents({ seconds: hours * HOUR, billedCents }, baseCents, 5);

describe('sandboxMonthCents (TEST-014)', () => {
  it('bills exact cents beyond the plan, rounding the month up once', () => {
    expect(cents(100)).toBe(0n);
    expect(cents(102)).toBe(10n);
    expect(sandboxMonthCents({ seconds: 100 * HOUR + 1, billedCents: 0 }, developer, 5)).toBe(1n);
    expect(cents(1001, 0, PLANS.team.baseCents)).toBe(5n);
    expect(cents(500, 0, PLANS.free.baseCents)).toBe(0n);
  });

  it('never falls below what was billed, so an upgrade cannot hide other overage', () => {
    expect(cents(102, 10, PLANS.team.baseCents)).toBe(10n);
    expect(cents(1003, 10, PLANS.team.baseCents)).toBe(15n);
  });

  it('gives each UTC month its own allowance', () => {
    const parts = splitSandboxUsage(
      new Date('2026-11-26T18:00:00Z'), // 102 hours before the month ends
      new Date('2026-12-05T04:00:00Z'), // 100 hours into the next
    );
    expect(parts.map(({ periodMonth }) => periodMonth)).toEqual(['2026-11', '2026-12']);
    expect(
      parts.map(({ billableSeconds: seconds }) =>
        sandboxMonthCents({ seconds, billedCents: 0 }, developer, 5),
      ),
    ).toEqual([10n, 0n]);
  });

  it('reads the UTC month, not the local one', async () => {
    const asked: unknown[] = [];
    const query = async (_sql: string, values: unknown[]) => {
      asked.push(values[1]);
      return { rows: [{ recorded: '10', live: '12', billed: '3' }] };
    };
    const client = { query } as unknown as PoolClient;
    expect(await sandboxMonth(client, 'account', new Date('2026-12-01T00:00:00Z'))).toEqual({
      recordedSeconds: 10,
      liveSeconds: 12,
      billedCents: 3,
    });
    await sandboxMonth(client, 'account', new Date('2026-11-30T23:59:59Z'));
    expect(asked).toEqual(['2026-12', '2026-11']);
  });
});

describe('queueBillingDeliveries', () => {
  /** Remembers queued cents and alerts, as billing_meter_reports and billing_notifications do. */
  function database() {
    const reports: bigint[] = [];
    const alerts: unknown[] = [];
    const query = async (sql: string, values: unknown[]) => {
      if (sql.includes('INSERT INTO billing_meter_reports'))
        reports.push(BigInt(String(values[4])));
      if (sql.includes('INSERT INTO billing_notifications')) alerts.push(values[3]);
      if (sql.includes('sum(cents)'))
        return { rows: [{ cents: String(reports.reduce((sum, value) => sum + value, 0n)) }] };
      return { rows: [{ count: 0 }] };
    };
    return { client: { query } as unknown as PoolClient, reports, alerts };
  }
  const state = (hours: number) =>
    ({
      account: {
        account_id: 'account',
        plan: 'developer',
        stripe_customer_id: 'cus_synthetic',
        alert_email: 'owner@example.test',
        alert_email_verified_at: new Date(),
        alert_threshold_cents: '2010',
      },
      period: {
        peak_drives: '0',
        peak_storage_bytes: '0',
        baseline_cents: '0',
        earned_cents: '0',
        base_cents: String(developer),
      },
      current: { drives: 0n, storageBytes: 0n, operations: 0n, egressBytes: 0n },
      sandbox: { cents: cents(hours), liveCents: cents(hours) },
      start: new Date('2026-12-01T00:00:00Z'),
      rates: null,
      storageLimitBytes: null,
    }) as unknown as BillingState;

  it('queues only the difference, and alerts on sandbox overage', async () => {
    const { client, reports, alerts } = database();
    await queueBillingDeliveries(client, state(101));
    expect(alerts).toEqual([]);
    await queueBillingDeliveries(client, state(102));
    await queueBillingDeliveries(client, state(102));
    expect(reports).toEqual([5n, 5n]);
    expect(alerts[0]).toBe('2010');
    expect((await queueBillingDeliveries(client, state(103))).totalCents).toBe(2015n);
    expect(reports).toEqual([5n, 5n, 5n]);
  });
});
