// Attack: plan changes at the month boundary. The ledger's month is derived from the database
// clock via policy.monthBounds, which cannot be moved in Postgres. This test substitutes a fixed
// simulated clock for monthBounds only (quote/limits math stays real) so a webhook arriving just
// before and just after 00:00:00Z on the 1st is applied to the month a real clock would choose.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { getPool } from '../db/client';
import { billingSummary } from './ledger';

const sim = vi.hoisted(() => ({ now: null as Date | null }));
vi.mock('./policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./policy')>();
  return {
    ...actual,
    monthBounds: (now?: Date) => actual.monthBounds(sim.now ?? now ?? new Date()),
  };
});

const stripeMocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  priceRetrieve: vi.fn(),
  meterRetrieve: vi.fn(),
  subscriptionRetrieve: vi.fn(),
}));
vi.mock('stripe', () => ({
  default: class StripeMock {
    webhooks = { constructEvent: stripeMocks.constructEvent };
    prices = { retrieve: stripeMocks.priceRetrieve };
    billing = { meters: { retrieve: stripeMocks.meterRetrieve } };
    subscriptions = { retrieve: stripeMocks.subscriptionRetrieve };
  },
}));
import { processStripeWebhook } from './providers';
import { GIB } from './policy';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
});
const accountIds: string[] = [];
const JAN = (h: number, m: number, s: number) => new Date(Date.UTC(2026, 0, 31, h, m, s));
const FEB = (h: number, m: number, s: number) => new Date(Date.UTC(2026, 1, 1, h, m, s));
const MAR = (h: number, m: number, s: number) => new Date(Date.UTC(2026, 2, 1, h, m, s));
const JAN_START = new Date(Date.UTC(2026, 0, 1));
const FEB_START = new Date(Date.UTC(2026, 1, 1));
const MAR_START = new Date(Date.UTC(2026, 2, 1));

beforeAll(async () => {
  for (const [name, value] of Object.entries({
    STRIPE_SECRET_KEY: 'sk_test_boundary_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_boundary_fixture',
    STRIPE_DEVELOPER_PRICE_ID: 'price_dev_bnd',
    STRIPE_TEAM_PRICE_ID: 'price_team_bnd',
    STRIPE_USAGE_PRICE_ID: 'price_usage_bnd',
    STRIPE_METER_EVENT_NAME: 'agent_drive_usage',
    AGENT_DRIVE_PUBLIC_URL: 'https://billing.example.test',
    S3_EGRESS_METERING: 'none',
    BILLING_DRIVE_MONTH_CENTS: '100',
    BILLING_STORAGE_GIB_MONTH_CENTS: '5',
    BILLING_EGRESS_GIB_CENTS: '10',
    BILLING_OPERATIONS_1000_CENTS: '100',
  }))
    vi.stubEnv(name, value);
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  const fakePrice = (id: string, amount: number, usageType: 'licensed' | 'metered') => ({
    id,
    active: true,
    livemode: false,
    currency: 'usd',
    unit_amount: amount,
    billing_scheme: 'per_unit',
    transform_quantity: null,
    tiers_mode: null,
    recurring: {
      interval: 'month',
      interval_count: 1,
      usage_type: usageType,
      meter: usageType === 'metered' ? 'mtr_bnd' : null,
    },
  });
  stripeMocks.priceRetrieve.mockImplementation(async (id: string) =>
    id === 'price_dev_bnd'
      ? fakePrice(id, 2000, 'licensed')
      : id === 'price_team_bnd'
        ? fakePrice(id, 20000, 'licensed')
        : fakePrice(id, 1, 'metered'),
  );
  stripeMocks.meterRetrieve.mockResolvedValue({
    event_name: 'agent_drive_usage',
    livemode: false,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
    status: 'active',
  });
  stripeMocks.constructEvent.mockImplementation((rawBody: string) => JSON.parse(rawBody));
});

afterEach(() => {
  sim.now = null;
  vi.clearAllMocks();
});

afterAll(async () => {
  if (accountIds.length) {
    await pool.query(
      `DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id=ANY($1::uuid[]))`,
      [accountIds],
    );
    await pool.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accountIds]);
  }
  await pool.end();
  vi.unstubAllEnvs();
});

async function account(plan: 'free' | 'developer' | 'team') {
  const id = (
    await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
      `boundary-${randomUUID()}`,
    ])
  ).rows[0]!.id;
  accountIds.push(id);
  const customer = `cus_bnd_${randomUUID().replaceAll('-', '')}`;
  await pool.query(
    `INSERT INTO billing_accounts (account_id, plan, stripe_customer_id) VALUES ($1,$2,$3)`,
    [id, plan, customer],
  );
  return { id, customer };
}

/** Insert raw usage rows with explicit timestamps; returns nothing the ledger tracks itself. */
async function addUsage(
  accountId: string,
  opts: { drives: number; versions: { bytes: bigint; at: Date }[]; drivesAt: Date },
) {
  const agent = (
    await pool.query<{ id: string }>(
      'INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id',
      [accountId, `boundary-agent-${randomUUID()}`],
    )
  ).rows[0]!.id;
  for (let n = 1; n <= opts.drives; n += 1) {
    const driveId = (
      await pool.query<{ id: string }>(
        'INSERT INTO drives (account_id,name,created_at) VALUES ($1,$2,$3) RETURNING id',
        [accountId, `d${n}-${randomUUID()}`, opts.drivesAt],
      )
    ).rows[0]!.id;
    const fileId = (
      await pool.query<{ id: string }>(
        'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
        [driveId, '/f.bin'],
      )
    ).rows[0]!.id;
    const version = opts.versions[n - 1];
    if (version)
      await pool.query(
        `INSERT INTO versions (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id,created_at)
         VALUES ($1,$2,$3,$4,'synthetic',$5,$6)`,
        [
          fileId,
          driveId,
          `objects/${accountId}/${driveId}/${randomUUID()}`,
          version.bytes.toString(),
          agent,
          version.at,
        ],
      );
  }
}

async function addVersion(accountId: string, at: Date, bytes: bigint) {
  const agent = (
    await pool.query<{ id: string }>(
      `INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id`,
      [accountId, `boundary-extra-${randomUUID()}`],
    )
  ).rows[0]!.id;
  const drive = (
    await pool.query<{ id: string }>(
      'INSERT INTO drives (account_id,name,created_at) VALUES ($1,$2,$3) RETURNING id',
      [accountId, `extra-${randomUUID()}`, at],
    )
  ).rows[0]!.id;
  const file = (
    await pool.query<{ id: string }>(
      'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
      [drive, '/extra.bin'],
    )
  ).rows[0]!.id;
  await pool.query(
    `INSERT INTO versions (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id,created_at)
     VALUES ($1,$2,$3,$4,'synthetic',$5,$6)`,
    [file, drive, `objects/${accountId}/${drive}/${randomUUID()}`, bytes.toString(), agent, at],
  );
}

/** Independent recount straight from the raw tables for one calendar month. */
async function recount(accountId: string, monthStart: Date, monthEnd: Date) {
  const Usage = await pool.query<{ drives: string; storage: string }>(
    `SELECT (SELECT count(*) FROM drives WHERE account_id=$1 AND created_at < $2)::text AS drives,
            (SELECT COALESCE(sum(v.ciphertext_size),0) FROM versions v JOIN drives d ON d.id=v.drive_id
              WHERE d.account_id=$1 AND v.created_at < $2)::text AS storage`,
    [accountId, monthEnd],
  );
  return {
    drives: BigInt(Usage.rows[0]!.drives),
    storage: BigInt(Usage.rows[0]!.storage),
  };
}

async function meterReports(accountId: string) {
  const result = await pool.query<{ period_start: Date; cents: string }>(
    `SELECT period_start, sum(cents)::text AS cents FROM billing_meter_reports
      WHERE account_id=$1 GROUP BY period_start ORDER BY period_start`,
    [accountId],
  );
  return result.rows.map((row) => ({
    periodStart: row.period_start.toISOString().slice(0, 10),
    cents: row.cents,
  }));
}

function subscription(accountId: string, customer: string, plan: 'developer' | 'team') {
  return {
    id: `sub_${accountId.replaceAll('-', '')}`,
    customer,
    metadata: { accountId },
    status: 'active',
    items: {
      data: [
        {
          id: 'si_base',
          price: { id: plan === 'team' ? 'price_team_bnd' : 'price_dev_bnd' },
          quantity: 1,
        },
        { id: 'si_usage', price: { id: 'price_usage_bnd' }, quantity: 1 },
      ],
    },
  };
}

async function deliverSubscriptionEvent(
  accountId: string,
  customer: string,
  plan: 'developer' | 'team',
  created: Date,
  status: 'active' | 'canceled' = 'active',
) {
  stripeMocks.subscriptionRetrieve.mockResolvedValueOnce({
    ...subscription(accountId, customer, plan),
    status,
  });
  return processStripeWebhook(
    JSON.stringify({
      id: `evt_${randomUUID()}`,
      created: Math.floor(created.getTime() / 1000),
      livemode: false,
      type: 'customer.subscription.updated',
      data: { object: { id: `sub_${accountId.replaceAll('-', '')}`, customer } },
    }),
    'sig',
  );
}

it('free to paid just before midnight: January stays 0, February bills the new plan only', async () => {
  const { id: accountId, customer } = await account('free');
  await addUsage(accountId, {
    drives: 30,
    drivesAt: JAN(10, 0, 0),
    versions: Array.from({ length: 30 }, () => ({ bytes: 5n * GIB, at: JAN(10, 0, 0) })), // 150 GiB
  });
  sim.now = JAN(23, 59, 57);
  const jan = await billingSummary(accountId);
  expect({ plan: jan.plan, overage: jan.overageCents }).toEqual({ plan: 'free', overage: '0' });

  await deliverSubscriptionEvent(accountId, customer, 'developer', JAN(23, 59, 57));
  const janAfterChange = await billingSummary(accountId);
  const janCount = await recount(accountId, JAN_START, FEB_START);
  expect({ plan: janAfterChange.plan, overage: janAfterChange.overageCents }).toEqual({
    plan: 'developer',
    overage: '0',
  });

  // February: 1 GiB more (new usage on the other side of midnight).
  await addVersion(accountId, FEB(1, 0, 5), 1n * GIB);
  sim.now = FEB(1, 0, 10);
  const feb = await billingSummary(accountId);
  const febCount = await recount(accountId, FEB_START, MAR_START);
  // Independent arithmetic: developer includes 25 drives / 100 GiB at 100c/drive, 5c/GiB.
  const expectedFeb = (febCount.drives - 25n) * 100n + ((febCount.storage - 100n * GIB) * 5n) / GIB;
  expect(febCount).toEqual({ drives: 31n, storage: 151n * GIB });
  expect(janCount).toEqual({ drives: 30n, storage: 150n * GIB });
  expect(feb.overageCents).toBe(expectedFeb.toString());
  expect(feb.overageCents).toBe('855');
  expect(await meterReports(accountId)).toEqual([{ periodStart: '2026-02-01', cents: '855' }]);
});

it('paid to free just before midnight: February keeps its earned developer charge, March is 0', async () => {
  const { id: accountId, customer } = await account('developer');
  await addUsage(accountId, {
    drives: 30,
    drivesAt: JAN(10, 0, 0),
    versions: Array.from({ length: 30 }, () => ({ bytes: 5n * GIB, at: JAN(10, 0, 0) })),
  });
  sim.now = JAN(23, 59, 57);
  const jan = await billingSummary(accountId);
  expect(jan.overageCents).toBe('750');

  await deliverSubscriptionEvent(accountId, customer, 'developer', JAN(23, 59, 59), 'canceled');
  const janAfter = await billingSummary(accountId);
  expect({ plan: janAfter.plan, overage: janAfter.overageCents }).toEqual({
    plan: 'free',
    overage: '750',
  });

  sim.now = FEB(1, 0, 10);
  const feb = await billingSummary(accountId);
  expect({ plan: feb.plan, overage: feb.overageCents }).toEqual({ plan: 'free', overage: '0' });
  expect(await meterReports(accountId)).toEqual([{ periodStart: '2026-01-01', cents: '750' }]);
});

it('free to paid just after midnight: existing peak becomes the baseline, no retroactive charge', async () => {
  const { id: accountId, customer } = await account('free');
  await addUsage(accountId, {
    drives: 30,
    drivesAt: FEB(10, 0, 0),
    versions: Array.from({ length: 30 }, () => ({ bytes: 5n * GIB, at: FEB(10, 0, 0) })),
  });
  sim.now = JAN(23, 59, 57);
  const jan = await billingSummary(accountId);
  expect(jan.overageCents).toBe('0');

  sim.now = MAR(1, 0, 5);
  await deliverSubscriptionEvent(accountId, customer, 'developer', MAR(1, 0, 5));
  const marchAtChange = await billingSummary(accountId);
  expect({ plan: marchAtChange.plan, overage: marchAtChange.overageCents }).toEqual({
    plan: 'developer',
    overage: '0',
  });

  // 1 GiB of new March usage after the change.
  await addVersion(accountId, MAR(1, 0, 6), 1n * GIB);
  sim.now = MAR(1, 0, 10);
  const march = await billingSummary(accountId);
  const count = await recount(accountId, MAR_START, new Date(Date.UTC(2026, 3, 1)));
  expect(count).toEqual({ drives: 31n, storage: 151n * GIB });
  expect(march.overageCents).toBe('105');
  expect(await meterReports(accountId)).toEqual([{ periodStart: '2026-03-01', cents: '105' }]);
});

it('paid to free just after midnight: charge at the change instant is frozen and reported for March', async () => {
  const { id: accountId, customer } = await account('developer');
  await addUsage(accountId, {
    drives: 30,
    drivesAt: FEB(10, 0, 0),
    versions: Array.from({ length: 30 }, () => ({ bytes: 5n * GIB, at: FEB(10, 0, 0) })),
  });
  sim.now = FEB(23, 59, 57);
  const feb = await billingSummary(accountId);
  expect(feb.overageCents).toBe('750');

  sim.now = MAR(1, 0, 5);
  await deliverSubscriptionEvent(accountId, customer, 'developer', MAR(1, 0, 5), 'canceled');
  const march = await billingSummary(accountId);
  expect({ plan: march.plan, overage: march.overageCents }).toEqual({
    plan: 'free',
    overage: '750',
  });
  expect(await meterReports(accountId)).toEqual([
    { periodStart: '2026-02-01', cents: '750' },
    { periodStart: '2026-03-01', cents: '750' },
  ]);
});
