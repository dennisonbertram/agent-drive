// Fresh crash tests (not the existing suites): stop a maintenance run and a reconcile run between
// the external provider call and the database commit, run two runs at once, then recount.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { getPool } from '../db/client';

const providers = vi.hoisted(() => ({
  findCheckoutRecoverySession: vi.fn(),
  meterDeliveryConfigured: vi.fn(() => true),
  emailConfigured: vi.fn(() => true),
  sendMeterReport: vi.fn(),
  sendBillingEmail: vi.fn(),
  sendMeterReportWithResponse: vi.fn(),
}));
vi.mock('./providers', () => providers);
import { drainOutboxes } from './maintenance';
import { replayMeterReport } from './reconcile';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
});
const accountIds: string[] = [];

beforeAll(async () => {
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (accountIds.length)
    await pool.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accountIds]);
  await pool.end();
});

async function account(deleting = false) {
  const id = (
    await pool.query<{ id: string }>(
      `INSERT INTO accounts (name,deleting_at) VALUES ($1,$2) RETURNING id`,
      [`crash-attack-${randomUUID()}`, deleting ? new Date() : null],
    )
  ).rows[0]!.id;
  accountIds.push(id);
  return id;
}

async function reports(accountId: string, count: number) {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO billing_meter_reports (account_id,period_start,stripe_customer_id,cents,created_at)
     SELECT $1,date_trunc('month',now()),'cus_crash_fixture',1,now() + (n * interval '1 millisecond')
       FROM generate_series(1,$2::int) AS n RETURNING id`,
    [accountId, count],
  );
  return result.rows.map((row) => row.id);
}

const drainProviders = {
  meterDeliveryConfigured: () => true,
  emailConfigured: () => true,
  sendMeterReport: (input: { id: string }) => providers.sendMeterReport(input),
  sendBillingEmail: (input: { idempotencyKey: string }) => providers.sendBillingEmail(input),
  isAlertRecipientVerified: async () => true,
};

async function reportedCount(accountId: string) {
  return (
    await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM billing_meter_reports WHERE account_id=$1 AND reported_at IS NOT NULL',
      [accountId],
    )
  ).rows[0]!.n;
}

function finalizeGuard(needle: string, times = 1) {
  let remaining = times;
  const billingPool = getPool();
  const real = billingPool.query.bind(billingPool);
  vi.spyOn(billingPool, 'query').mockImplementation(async (...args: unknown[]) => {
    if (remaining > 0 && typeof args[0] === 'string' && args[0].includes(needle)) {
      remaining -= 1;
      throw new Error('simulated process death after the provider call');
    }
    return (real as (...a: unknown[]) => Promise<unknown>)(...args) as never;
  });
}

/** Crash a query issued on a transactional client (withTransaction), not the pool. */
function clientQueryGuard(needle: string, times = 1) {
  const billingPool = getPool();
  const realConnect = billingPool.connect.bind(billingPool);
  let remaining = times;
  vi.spyOn(billingPool, 'connect').mockImplementation((async () => {
    const client = await realConnect();
    const realQuery = client.query.bind(client);
    client.query = (async (...args: unknown[]) => {
      if (remaining > 0 && typeof args[0] === 'string' && args[0].includes(needle)) {
        remaining -= 1;
        throw new Error('simulated process death after the provider call');
      }
      return (realQuery as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof client.query;
    return client;
  }) as typeof realConnect);
}

it('maintenance: crash after Stripe accepted a meter event re-sends the same identifier and reports once', async () => {
  const accountId = await account();
  const ids = await reports(accountId, 3);
  providers.sendMeterReport.mockResolvedValue(undefined);
  finalizeGuard('SET reported_at = clock_timestamp(), lease_until = NULL');
  await drainOutboxes(drainProviders);
  vi.restoreAllMocks();
  expect(await reportedCount(accountId)).toBe('2');
  const firstRunIds = providers.sendMeterReport.mock.calls.map(
    (call) => (call[0] as { id: string }).id,
  );
  expect(firstRunIds).toHaveLength(3);
  const unconfirmed = ids.find((id) => !firstRunIds.includes(id));
  expect(unconfirmed).toBeUndefined();

  await drainOutboxes(drainProviders);
  expect(await reportedCount(accountId)).toBe('3');
  const allIds = providers.sendMeterReport.mock.calls.map((call) => (call[0] as { id: string }).id);
  const unconfirmedIds = allIds.slice(3);
  expect(unconfirmedIds).toHaveLength(1);
  // Count how many times the unconfirmed report id was dispatched: exactly twice, same identifier.
  const unconfirmedReport = await pool.query<{ id: string; last_error: string | null }>(
    `SELECT id,last_error FROM billing_meter_reports WHERE account_id=$1 ORDER BY created_at`,
    [accountId],
  );
  expect(unconfirmedReport.rows).toHaveLength(3);
  const repeats = allIds.filter((id) => id === unconfirmedIds[0]);
  expect(repeats).toHaveLength(2);
  expect(new Set(allIds).size).toBe(3);
});

it('maintenance: two drains at once dispatch each report under one lease and recount stays one-for-one', async () => {
  const accountId = await account();
  const ids = await reports(accountId, 10);
  const dispatched: string[] = [];
  providers.sendMeterReport.mockImplementation(async ({ id }: { id: string }) => {
    dispatched.push(id);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
  });
  await Promise.all([drainOutboxes(drainProviders), drainOutboxes(drainProviders)]);
  expect(new Set(dispatched)).toEqual(new Set(ids));
  expect(dispatched).toHaveLength(10);
  expect(await reportedCount(accountId)).toBe('10');
  const recount = await pool.query<{ cents: string }>(
    'SELECT COALESCE(sum(cents),0)::text AS cents FROM billing_meter_reports WHERE account_id=$1',
    [accountId],
  );
  expect(recount.rows[0]!.cents).toBe('10');
});

it('reconcile: crash between Stripe success and commit keeps the report pending, then a rerun reports it once', async () => {
  const accountId = await account(true);
  const [reportId] = await reports(accountId, 1);
  providers.sendMeterReportWithResponse.mockResolvedValue({
    lastResponse: { requestId: 'req_crash_fixture' },
  });
  clientQueryGuard('SET reported_at=clock_timestamp(),lease_until=NULL,last_error=NULL');
  await expect(replayMeterReport(reportId!, 'operator-fixture')).rejects.toThrow(
    'simulated process death',
  );
  vi.restoreAllMocks();
  const afterCrash = await pool.query<{
    reported_at: Date | null;
    lease_until: Date | null;
    audits: string;
  }>(
    `SELECT r.reported_at,r.lease_until,
            (SELECT count(*)::text FROM billing_reconciliation_events e WHERE e.meter_report_id=r.id) AS audits
       FROM billing_meter_reports r WHERE r.id=$1`,
    [reportId],
  );
  expect(afterCrash.rows[0]!.reported_at).toBeNull();
  expect(afterCrash.rows[0]!.lease_until).toBeInstanceOf(Date);
  expect(afterCrash.rows[0]!.audits).toBe('0');

  // A second operator run is refused while the dead run's one-hour lease stands.
  await expect(replayMeterReport(reportId!, 'operator-fixture')).rejects.toThrow(
    'Another billing worker currently holds this report lease.',
  );

  // After the lease expires, the rerun reuses the report UUID as the Stripe identifier.
  await pool.query(
    `UPDATE billing_meter_reports SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,
    [reportId],
  );
  await expect(replayMeterReport(reportId!, 'operator-fixture')).resolves.toMatchObject({
    status: 'replayed',
  });
  const identifiers = providers.sendMeterReportWithResponse.mock.calls.map(
    (call) => (call[0] as { id: string }).id,
  );
  expect(identifiers).toEqual([reportId, reportId]);
  const afterRecovery = await pool.query<{ reported_at: Date | null; audits: string }>(
    `SELECT r.reported_at,
            (SELECT count(*)::text FROM billing_reconciliation_events e WHERE e.meter_report_id=r.id) AS audits
       FROM billing_meter_reports r WHERE r.id=$1`,
    [reportId],
  );
  expect(afterRecovery.rows[0]!.reported_at).toBeInstanceOf(Date);
  expect(afterRecovery.rows[0]!.audits).toBe('1');
});

it('reconcile and maintenance at once: two operators replaying different reports plus a drain, then recount', async () => {
  const accountId = await account(true);
  const ids = await reports(accountId, 4);
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  let entered!: () => void;
  const enteredGate = new Promise<void>((resolveGate) => {
    entered = resolveGate;
  });
  providers.sendMeterReportWithResponse.mockImplementation(async (input: { id: string }) => {
    if (input.id === ids[0]) {
      entered();
      await gate;
    }
    return { lastResponse: { requestId: `req_${randomUUID()}` } };
  });
  const replay = replayMeterReport(ids[0]!, 'operator-a');
  await enteredGate;
  const joined = replayMeterReport(ids[0]!, 'operator-b');
  joined.catch(() => undefined);
  const [second, drain] = await Promise.all([
    replayMeterReport(ids[1]!, 'operator-c'),
    drainOutboxes(drainProviders),
  ]);
  release();
  const first = await replay.then(
    (value) => value,
    (error: unknown) => error,
  );
  expect(second).toMatchObject({ status: 'replayed' });
  expect((first as { status: string }).status).toBe('replayed');
  await expect(joined).rejects.toThrow('Another billing worker currently holds this report lease.');
  expect(drain).toBeUndefined();

  const recount = await pool.query<{ reported: string; audits: string; cents: string }>(
    `SELECT (SELECT count(*)::text FROM billing_meter_reports WHERE account_id=$1 AND reported_at IS NOT NULL) AS reported,
            (SELECT count(*)::text FROM billing_reconciliation_events e JOIN billing_meter_reports r ON r.id=e.meter_report_id
              WHERE r.account_id=$1) AS audits,
            (SELECT COALESCE(sum(cents),0)::text FROM billing_meter_reports WHERE account_id=$1) AS cents`,
    [accountId],
  );
  // Two replayed plus the drain's remaining two: every report reported exactly once, audit rows
  // only for the two operator replays.
  expect(recount.rows[0]).toEqual({ reported: '4', audits: '2', cents: '4' });
});
