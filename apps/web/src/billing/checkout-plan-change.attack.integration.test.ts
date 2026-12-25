// Attack: a plan change arrives (signed webhook) while a Stripe Checkout session is open for the
// account, including concurrently with a second createCheckout call.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { billingSummary } from './ledger';

const stripeMocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  priceRetrieve: vi.fn(),
  meterRetrieve: vi.fn(),
  subscriptionRetrieve: vi.fn(),
  subscriptionUpdate: vi.fn(),
  checkoutCreate: vi.fn(),
  checkoutRetrieve: vi.fn(),
  checkoutExpire: vi.fn(),
  customerRetrieve: vi.fn(),
}));
vi.mock('stripe', () => ({
  default: class StripeMock {
    webhooks = { constructEvent: stripeMocks.constructEvent };
    prices = { retrieve: stripeMocks.priceRetrieve };
    billing = { meters: { retrieve: stripeMocks.meterRetrieve } };
    subscriptions = {
      retrieve: stripeMocks.subscriptionRetrieve,
      update: stripeMocks.subscriptionUpdate,
    };
    checkout = {
      sessions: {
        create: stripeMocks.checkoutCreate,
        retrieve: stripeMocks.checkoutRetrieve,
        expire: stripeMocks.checkoutExpire,
      },
    };
    customers = { retrieve: stripeMocks.customerRetrieve };
  },
}));
import { createCheckout, processStripeWebhook } from './providers';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
});
const accountIds: string[] = [];

beforeAll(async () => {
  for (const [name, value] of Object.entries({
    STRIPE_SECRET_KEY: 'sk_test_checkout_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_checkout_fixture',
    STRIPE_DEVELOPER_PRICE_ID: 'price_dev_ck',
    STRIPE_TEAM_PRICE_ID: 'price_team_ck',
    STRIPE_USAGE_PRICE_ID: 'price_usage_ck',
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
      meter: usageType === 'metered' ? 'mtr_ck' : null,
    },
  });
  stripeMocks.priceRetrieve.mockImplementation(async (id: string) =>
    id === 'price_dev_ck'
      ? fakePrice(id, 2000, 'licensed')
      : id === 'price_team_ck'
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

let sessionCounter = 0;
afterEach(() => {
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

async function freeAccount() {
  const id = (
    await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
      `checkout-race-${randomUUID()}`,
    ])
  ).rows[0]!.id;
  accountIds.push(id);
  const customer = `cus_ck_${randomUUID().replaceAll('-', '')}`;
  await pool.query(
    `INSERT INTO billing_accounts (account_id, plan, stripe_customer_id) VALUES ($1,'free',$2)`,
    [id, customer],
  );
  return { id, customer };
}

const subscription = (
  accountId: string,
  customer: string,
  plan: 'developer' | 'team',
  status = 'active',
) => ({
  id: `sub_${accountId.replaceAll('-', '')}`,
  customer,
  metadata: { accountId },
  status,
  items: {
    data: [
      {
        id: 'si_base',
        price: { id: plan === 'team' ? 'price_team_ck' : 'price_dev_ck' },
        quantity: 1,
      },
      { id: 'si_usage', price: { id: 'price_usage_ck' }, quantity: 1 },
    ],
  },
});

async function deliver(
  accountId: string,
  customer: string,
  plan: 'developer' | 'team',
  status: 'active' | 'canceled' = 'active',
) {
  stripeMocks.subscriptionRetrieve.mockResolvedValueOnce({
    ...subscription(accountId, customer, plan, status),
  });
  return processStripeWebhook(
    JSON.stringify({
      id: `evt_${randomUUID()}`,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      type: 'customer.subscription.updated',
      data: { object: { id: `sub_${accountId.replaceAll('-', '')}`, customer } },
    }),
    'sig',
  );
}

function mockCheckoutProvider(
  existing: Map<string, { status: string; plan: string }>,
  customer: string,
) {
  stripeMocks.customerRetrieve.mockImplementation(async (id: string) => ({
    id,
    deleted: false,
    livemode: false,
    metadata: {},
  }));
  stripeMocks.checkoutCreate.mockImplementation(
    async (params: { line_items: { price: string }[]; customer: string }) => {
      sessionCounter += 1;
      const id = `cs_open_${sessionCounter}`;
      const plan = params.line_items.some((item) => item.price === 'price_team_ck')
        ? 'team'
        : 'developer';
      existing.set(id, { status: 'open', plan });
      return { id, url: `https://checkout.example.test/${id}`, customer: params.customer };
    },
  );
  stripeMocks.checkoutRetrieve.mockImplementation(async (id: string) => {
    const session = existing.get(id);
    return {
      id,
      status: session?.status ?? 'expired',
      url: `https://checkout.example.test/${id}`,
      customer,
      livemode: false,
    };
  });
  stripeMocks.checkoutExpire.mockImplementation(async (id: string) => {
    existing.set(id, { status: 'expired', plan: existing.get(id)?.plan ?? 'developer' });
    return { id, status: 'expired', customer, livemode: false };
  });
}

async function checkoutRow(accountId: string) {
  return (
    await pool.query<{
      plan: string;
      checkout_idempotency_key: string | null;
      checkout_session_id: string | null;
      stripe_subscription_id: string | null;
      subscription_status: string | null;
    }>(
      `SELECT plan,checkout_idempotency_key,checkout_session_id,stripe_subscription_id,subscription_status
         FROM billing_accounts WHERE account_id=$1`,
      [accountId],
    )
  ).rows[0]!;
}

it('plan change while a checkout is open clears the reservation and switches the live subscription', async () => {
  const { id: accountId, customer } = await freeAccount();
  const sessions = new Map<string, { status: string; plan: string }>();
  mockCheckoutProvider(sessions, customer);
  const opened = await createCheckout(accountId, 'developer');
  expect(opened).toEqual({ url: `https://checkout.example.test/${[...sessions.keys()][0]}` });
  expect(await checkoutRow(accountId)).toMatchObject({ plan: 'free' });
  expect((await checkoutRow(accountId)).checkout_session_id).toMatch(/^cs_open_/);

  // The user finishes checkout in another tab; the browser tab that opened the session is stale.
  await deliver(accountId, customer, 'team');
  const afterWebhook = await checkoutRow(accountId);
  expect(afterWebhook).toMatchObject({
    plan: 'team',
    checkout_idempotency_key: null,
    checkout_session_id: null,
    subscription_status: 'active',
  });

  // A second plan change from the stale console must update the live subscription, not reuse or
  // expire any checkout session.
  stripeMocks.subscriptionRetrieve.mockResolvedValue({
    ...subscription(accountId, customer, 'team'),
  });
  stripeMocks.subscriptionUpdate.mockResolvedValue({
    ...subscription(accountId, customer, 'developer'),
  });
  const switched = await createCheckout(accountId, 'developer');
  expect(switched).toEqual({ updated: true });
  expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(1);
  expect(stripeMocks.checkoutExpire).not.toHaveBeenCalled();
  expect(stripeMocks.subscriptionUpdate).toHaveBeenCalledTimes(1);
  const finalRow = await checkoutRow(accountId);
  expect(finalRow).toMatchObject({
    plan: 'developer',
    checkout_idempotency_key: null,
    checkout_session_id: null,
  });
  expect(finalRow.stripe_subscription_id).toBe(`sub_${accountId.replaceAll('-', '')}`);
});

it('webhook and a concurrent plan-change checkout converge on one plan and one subscription update', async () => {
  const { id: accountId, customer } = await freeAccount();
  const sessions = new Map<string, { status: string; plan: string }>();
  mockCheckoutProvider(sessions, customer);
  await createCheckout(accountId, 'developer');

  stripeMocks.subscriptionRetrieve.mockResolvedValue({
    ...subscription(accountId, customer, 'team'),
  });
  stripeMocks.subscriptionUpdate.mockResolvedValue({
    ...subscription(accountId, customer, 'team'),
  });
  const [webhookSettled, checkoutSettled] = await Promise.allSettled([
    deliver(accountId, customer, 'team'),
    createCheckout(accountId, 'team'),
  ]);
  expect(webhookSettled.status).toBe('fulfilled');
  expect(checkoutSettled.status).toBe('fulfilled');
  const row = await checkoutRow(accountId);
  expect(row.plan).toBe('team');
  expect(row.checkout_idempotency_key).toBeNull();
  expect(row.checkout_session_id).toBeNull();
  // The update, when issued, targets the one subscription and reuses one idempotency key.
  for (const call of stripeMocks.subscriptionUpdate.mock.calls) {
    expect(call[0] as string).toBe(`sub_${accountId.replaceAll('-', '')}`);
  }
  expect(
    new Set(
      stripeMocks.subscriptionUpdate.mock.calls.map(
        (call) => (call[2] as { idempotencyKey: string }).idempotencyKey,
      ),
    ).size,
  ).toBeLessThanOrEqual(1);
});

it('cancellation while a checkout is open frees the plan and the next checkout starts fresh', async () => {
  const { id: accountId, customer } = await freeAccount();
  const sessions = new Map<string, { status: string; plan: string }>();
  mockCheckoutProvider(sessions, customer);
  await createCheckout(accountId, 'developer');
  const firstSession = (await checkoutRow(accountId)).checkout_session_id;

  await deliver(accountId, customer, 'developer', 'canceled');
  expect(await checkoutRow(accountId)).toMatchObject({
    plan: 'free',
    subscription_status: 'canceled',
    checkout_idempotency_key: null,
    checkout_session_id: null,
  });

  const reopened = await createCheckout(accountId, 'team');
  const secondRow = await checkoutRow(accountId);
  expect(reopened).toEqual({ url: `https://checkout.example.test/${[...sessions.keys()][1]}` });
  expect(secondRow.checkout_session_id).not.toBe(firstSession);
  expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
  expect(sessions.get(secondRow.checkout_session_id!)?.plan).toBe('team');

  const summary = await billingSummary(accountId);
  const meters = await pool.query<{ cents: string }>(
    'SELECT COALESCE(sum(cents),0)::text AS cents FROM billing_meter_reports WHERE account_id=$1',
    [accountId],
  );
  expect(meters.rows[0]!.cents).toBe(summary.overageCents);
});

it('completing a different checkout while one is open expires the abandoned session instead of orphaning it', async () => {
  const { id: accountId, customer } = await freeAccount();
  const sessions = new Map<string, { status: string; plan: string }>();
  mockCheckoutProvider(sessions, customer);
  await createCheckout(accountId, 'developer');
  const abandoned = (await checkoutRow(accountId)).checkout_session_id!;
  expect(sessions.get(abandoned)?.status).toBe('open');

  stripeMocks.subscriptionRetrieve.mockResolvedValueOnce({
    ...subscription(accountId, customer, 'team'),
  });
  await processStripeWebhook(
    JSON.stringify({
      id: `evt_${randomUUID()}`,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_completed_elsewhere',
          customer,
          subscription: `sub_${accountId.replaceAll('-', '')}`,
          mode: 'subscription',
          client_reference_id: accountId,
        },
      },
    }),
    'sig',
  );

  const row = await checkoutRow(accountId);
  expect(row).toMatchObject({ plan: 'team', checkout_session_id: null });
  // The earlier open session is still completable in Stripe and would create a second paid
  // subscription, so it must be expired when the account moves to the new subscription.
  expect(sessions.get(abandoned)?.status).toBe('expired');
  expect(stripeMocks.checkoutExpire).toHaveBeenCalledWith(
    abandoned,
    {},
    { idempotencyKey: expect.stringContaining(abandoned) },
  );
});
