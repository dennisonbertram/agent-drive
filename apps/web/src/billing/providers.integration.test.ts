import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { handleApiRequest } from '../api/handler';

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
  checkoutList: vi.fn(),
  subscriptionList: vi.fn(),
  subscriptionCancel: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: class StripeMock {
    webhooks = { constructEvent: stripeMocks.constructEvent };
    prices = { retrieve: stripeMocks.priceRetrieve };
    billing = { meters: { retrieve: stripeMocks.meterRetrieve } };
    customers = { retrieve: stripeMocks.customerRetrieve };
    subscriptions = {
      retrieve: stripeMocks.subscriptionRetrieve,
      update: stripeMocks.subscriptionUpdate,
      list: stripeMocks.subscriptionList,
      cancel: stripeMocks.subscriptionCancel,
    };
    checkout = {
      sessions: {
        create: stripeMocks.checkoutCreate,
        retrieve: stripeMocks.checkoutRetrieve,
        expire: stripeMocks.checkoutExpire,
        list: stripeMocks.checkoutList,
      },
    };
  },
}));

import { closeStripeBillingForDeletion, createCheckout, processStripeWebhook } from './providers';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const accountId = randomUUID();
const stripeCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
const checkoutAccountId = randomUUID();
const checkoutCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
const quotaAccountId = randomUUID();
const quotaCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
const tierAccountId = randomUUID();
const tierCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
const tierSubscriptionId = `sub_${randomUUID().replaceAll('-', '')}`;
const s3Bucket = process.env.S3_BUCKET ?? 'agent-drive-local';
const storage = new S3Client({
  endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000',
  region: process.env.S3_REGION ?? 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? 'agent_drive_local',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? 'agent_drive_local_secret',
  },
});
let realStripe: typeof import('stripe').default;
const activeEventId = `evt_active_${randomUUID().replaceAll('-', '')}`;
const staleEventId = `evt_stale_${randomUUID().replaceAll('-', '')}`;
const duplicateTime = 1_800_000_000;
const planPrices = {
  price_developer_fixture: {
    id: 'price_developer_fixture',
    active: true,
    livemode: false,
    currency: 'usd',
    unit_amount: 2000,
    billing_scheme: 'per_unit',
    transform_quantity: null,
    tiers_mode: null,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
  },
  price_team_fixture: {
    id: 'price_team_fixture',
    active: true,
    livemode: false,
    currency: 'usd',
    unit_amount: 20000,
    billing_scheme: 'per_unit',
    transform_quantity: null,
    tiers_mode: null,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
  },
  price_usage_fixture: {
    id: 'price_usage_fixture',
    active: true,
    livemode: false,
    currency: 'usd',
    unit_amount: 1,
    billing_scheme: 'per_unit',
    transform_quantity: null,
    tiers_mode: null,
    recurring: {
      interval: 'month',
      interval_count: 1,
      usage_type: 'metered',
      meter: 'mtr_usage_fixture',
    },
  },
};
const stripeCollection = <T>(items: T[]) => ({
  async *[Symbol.asyncIterator]() {
    yield* items;
  },
});

beforeAll(async () => {
  realStripe = (await vi.importActual<typeof import('stripe')>('stripe')).default;
  (Stripe as unknown as { errors: typeof realStripe.errors }).errors = realStripe.errors;
  for (const [name, value] of Object.entries({
    STRIPE_SECRET_KEY: 'sk_test_webhook_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_webhook_fixture',
    STRIPE_DEVELOPER_PRICE_ID: 'price_developer_fixture',
    STRIPE_TEAM_PRICE_ID: 'price_team_fixture',
    STRIPE_USAGE_PRICE_ID: 'price_usage_fixture',
    STRIPE_METER_EVENT_NAME: 'agent_drive_usage',
    AGENT_DRIVE_PUBLIC_URL: 'https://billing.example.test',
    S3_LOGS_BUCKET: 'billing-access-logs',
    S3_LOGS_PREFIX: 'production/',
    BILLING_DRIVE_MONTH_CENTS: '200',
    BILLING_STORAGE_GIB_MONTH_CENTS: '5',
    BILLING_EGRESS_GIB_CENTS: '15',
    BILLING_OPERATIONS_1000_CENTS: '1',
  }))
    vi.stubEnv(name, value);
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  const staleAccounts = await pool.query<{ id: string }>(
    `SELECT id FROM accounts
      WHERE name LIKE 'stripe-webhook-%' OR name LIKE 'stripe-checkout-%'
         OR name LIKE 'stripe-quota-%' OR name LIKE 'stripe-tier-%'`,
  );
  if (staleAccounts.rowCount) {
    const staleIds = staleAccounts.rows.map(({ id }) => id);
    await pool.query(
      `DELETE FROM file_events WHERE drive_id IN (
        SELECT id FROM drives WHERE account_id = ANY($1::uuid[])
      )`,
      [staleIds],
    );
    await pool.query(
      `DELETE FROM versions WHERE drive_id IN (
        SELECT id FROM drives WHERE account_id = ANY($1::uuid[])
      )`,
      [staleIds],
    );
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [staleIds]);
  }
  await pool.query('INSERT INTO accounts (id, name) VALUES ($1,$2)', [
    accountId,
    `stripe-webhook-${randomUUID()}`,
  ]);
  await pool.query(
    `INSERT INTO billing_accounts (account_id, stripe_customer_id)
     VALUES ($1,$2)`,
    [accountId, stripeCustomerId],
  );
  await pool.query('INSERT INTO accounts (id, name) VALUES ($1,$2)', [
    checkoutAccountId,
    `stripe-checkout-${randomUUID()}`,
  ]);
  await pool.query('INSERT INTO billing_accounts (account_id, stripe_customer_id) VALUES ($1,$2)', [
    checkoutAccountId,
    checkoutCustomerId,
  ]);
  await pool.query('INSERT INTO accounts (id, name) VALUES ($1,$2)', [
    quotaAccountId,
    `stripe-quota-${randomUUID()}`,
  ]);
  await pool.query(
    `INSERT INTO billing_accounts (account_id, plan, stripe_customer_id)
     VALUES ($1,'free',$2)`,
    [quotaAccountId, quotaCustomerId],
  );
  await pool.query('INSERT INTO accounts (id, name) VALUES ($1,$2)', [
    tierAccountId,
    `stripe-tier-${randomUUID()}`,
  ]);
  await pool.query(
    `INSERT INTO billing_accounts
       (account_id,plan,subscription_status,stripe_customer_id,stripe_subscription_id)
     VALUES ($1,'developer','active',$2,$3)`,
    [tierAccountId, tierCustomerId, tierSubscriptionId],
  );
  stripeMocks.priceRetrieve.mockImplementation(
    async (id: string) => planPrices[id as keyof typeof planPrices],
  );
  stripeMocks.meterRetrieve.mockResolvedValue({
    event_name: 'agent_drive_usage',
    livemode: false,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
    status: 'active',
  });
  stripeMocks.customerRetrieve.mockImplementation(async (id: string) => ({
    id,
    deleted: false,
    livemode: false,
    metadata: {},
  }));
  stripeMocks.subscriptionRetrieve.mockImplementation(async (id: string) => ({
    id,
    customer: stripeCustomerId,
    metadata: { accountId },
    status: id === 'sub_old_fixture' ? 'canceled' : 'active',
    items: {
      data: [
        { id: 'si_base_fixture', price: { id: 'price_developer_fixture' }, quantity: 1 },
        { id: 'si_usage_fixture', price: { id: 'price_usage_fixture' }, quantity: 1 },
      ],
    },
  }));
});

it('verifies a real Stripe signature and reconciles modern invoice subscription linkage', async () => {
  const event = JSON.parse(
    readFileSync(
      resolve(process.cwd(), 'apps/web/src/billing/fixtures/invoice.payment.succeeded.modern.json'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  event.id = `evt_invoice_${randomUUID().replaceAll('-', '')}`;
  event.created = duplicateTime + 100;
  const data = event.data as { object: Record<string, unknown> };
  data.object.customer = stripeCustomerId;
  const parent = data.object.parent as { subscription_details: { subscription: string } };
  parent.subscription_details.subscription = 'sub_developer_fixture';
  const payload = JSON.stringify(event);
  stripeMocks.constructEvent.mockImplementation((body: string, signature: string, secret: string) =>
    realStripe.webhooks.constructEvent(body, signature, secret),
  );
  const signature = realStripe.webhooks.generateTestHeaderString({
    payload,
    secret: 'whsec_webhook_fixture',
  });
  await expect(processStripeWebhook(payload, signature)).resolves.toEqual({ received: true });
});

it('upgrades the same Free drive after a signed Developer webhook clears its storage allowance', async () => {
  const managerToken = `adk_${randomBytes(32).toString('base64url')}`;
  const managerAgent = await pool.query<{ id: string }>(
    'INSERT INTO agents (account_id, name) VALUES ($1,$2) RETURNING id',
    [quotaAccountId, `quota-manager-${randomUUID()}`],
  );
  await pool.query(
    `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
     VALUES ($1,$2,'quota-manager',$3,'{}'::uuid[],ARRAY['manage']::text[])`,
    [
      quotaAccountId,
      managerAgent.rows[0]!.id,
      createHash('sha256').update(managerToken).digest('hex'),
    ],
  );
  const callApi = (token: string, path: string, method: string, body?: unknown) =>
    handleApiRequest(
      new Request(`http://localhost:3000/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const driveResponse = await callApi(managerToken, '/drives', 'POST', {
    name: `free-default-${randomUUID()}`,
  });
  expect(driveResponse.status).toBe(200);
  const drive = (await driveResponse.json()) as { id: string };
  expect(
    (
      await pool.query<{ quota_bytes: string }>(
        'SELECT quota_bytes::text FROM drives WHERE id=$1',
        [drive.id],
      )
    ).rows[0]!.quota_bytes,
  ).toBe(String(Number.MAX_SAFE_INTEGER));
  const writeToken = `adk_${randomBytes(32).toString('base64url')}`;
  await pool.query(
    `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
     VALUES ($1,$2,'quota-writer',$3,ARRAY[$4]::uuid[],ARRAY['write']::text[])`,
    [
      quotaAccountId,
      managerAgent.rows[0]!.id,
      createHash('sha256').update(writeToken).digest('hex'),
      drive.id,
    ],
  );
  const file = await pool.query<{ id: string }>(
    `INSERT INTO files (drive_id,path) VALUES ($1,'/synthetic-limit.bin') RETURNING id`,
    [drive.id],
  );
  const version = await pool.query<{ id: string }>(
    `INSERT INTO versions (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
     VALUES ($1,$2,$3,$4,'opaque-wrapped-key',$5) RETURNING id`,
    [
      file.rows[0]!.id,
      drive.id,
      `objects/quota-fixture/${randomUUID()}`,
      String(5n * 1024n ** 3n),
      managerAgent.rows[0]!.id,
    ],
  );
  await pool.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [
    file.rows[0]!.id,
    version.rows[0]!.id,
  ]);

  const blocked = await callApi(writeToken, `/drives/${drive.id}/put`, 'POST', {
    path: '/tiny.bin',
    ciphertextSize: 1,
    wrappedKey: 'opaque-wrapped-key',
  });
  expect(blocked.status).toBe(402);
  expect((await blocked.json()).error.upgradeUrl).toContain('/console/billing');

  const event = JSON.parse(
    readFileSync(
      resolve(process.cwd(), 'apps/web/src/billing/fixtures/customer.subscription.updated.json'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  event.id = `evt_quota_${randomUUID().replaceAll('-', '')}`;
  event.created = Math.floor(Date.now() / 1000);
  const eventData = event.data as { object: Record<string, unknown> };
  eventData.object.id = 'sub_quota_fixture';
  eventData.object.customer = quotaCustomerId;
  eventData.object.metadata = { accountId: quotaAccountId };
  stripeMocks.subscriptionRetrieve.mockImplementation(async (id: string) => ({
    id,
    customer: id === 'sub_quota_fixture' ? quotaCustomerId : stripeCustomerId,
    metadata: { accountId: id === 'sub_quota_fixture' ? quotaAccountId : accountId },
    status: 'active',
    items: {
      data: [
        { id: 'si_quota_base', price: { id: 'price_developer_fixture' }, quantity: 1 },
        { id: 'si_quota_usage', price: { id: 'price_usage_fixture' }, quantity: 1 },
      ],
    },
  }));
  stripeMocks.constructEvent.mockImplementation((body: string, signature: string, secret: string) =>
    realStripe.webhooks.constructEvent(body, signature, secret),
  );
  const payload = JSON.stringify(event);
  const signature = realStripe.webhooks.generateTestHeaderString({
    payload,
    secret: 'whsec_webhook_fixture',
  });
  await processStripeWebhook(payload, signature);

  const accepted = await callApi(writeToken, `/drives/${drive.id}/put`, 'POST', {
    path: '/tiny.bin',
    ciphertextSize: 1,
    wrappedKey: 'opaque-wrapped-key',
  });
  expect(accepted.status).toBe(201);
  const intent = (await accepted.json()) as { intentId: string; uploadUrl: string };
  const upload = await fetch(intent.uploadUrl, { method: 'PUT', body: new Uint8Array([1]) });
  expect(upload.ok).toBe(true);
  const committed = await callApi(writeToken, `/drives/${drive.id}/commit`, 'POST', {
    intentId: intent.intentId,
  });
  expect(committed.status).toBe(201);
  expect(
    (
      await pool.query<{ plan: string }>('SELECT plan FROM billing_accounts WHERE account_id=$1', [
        quotaAccountId,
      ])
    ).rows[0]!.plan,
  ).toBe('developer');
});

afterAll(async () => {
  await pool.query('DELETE FROM stripe_events WHERE id = ANY($1::text[])', [
    [activeEventId, staleEventId],
  ]);
  const objects = await pool.query<{ object_key: string }>(
    `SELECT v.object_key FROM versions v JOIN drives d ON d.id = v.drive_id
      WHERE d.account_id = $1`,
    [quotaAccountId],
  );
  await Promise.all(
    objects.rows.map((row) =>
      storage.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: row.object_key })),
    ),
  );
  await pool.query(
    'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id=$1)',
    [quotaAccountId],
  );
  await pool.query(
    'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id=$1)',
    [quotaAccountId],
  );
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [
    [accountId, checkoutAccountId, quotaAccountId, tierAccountId],
  ]);
  await pool.end();
  storage.destroy();
  vi.unstubAllEnvs();
});

it('reconciles signed subscription events from current Stripe state and ignores stale subscriptions', async () => {
  stripeMocks.constructEvent.mockReturnValue({
    id: activeEventId,
    created: duplicateTime,
    livemode: false,
    type: 'customer.subscription.updated',
    data: { object: { id: 'sub_developer_fixture', customer: stripeCustomerId } },
  });
  await processStripeWebhook('active fixture body', 'valid-fixture-signature');
  await processStripeWebhook('active fixture body', 'valid-fixture-signature');
  let billing = await pool.query(
    `SELECT plan, subscription_status, stripe_subscription_id
       FROM billing_accounts WHERE account_id = $1`,
    [accountId],
  );
  expect(billing.rows[0]).toEqual({
    plan: 'developer',
    subscription_status: 'active',
    stripe_subscription_id: 'sub_developer_fixture',
  });
  expect(
    (await pool.query('SELECT id FROM stripe_events WHERE id = $1', [activeEventId])).rows,
  ).toHaveLength(1);

  stripeMocks.constructEvent.mockReturnValue({
    id: staleEventId,
    created: duplicateTime + 10,
    livemode: false,
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_old_fixture', customer: stripeCustomerId } },
  });
  await processStripeWebhook('stale fixture body', 'valid-fixture-signature');
  billing = await pool.query(
    `SELECT plan, subscription_status, stripe_subscription_id
       FROM billing_accounts WHERE account_id = $1`,
    [accountId],
  );
  expect(billing.rows[0]).toEqual({
    plan: 'developer',
    subscription_status: 'active',
    stripe_subscription_id: 'sub_developer_fixture',
  });
  expect(
    (await pool.query('SELECT id FROM stripe_events WHERE id = $1', [staleEventId])).rows,
  ).toHaveLength(1);
});

it('acknowledges supported events for unmapped or incomplete foreign objects without writing', async () => {
  const foreignCustomer = `cus_foreign_${randomUUID().replaceAll('-', '')}`;
  const foreignSubscription = `sub_foreign_${randomUUID().replaceAll('-', '')}`;
  const cases: [string, Record<string, unknown>][] = [
    [
      'checkout.session.completed',
      {
        id: 'cs_foreign',
        customer: foreignCustomer,
        subscription: foreignSubscription,
        mode: 'subscription',
        client_reference_id: randomUUID(),
      },
    ],
    ['customer.subscription.created', { id: foreignSubscription, customer: foreignCustomer }],
    ['customer.subscription.updated', { id: foreignSubscription, customer: foreignCustomer }],
    ['customer.subscription.deleted', { id: foreignSubscription, customer: foreignCustomer }],
    [
      'invoice.payment_succeeded',
      {
        id: 'in_foreign_succeeded',
        customer: foreignCustomer,
        parent: {
          type: 'subscription_details',
          subscription_details: { subscription: foreignSubscription },
        },
      },
    ],
    [
      'invoice.payment_failed',
      {
        id: 'in_foreign_failed',
        customer: foreignCustomer,
        parent: {
          type: 'subscription_details',
          subscription_details: { subscription: foreignSubscription },
        },
      },
    ],
    ['checkout.session.completed', { id: 'cs_foreign_incomplete', mode: 'payment' }],
    ['invoice.payment_succeeded', { id: 'in_foreign_incomplete', customer: foreignCustomer }],
    ['customer.subscription.updated', { customer: foreignCustomer }],
  ];
  const eventsBefore = (
    await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM stripe_events')
  ).rows[0]!.n;
  const retrievesBefore = stripeMocks.subscriptionRetrieve.mock.calls.length;

  for (const [type, object] of cases) {
    stripeMocks.constructEvent.mockReturnValue({
      id: `evt_foreign_${randomUUID().replaceAll('-', '')}`,
      created: duplicateTime + 500,
      livemode: false,
      type,
      data: { object },
    });
    await expect(
      processStripeWebhook('foreign fixture body', 'valid-fixture-signature'),
    ).resolves.toEqual({ received: true });
  }

  const eventsAfter = (
    await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM stripe_events')
  ).rows[0]!.n;
  expect(eventsAfter).toBe(eventsBefore);
  expect(stripeMocks.subscriptionRetrieve.mock.calls.length).toBe(retrievesBefore);
});

it('uses a persisted checkout idempotency key for concurrent session creation', async () => {
  let releaseSession: (session: { id: string; url: string }) => void = () => undefined;
  const sessionPromise = new Promise<{ id: string; url: string }>((resolveSession) => {
    releaseSession = resolveSession;
  });
  stripeMocks.checkoutCreate.mockReturnValue(sessionPromise);

  const first = createCheckout(checkoutAccountId, 'developer');
  await vi.waitFor(() => expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(1));
  const second = createCheckout(checkoutAccountId, 'developer');
  await vi.waitFor(() => expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2));
  releaseSession({ id: 'cs_fixture', url: 'https://checkout.example.test/session' });
  expect(await Promise.all([first, second])).toEqual([
    { url: 'https://checkout.example.test/session' },
    { url: 'https://checkout.example.test/session' },
  ]);

  const [firstParams, firstOptions] = stripeMocks.checkoutCreate.mock.calls[0]!;
  const [secondParams, secondOptions] = stripeMocks.checkoutCreate.mock.calls[1]!;
  expect(firstParams).toMatchObject({
    mode: 'subscription',
    customer: checkoutCustomerId,
    client_reference_id: checkoutAccountId,
    line_items: [
      { price: 'price_developer_fixture', quantity: 1 },
      { price: 'price_usage_fixture' },
    ],
    metadata: {
      accountId: checkoutAccountId,
      checkoutIdempotencyKey: expect.stringMatching(/^checkout\/v4\//u),
      plan: 'developer',
      app: 'agent-drive',
    },
    subscription_data: {
      proration_behavior: 'create_prorations',
      metadata: { accountId: checkoutAccountId, plan: 'developer', app: 'agent-drive' },
      billing_cycle_anchor: expect.any(Number),
      billing_mode: { type: 'classic' },
    },
    success_url: 'https://billing.example.test/console/billing?checkout=success',
    cancel_url: 'https://billing.example.test/console/billing?checkout=cancelled',
    branding_settings: {
      display_name: 'Agent Drive',
      icon: { type: 'url', url: 'https://billing.example.test/icon.svg' },
    },
  });
  expect(secondParams).toEqual(firstParams);
  expect(firstOptions.idempotencyKey).toMatch(/^checkout\/v4\//u);
  expect(secondOptions.idempotencyKey).toBe(firstOptions.idempotencyKey);
  expect(
    (
      await pool.query('SELECT checkout_session_id FROM billing_accounts WHERE account_id = $1', [
        checkoutAccountId,
      ])
    ).rows[0].checkout_session_id,
  ).toBe('cs_fixture');
});

it('expires an abandoned Developer checkout before switching plans and rejects completed sessions', async () => {
  await pool.query(
    `UPDATE billing_accounts
        SET checkout_idempotency_key = NULL, checkout_session_id = NULL, checkout_created_at = NULL
      WHERE account_id = $1`,
    [checkoutAccountId],
  );
  stripeMocks.checkoutCreate.mockReset();
  stripeMocks.checkoutRetrieve.mockReset();
  stripeMocks.checkoutExpire.mockReset();
  stripeMocks.checkoutCreate.mockImplementation(async (params) => {
    const developer = params.line_items[0]!.price === 'price_developer_fixture';
    return {
      id: developer ? 'cs_abandoned_developer' : 'cs_replacement_team',
      url: developer
        ? 'https://checkout.example.test/developer'
        : 'https://checkout.example.test/team',
    };
  });
  stripeMocks.checkoutRetrieve.mockImplementation(async (id: string) =>
    id === 'cs_abandoned_developer'
      ? { id, status: 'open', url: 'https://checkout.example.test/developer' }
      : { id, status: 'complete', url: 'https://checkout.example.test/team' },
  );
  stripeMocks.checkoutExpire.mockResolvedValue({
    id: 'cs_abandoned_developer',
    status: 'expired',
  });

  try {
    await expect(createCheckout(checkoutAccountId, 'developer')).resolves.toEqual({
      url: 'https://checkout.example.test/developer',
    });
    await expect(createCheckout(checkoutAccountId, 'team')).resolves.toEqual({
      url: 'https://checkout.example.test/team',
    });

    expect(stripeMocks.checkoutExpire).toHaveBeenCalledWith(
      'cs_abandoned_developer',
      {},
      { idempotencyKey: 'checkout-expire/cs_abandoned_developer' },
    );
    expect(stripeMocks.checkoutExpire.mock.invocationCallOrder[0]).toBeLessThan(
      stripeMocks.checkoutCreate.mock.invocationCallOrder[1]!,
    );
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
    expect(stripeMocks.checkoutCreate.mock.calls[0]![0].line_items[0]).toMatchObject({
      price: 'price_developer_fixture',
    });
    expect(stripeMocks.checkoutCreate.mock.calls[1]![0].line_items[0]).toMatchObject({
      price: 'price_team_fixture',
    });

    await expect(createCheckout(checkoutAccountId, 'developer')).rejects.toMatchObject({
      code: 'conflict',
      message: 'Checkout completed; subscription status is being updated.',
    });
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
    expect(stripeMocks.checkoutExpire).toHaveBeenCalledTimes(1);
  } finally {
    await pool.query(
      `UPDATE billing_accounts
          SET checkout_idempotency_key = NULL, checkout_session_id = NULL, checkout_created_at = NULL
        WHERE account_id = $1`,
      [checkoutAccountId],
    );
    stripeMocks.checkoutCreate.mockReset();
    stripeMocks.checkoutRetrieve.mockReset();
    stripeMocks.checkoutExpire.mockReset();
  }
});

it('requires resuming the original plan when a persisted checkout session ID is missing', async () => {
  const idempotencyKey = `checkout/${checkoutAccountId}/developer/unknown-session`;
  await pool.query(
    `UPDATE billing_accounts
        SET checkout_idempotency_key = $2, checkout_session_id = NULL, checkout_created_at = now()
      WHERE account_id = $1`,
    [checkoutAccountId, idempotencyKey],
  );
  stripeMocks.checkoutCreate.mockReset();

  try {
    await expect(createCheckout(checkoutAccountId, 'team')).rejects.toMatchObject({
      code: 'conflict',
      message: 'Resume the previous plan checkout before changing plans.',
    });
    expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
  } finally {
    await pool.query(
      `UPDATE billing_accounts
          SET checkout_idempotency_key = NULL, checkout_session_id = NULL, checkout_created_at = NULL
        WHERE account_id = $1`,
      [checkoutAccountId],
    );
    stripeMocks.checkoutCreate.mockReset();
  }
});

it('recovers a month-boundary anchor validation error with the same checkout key', async () => {
  const originalCreatedAt = new Date('2026-01-31T23:50:00.000Z');
  const now = new Date('2026-02-01T00:05:00.000Z');
  const idempotencyKey = `checkout/${checkoutAccountId}/developer/month-boundary`;
  await pool.query(
    `UPDATE billing_accounts
        SET checkout_idempotency_key = $2, checkout_session_id = NULL, checkout_created_at = $3
      WHERE account_id = $1`,
    [checkoutAccountId, idempotencyKey, originalCreatedAt],
  );
  const anchorError = Object.assign(new Error('billing cycle anchor is in the past'), {
    type: 'StripeInvalidRequestError',
    param: 'subscription_data[billing_cycle_anchor]',
  });
  stripeMocks.checkoutCreate.mockReset();
  stripeMocks.checkoutCreate.mockRejectedValueOnce(anchorError).mockResolvedValueOnce({
    id: 'cs_month_boundary_recovered',
    url: 'https://checkout.example.test/recovered',
  });
  vi.useFakeTimers({ toFake: ['Date'] });

  try {
    vi.setSystemTime(now);
    await expect(createCheckout(checkoutAccountId, 'developer')).resolves.toEqual({
      url: 'https://checkout.example.test/recovered',
    });

    const [firstParams, firstOptions] = stripeMocks.checkoutCreate.mock.calls[0]!;
    const [secondParams, secondOptions] = stripeMocks.checkoutCreate.mock.calls[1]!;
    expect(firstParams.subscription_data.billing_cycle_anchor).toBe(
      Math.floor(Date.UTC(2026, 1, 1) / 1000),
    );
    expect(firstParams.subscription_data.billing_cycle_anchor).toBeLessThan(now.getTime() / 1000);
    expect(secondParams.subscription_data.billing_cycle_anchor).toBe(
      Math.floor(Date.UTC(2026, 2, 1) / 1000),
    );
    expect(secondParams.subscription_data.billing_cycle_anchor).toBeGreaterThan(
      now.getTime() / 1000,
    );
    expect(firstOptions.idempotencyKey).toBe(idempotencyKey);
    expect(secondOptions.idempotencyKey).toBe(idempotencyKey);
    expect(firstParams).not.toHaveProperty('metadata');
    expect(secondParams).not.toHaveProperty('metadata');

    const recovered = await pool.query<{
      checkout_idempotency_key: string;
      checkout_session_id: string;
      checkout_created_at: Date;
    }>(
      `SELECT checkout_idempotency_key, checkout_session_id, checkout_created_at
         FROM billing_accounts WHERE account_id = $1`,
      [checkoutAccountId],
    );
    expect(recovered.rows[0]).toEqual({
      checkout_idempotency_key: idempotencyKey,
      checkout_session_id: 'cs_month_boundary_recovered',
      checkout_created_at: now,
    });
  } finally {
    vi.useRealTimers();
    await pool.query(
      `UPDATE billing_accounts
          SET checkout_idempotency_key = NULL, checkout_session_id = NULL, checkout_created_at = NULL
        WHERE account_id = $1`,
      [checkoutAccountId],
    );
    stripeMocks.checkoutCreate.mockReset();
  }
});

it.each([
  [
    'an unrelated Stripe validation error',
    Object.assign(new Error('unrelated parameter is invalid'), {
      type: 'StripeInvalidRequestError',
      param: 'subscription_data[trial_end]',
    }),
  ],
  ['a network error', new Error('connection reset')],
])('does not renew the checkout reservation after %s', async (_label, failure) => {
  const originalCreatedAt = new Date('2026-01-31T23:50:00.000Z');
  const now = new Date('2026-02-01T00:05:00.000Z');
  const idempotencyKey = `checkout/${checkoutAccountId}/developer/fail-safe`;
  await pool.query(
    `UPDATE billing_accounts
        SET checkout_idempotency_key = $2, checkout_session_id = NULL, checkout_created_at = $3
      WHERE account_id = $1`,
    [checkoutAccountId, idempotencyKey, originalCreatedAt],
  );
  stripeMocks.checkoutCreate.mockReset();
  stripeMocks.checkoutCreate.mockRejectedValueOnce(failure);
  vi.useFakeTimers({ toFake: ['Date'] });

  try {
    vi.setSystemTime(now);
    await expect(createCheckout(checkoutAccountId, 'developer')).rejects.toBe(failure);
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(1);
    const unchanged = await pool.query<{
      checkout_idempotency_key: string;
      checkout_session_id: string | null;
      checkout_created_at: Date;
    }>(
      `SELECT checkout_idempotency_key, checkout_session_id, checkout_created_at
         FROM billing_accounts WHERE account_id = $1`,
      [checkoutAccountId],
    );
    expect(unchanged.rows[0]).toEqual({
      checkout_idempotency_key: idempotencyKey,
      checkout_session_id: null,
      checkout_created_at: originalCreatedAt,
    });
  } finally {
    vi.useRealTimers();
    await pool.query(
      `UPDATE billing_accounts
          SET checkout_idempotency_key = NULL, checkout_session_id = NULL, checkout_created_at = NULL
        WHERE account_id = $1`,
      [checkoutAccountId],
    );
    stripeMocks.checkoutCreate.mockReset();
  }
});

it('updates the existing base item for a paid-tier change and makes repeated targets a no-op', async () => {
  let tier: 'developer' | 'team' = 'developer';
  const subscription = () => ({
    id: tierSubscriptionId,
    customer: tierCustomerId,
    status: 'active',
    items: {
      data: [
        {
          id: 'si_tier_base',
          price: { id: tier === 'developer' ? 'price_developer_fixture' : 'price_team_fixture' },
          quantity: 1,
        },
        { id: 'si_tier_usage', price: { id: 'price_usage_fixture' }, quantity: 1 },
      ],
    },
  });
  stripeMocks.subscriptionRetrieve.mockImplementation(async () => subscription());
  stripeMocks.subscriptionUpdate.mockImplementation(async () => {
    tier = 'team';
    return subscription();
  });

  await expect(createCheckout(tierAccountId, 'team')).resolves.toEqual({ updated: true });
  expect(stripeMocks.subscriptionUpdate).toHaveBeenCalledTimes(1);
  expect(stripeMocks.subscriptionUpdate).toHaveBeenCalledWith(
    tierSubscriptionId,
    {
      items: [{ id: 'si_tier_base', price: 'price_team_fixture', quantity: 1 }],
      proration_behavior: 'create_prorations',
      payment_behavior: 'error_if_incomplete',
    },
    { idempotencyKey: expect.stringMatching(/^tier-change\//u) },
  );
  await expect(createCheckout(tierAccountId, 'team')).resolves.toEqual({ updated: true });
  expect(stripeMocks.subscriptionUpdate).toHaveBeenCalledTimes(1);
  expect(
    (
      await pool.query<{ plan: string }>('SELECT plan FROM billing_accounts WHERE account_id=$1', [
        tierAccountId,
      ])
    ).rows[0]!.plan,
  ).toBe('team');
});

it('verifies deletion customer mode and ownership before touching billing resources', async () => {
  stripeMocks.customerRetrieve.mockResolvedValue({
    id: stripeCustomerId,
    deleted: false,
    livemode: false,
    metadata: { accountId: 'another-account' },
  });
  await expect(closeStripeBillingForDeletion(accountId, stripeCustomerId)).rejects.toMatchObject({
    code: 'internal_error',
  });
  expect(stripeMocks.checkoutList).not.toHaveBeenCalled();

  stripeMocks.customerRetrieve.mockResolvedValue({
    id: stripeCustomerId,
    deleted: false,
    livemode: true,
    metadata: { accountId },
  });
  await expect(closeStripeBillingForDeletion(accountId, stripeCustomerId)).rejects.toMatchObject({
    code: 'internal_error',
  });
  expect(stripeMocks.subscriptionList).not.toHaveBeenCalled();
  stripeMocks.customerRetrieve.mockReset();
});

it('expires a racing open session, cancels active subscriptions, and skips canceled ones', async () => {
  stripeMocks.customerRetrieve.mockResolvedValue({
    id: stripeCustomerId,
    deleted: false,
    livemode: false,
    metadata: { accountId },
  });
  stripeMocks.checkoutList.mockReturnValue(
    stripeCollection([
      {
        id: 'cs_racing_delete',
        customer: stripeCustomerId,
        livemode: false,
        status: 'open',
      },
    ]),
  );
  const expireRace = new realStripe.errors.StripeInvalidRequestError({
    type: 'invalid_request_error',
    message: 'The session completed before it could be expired.',
  });
  stripeMocks.checkoutExpire.mockRejectedValue(expireRace);
  stripeMocks.checkoutRetrieve.mockResolvedValue({
    id: 'cs_racing_delete',
    customer: stripeCustomerId,
    livemode: false,
    status: 'complete',
  });
  stripeMocks.subscriptionList.mockReturnValue(
    stripeCollection([
      {
        id: 'sub_delete_active',
        customer: stripeCustomerId,
        livemode: false,
        status: 'active',
      },
      {
        id: 'sub_delete_canceled',
        customer: stripeCustomerId,
        livemode: false,
        status: 'canceled',
      },
    ]),
  );
  stripeMocks.subscriptionCancel.mockResolvedValue({ id: 'sub_delete_active', status: 'canceled' });

  await expect(closeStripeBillingForDeletion(accountId, stripeCustomerId)).resolves.toBe(true);
  expect(stripeMocks.checkoutRetrieve).toHaveBeenCalledWith('cs_racing_delete');
  expect(stripeMocks.subscriptionCancel).toHaveBeenCalledTimes(1);
  expect(stripeMocks.subscriptionCancel).toHaveBeenCalledWith(
    'sub_delete_active',
    { invoice_now: true, prorate: true },
    { idempotencyKey: `delete-subscription/${accountId}/sub_delete_active` },
  );
});

it('leaves remaining cancellation work pending at the mutation budget and retries failures', async () => {
  stripeMocks.customerRetrieve.mockResolvedValue({
    id: stripeCustomerId,
    deleted: false,
    livemode: false,
    metadata: { accountId },
  });
  stripeMocks.checkoutList.mockReturnValue(stripeCollection([]));
  stripeMocks.subscriptionList.mockReturnValue(
    stripeCollection([
      {
        id: 'sub_delete_one',
        customer: stripeCustomerId,
        livemode: false,
        status: 'active',
      },
      {
        id: 'sub_delete_two',
        customer: stripeCustomerId,
        livemode: false,
        status: 'active',
      },
    ]),
  );
  stripeMocks.subscriptionCancel.mockResolvedValue({ status: 'canceled' });
  await expect(closeStripeBillingForDeletion(accountId, stripeCustomerId, 1)).resolves.toBe(false);
  expect(stripeMocks.subscriptionCancel).toHaveBeenCalledTimes(1);

  stripeMocks.subscriptionList.mockReturnValue(
    stripeCollection([
      {
        id: 'sub_delete_failure',
        customer: stripeCustomerId,
        livemode: false,
        status: 'active',
      },
    ]),
  );
  stripeMocks.subscriptionCancel.mockRejectedValue(
    new Error('provider details must not be hidden'),
  );
  await expect(closeStripeBillingForDeletion(accountId, stripeCustomerId)).rejects.toThrow(
    'provider details must not be hidden',
  );
  stripeMocks.customerRetrieve.mockReset();
  stripeMocks.checkoutList.mockReset();
  stripeMocks.checkoutExpire.mockReset();
  stripeMocks.checkoutRetrieve.mockReset();
  stripeMocks.subscriptionList.mockReset();
  stripeMocks.subscriptionCancel.mockReset();
});

describe('subscription events while a replacement checkout is open', () => {
  const createdAccounts: string[] = [];
  const createdEvents: string[] = [];
  let sessions = new Map<
    string,
    { status: 'open' | 'complete' | 'expired'; subscription: string | null; customer: string }
  >();
  let subscriptions = new Map<string, Record<string, unknown>>();
  let sessionCounter = 0;
  let afterSubscriptionRetrieve: (() => Promise<void>) | undefined;

  const subObject = (customer: string, plan: 'developer' | 'team', status: string) => ({
    customer,
    metadata: {},
    status,
    items: {
      data: [
        {
          id: 'si_base',
          price: { id: plan === 'team' ? 'price_team_fixture' : 'price_developer_fixture' },
          quantity: 1,
        },
        { id: 'si_usage', price: { id: 'price_usage_fixture' }, quantity: 1 },
      ],
    },
  });

  async function newAccount() {
    const id = randomUUID();
    const customer = `cus_${randomUUID().replaceAll('-', '')}`;
    await pool.query('INSERT INTO accounts (id,name) VALUES ($1,$2)', [
      id,
      `stripe-replacement-${randomUUID()}`,
    ]);
    await pool.query(
      'INSERT INTO billing_accounts (account_id,stripe_customer_id) VALUES ($1,$2)',
      [id, customer],
    );
    createdAccounts.push(id);
    return { accountId: id, customer };
  }

  async function deliver(type: string, object: Record<string, unknown>, created: number) {
    const id = `evt_replacement_${randomUUID().replaceAll('-', '')}`;
    createdEvents.push(id);
    await processStripeWebhook(
      JSON.stringify({ id, created, livemode: false, type, data: { object } }),
      'valid-fixture-signature',
    );
    return id;
  }

  const checkoutRow = async (id: string) =>
    (
      await pool.query<{
        checkout_idempotency_key: string | null;
        checkout_session_id: string | null;
      }>(
        'SELECT checkout_idempotency_key,checkout_session_id FROM billing_accounts WHERE account_id=$1',
        [id],
      )
    ).rows[0]!;

  const billingRow = async (id: string) =>
    (
      await pool.query<{
        plan: string;
        subscription_status: string | null;
        stripe_subscription_id: string | null;
        checkout_idempotency_key: string | null;
        checkout_session_id: string | null;
      }>(
        `SELECT plan,subscription_status,stripe_subscription_id,
                checkout_idempotency_key,checkout_session_id
           FROM billing_accounts WHERE account_id=$1`,
        [id],
      )
    ).rows[0]!;

  async function startCheckout(id: string) {
    const result = await createCheckout(id, 'developer');
    return { result, sessionId: (await checkoutRow(id)).checkout_session_id! };
  }

  // Starts on a paid Developer subscription, checks it out, and then cancels it, so the account
  // is Free with the canceled subscription as its last known Stripe state.
  async function canceledOriginal(id: string, customer: string, base: number) {
    subscriptions.set('sub_original', subObject(customer, 'developer', 'active'));
    const first = await startCheckout(id);
    await deliver(
      'checkout.session.completed',
      {
        id: first.sessionId,
        customer,
        subscription: 'sub_original',
        mode: 'subscription',
        client_reference_id: id,
      },
      base + 10,
    );
    sessions.set(first.sessionId, {
      status: 'complete',
      subscription: 'sub_original',
      customer,
    });
    subscriptions.set('sub_original', subObject(customer, 'developer', 'canceled'));
    await deliver('customer.subscription.deleted', { id: 'sub_original', customer }, base + 20);
  }

  beforeEach(() => {
    sessions = new Map();
    subscriptions = new Map();
    sessionCounter = 0;
    afterSubscriptionRetrieve = undefined;
    stripeMocks.constructEvent.mockImplementation((rawBody: string) => JSON.parse(rawBody));
    stripeMocks.customerRetrieve.mockReset();
    stripeMocks.customerRetrieve.mockImplementation(async (id: string) => ({
      id,
      deleted: false,
      livemode: false,
      metadata: {},
    }));
    stripeMocks.checkoutCreate.mockReset();
    stripeMocks.checkoutCreate.mockImplementation(
      async (params: { customer: string; subscription_data: { metadata: { plan: string } } }) => {
        sessionCounter += 1;
        const id = `cs_replacement_${sessionCounter}`;
        sessions.set(id, { status: 'open', subscription: null, customer: params.customer });
        return {
          id,
          url: `https://checkout.example.test/${id}`,
          customer: params.customer,
          livemode: false,
        };
      },
    );
    stripeMocks.checkoutRetrieve.mockReset();
    stripeMocks.checkoutRetrieve.mockImplementation(async (id: string) => {
      const session = sessions.get(id);
      return {
        id,
        status: session?.status ?? 'expired',
        url: `https://checkout.example.test/${id}`,
        subscription: session?.subscription ?? null,
        customer: session?.customer ?? 'unused',
        livemode: false,
      };
    });
    stripeMocks.checkoutExpire.mockReset();
    stripeMocks.subscriptionRetrieve.mockReset();
    stripeMocks.subscriptionRetrieve.mockImplementation(async (id: string) => {
      const snapshot = {
        id,
        ...(subscriptions.get(id) ?? subObject('unused', 'developer', 'active')),
      };
      const hook = afterSubscriptionRetrieve;
      afterSubscriptionRetrieve = undefined;
      if (hook) await hook();
      return snapshot;
    });
  });

  afterEach(async () => {
    if (createdEvents.length)
      await pool.query('DELETE FROM stripe_events WHERE id = ANY($1::text[])', [createdEvents]);
    createdEvents.length = 0;
    if (createdAccounts.length)
      await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [createdAccounts]);
    createdAccounts.length = 0;
  });

  it('keeps an open replacement checkout when a late event for the canceled subscription arrives', async () => {
    const { accountId: id, customer } = await newAccount();
    const base = Math.floor(Date.now() / 1000);
    await canceledOriginal(id, customer, base);
    expect(await checkoutRow(id)).toEqual({
      checkout_idempotency_key: null,
      checkout_session_id: null,
    });

    // The customer starts a replacement checkout; its session is stored and open.
    const replacement = await startCheckout(id);
    expect(sessions.get(replacement.sessionId)?.status).toBe('open');

    // A final-invoice event for the OLD canceled subscription is delivered later.
    await deliver(
      'invoice.payment_succeeded',
      {
        id: 'in_final_original',
        customer,
        parent: {
          type: 'subscription_details',
          subscription_details: { subscription: 'sub_original' },
        },
      },
      base + 30,
    );

    // It must not forget the checkout the customer can still pay.
    expect(await checkoutRow(id)).toEqual({
      checkout_idempotency_key: expect.stringMatching(/^checkout\//u),
      checkout_session_id: replacement.sessionId,
    });
    expect(await createCheckout(id, 'developer')).toEqual({
      url: `https://checkout.example.test/${replacement.sessionId}`,
    });
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
  });

  it('applies an earlier-created completion after a later-created event for the old subscription', async () => {
    const { accountId: id, customer } = await newAccount();
    const base = Math.floor(Date.now() / 1000);
    await canceledOriginal(id, customer, base);
    const replacement = await startCheckout(id);

    // The customer pays the replacement (creating sub_new) at base+25.
    sessions.set(replacement.sessionId, {
      status: 'complete',
      subscription: 'sub_new',
      customer,
    });
    subscriptions.set('sub_new', subObject(customer, 'developer', 'active'));

    // The late event for the old canceled subscription was created at base+30 and arrives first.
    await deliver(
      'invoice.payment_succeeded',
      {
        id: 'in_final_original',
        customer,
        parent: {
          type: 'subscription_details',
          subscription_details: { subscription: 'sub_original' },
        },
      },
      base + 30,
    );

    // The completion's created (base+25) is earlier than that event, but it still applies the plan.
    await deliver(
      'checkout.session.completed',
      {
        id: replacement.sessionId,
        customer,
        subscription: 'sub_new',
        mode: 'subscription',
        client_reference_id: id,
      },
      base + 25,
    );

    expect(await billingRow(id)).toEqual({
      plan: 'developer',
      subscription_status: 'active',
      stripe_subscription_id: 'sub_new',
      checkout_idempotency_key: null,
      checkout_session_id: null,
    });
  });

  it('keeps a replacement checkout when its release races the original activation webhook', async () => {
    const { accountId: id, customer } = await newAccount();
    const base = Math.floor(Date.now() / 1000);
    const first = await startCheckout(id);
    sessions.set(first.sessionId, {
      status: 'complete',
      subscription: 'sub_race',
      customer,
    });
    subscriptions.set('sub_race', subObject(customer, 'developer', 'active'));
    let replacementSessionId: string | undefined;

    // The activation webhook fetches `active` and pauses; meanwhile the customer cancels, and a
    // checkout releases the finished session and stores a replacement.
    afterSubscriptionRetrieve = async () => {
      subscriptions.set('sub_race', subObject(customer, 'developer', 'canceled'));
      replacementSessionId = (await startCheckout(id)).sessionId;
    };

    await deliver(
      'checkout.session.completed',
      {
        id: first.sessionId,
        customer,
        subscription: 'sub_race',
        mode: 'subscription',
        client_reference_id: id,
      },
      base + 10,
    );

    expect(replacementSessionId).toBeDefined();
    expect(replacementSessionId).not.toBe(first.sessionId);
    // The stale activation must not clear the replacement the customer can still pay.
    expect(await checkoutRow(id)).toEqual({
      checkout_idempotency_key: expect.stringMatching(/^checkout\//u),
      checkout_session_id: replacementSessionId,
    });
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
    expect(await createCheckout(id, 'developer')).toEqual({
      url: `https://checkout.example.test/${replacementSessionId}`,
    });
    // No second payable session was opened.
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
  });

  it('keeps the plan free when a terminal event lands during the activation webhook fetch', async () => {
    const { accountId: id, customer } = await newAccount();
    const base = Math.floor(Date.now() / 1000);
    subscriptions.set('sub_race', subObject(customer, 'developer', 'active'));

    // The activation webhook fetches `active` while the stored status is still NULL; the deletion
    // is delivered and processed first.
    afterSubscriptionRetrieve = async () => {
      subscriptions.set('sub_race', subObject(customer, 'developer', 'canceled'));
      await deliver('customer.subscription.deleted', { id: 'sub_race', customer }, base + 20);
    };

    await deliver('customer.subscription.created', { id: 'sub_race', customer }, base + 10);

    // The stale activation must not resurrect the canceled subscription.
    expect(await billingRow(id)).toEqual({
      plan: 'free',
      subscription_status: null,
      stripe_subscription_id: null,
      checkout_idempotency_key: null,
      checkout_session_id: null,
    });
  });

  for (const order of [
    ['completed', 'deleted'],
    ['deleted', 'completed'],
  ] as const) {
    it(`does not block a new checkout when the replacement is paid and canceled at once (${order.join(' then ')})`, async () => {
      const { accountId: id, customer } = await newAccount();
      const base = Math.floor(Date.now() / 1000);
      const first = await startCheckout(id);

      // The customer completed this session and the subscription was canceled immediately after.
      sessions.set(first.sessionId, {
        status: 'complete',
        subscription: 'sub_canceled',
        customer,
      });
      subscriptions.set('sub_canceled', subObject(customer, 'developer', 'canceled'));

      const events = {
        completed: () =>
          deliver(
            'checkout.session.completed',
            {
              id: first.sessionId,
              customer,
              subscription: 'sub_canceled',
              mode: 'subscription',
              client_reference_id: id,
            },
            base + 10,
          ),
        deleted: () =>
          deliver('customer.subscription.deleted', { id: 'sub_canceled', customer }, base + 11),
      };
      for (const name of order) await events[name]();

      // The dead subscription must not leave the customer stuck on "Checkout completed".
      // The original reservation is still stored, so the release path retrieves its subscription.
      expect(await checkoutRow(id)).toEqual({
        checkout_idempotency_key: expect.stringMatching(/^checkout\//u),
        checkout_session_id: first.sessionId,
      });
      const retrievesBefore = stripeMocks.subscriptionRetrieve.mock.calls.length;
      const fresh = await startCheckout(id);
      expect(stripeMocks.subscriptionRetrieve.mock.calls.slice(retrievesBefore)).toContainEqual([
        'sub_canceled',
      ]);
      expect(fresh.sessionId).not.toBe(first.sessionId);
      expect(fresh.result).toEqual({ url: `https://checkout.example.test/${fresh.sessionId}` });
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
    });
  }

  it('does not clear a newer checkout when an incomplete subscription snapshot arrives during its fetch', async () => {
    const { accountId: id, customer } = await newAccount();
    const base = Math.floor(Date.now() / 1000);
    subscriptions.set('sub_pending', subObject(customer, 'developer', 'incomplete'));
    let checkoutCreatedDuringFetch: string | undefined;

    // While the webhook is fetching the incomplete subscription, the customer opens a checkout.
    afterSubscriptionRetrieve = async () => {
      checkoutCreatedDuringFetch = (await startCheckout(id)).sessionId;
    };

    await deliver('customer.subscription.created', { id: 'sub_pending', customer }, base + 10);

    expect(checkoutCreatedDuringFetch).toBeDefined();
    expect(await checkoutRow(id)).toEqual({
      checkout_idempotency_key: expect.stringMatching(/^checkout\//u),
      checkout_session_id: checkoutCreatedDuringFetch,
    });
  });
});
