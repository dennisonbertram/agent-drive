// Attack: uploads racing a plan downgrade. Real HTTP intents/commits against local MinIO, with a
// signed Stripe cancellation (team -> free) applied between intent and commit and concurrently
// with commit. Checks stored bytes, reservations and the ledger's peak agree after each run.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { handleApiRequest } from '../api/handler';
import { GIB } from './policy';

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

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
});
const accountIds: string[] = [];

beforeAll(async () => {
  for (const [name, value] of Object.entries({
    STRIPE_SECRET_KEY: 'sk_test_quota_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_quota_fixture',
    STRIPE_DEVELOPER_PRICE_ID: 'price_dev_qta',
    STRIPE_TEAM_PRICE_ID: 'price_team_qta',
    STRIPE_USAGE_PRICE_ID: 'price_usage_qta',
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
      meter: usageType === 'metered' ? 'mtr_qta' : null,
    },
  });
  stripeMocks.priceRetrieve.mockImplementation(async (id: string) =>
    id === 'price_dev_qta'
      ? fakePrice(id, 2000, 'licensed')
      : id === 'price_team_qta'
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

afterAll(async () => {
  if (accountIds.length) {
    await pool.query(
      `DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id=ANY($1::uuid[]))`,
      [accountIds],
    );
    await pool.query(`DELETE FROM upload_intents WHERE account_id=ANY($1::uuid[])`, [accountIds]);
    await pool.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accountIds]);
  }
  await pool.end();
  vi.unstubAllEnvs();
});

async function teamAccountWithBytes(gib: bigint) {
  const accountId = (
    await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
      `quota-race-${randomUUID()}`,
    ])
  ).rows[0]!.id;
  accountIds.push(accountId);
  const customer = `cus_qta_${randomUUID().replaceAll('-', '')}`;
  await pool.query(
    `INSERT INTO billing_accounts (account_id,plan,subscription_status,stripe_customer_id)
     VALUES ($1,'team','active',$2)`,
    [accountId, customer],
  );
  const agent = (
    await pool.query<{ id: string }>(
      'INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id',
      [accountId, `quota-race-agent-${randomUUID()}`],
    )
  ).rows[0]!.id;
  const driveId = (
    await pool.query<{ id: string }>(
      'INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id',
      [accountId, 'quota-race-drive'],
    )
  ).rows[0]!.id;
  const fileId = (
    await pool.query<{ id: string }>(
      'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
      [driveId, '/existing.bin'],
    )
  ).rows[0]!.id;
  await pool.query(
    `INSERT INTO versions (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
     VALUES ($1,$2,$3,$4,'synthetic',$5)`,
    [
      fileId,
      driveId,
      `objects/${accountId}/${driveId}/${randomUUID()}`,
      (gib * GIB).toString(),
      agent,
    ],
  );
  const writeToken = `adk_${randomBytes(32).toString('base64url')}`;
  await pool.query(
    `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
     VALUES ($1,$2,'quota-race-writer',$3,ARRAY[$4]::uuid[],ARRAY['write','read']::text[])`,
    [accountId, agent, createHash('sha256').update(writeToken).digest('hex'), driveId],
  );
  return { accountId, customer, driveId, writeToken };
}

const callApi = (token: string, driveId: string, path: string, body: unknown) =>
  handleApiRequest(
    new Request(`http://localhost:3000/api/v1/drives/${driveId}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );

async function startUpload(writeToken: string, driveId: string, path: string, bytes: number) {
  const intent = await callApi(writeToken, driveId, '/put', {
    path,
    ciphertextSize: bytes,
    wrappedKey: 'opaque',
  });
  expect(intent.status).toBe(201);
  const body = (await intent.json()) as { intentId: string; uploadUrl: string };
  const upload = await fetch(body.uploadUrl, {
    method: 'PUT',
    body: new Uint8Array(bytes),
  });
  expect(upload.ok).toBe(true);
  return body.intentId;
}

const commit = (writeToken: string, driveId: string, intentId: string) =>
  callApi(writeToken, driveId, '/commit', { intentId });

async function cancelToFree(accountId: string, customer: string, eventCreated: Date) {
  stripeMocks.subscriptionRetrieve.mockResolvedValueOnce({
    id: `sub_${accountId.replaceAll('-', '')}`,
    customer,
    metadata: { accountId },
    status: 'canceled',
    items: {
      data: [
        { id: 'si_base', price: { id: 'price_team_qta' }, quantity: 1 },
        { id: 'si_usage', price: { id: 'price_usage_qta' }, quantity: 1 },
      ],
    },
  });
  await processStripeWebhook(
    JSON.stringify({
      id: `evt_${randomUUID()}`,
      created: Math.floor(eventCreated.getTime() / 1000),
      livemode: false,
      type: 'customer.subscription.deleted',
      data: { object: { id: `sub_${accountId.replaceAll('-', '')}`, customer } },
    }),
    'sig',
  );
}

async function ledgerState(accountId: string) {
  const result = await pool.query<{
    plan: string;
    stored: string;
    versions: string;
    reserved: string;
    open_intents: string;
    peak: string;
  }>(
    `SELECT (SELECT plan FROM billing_accounts WHERE account_id=$1) AS plan,
            (SELECT COALESCE(sum(v.ciphertext_size),0) FROM versions v JOIN drives d ON d.id=v.drive_id
              WHERE d.account_id=$1)::text AS stored,
            (SELECT count(*) FROM versions v JOIN drives d ON d.id=v.drive_id
              WHERE d.account_id=$1)::text AS versions,
            (SELECT COALESCE(sum(ciphertext_size),0) FROM upload_intents
              WHERE account_id=$1 AND committed_version_id IS NULL)::text AS reserved,
            (SELECT count(*) FROM upload_intents
              WHERE account_id=$1 AND committed_version_id IS NULL)::text AS open_intents,
            (SELECT COALESCE(max(peak_storage_bytes),0) FROM billing_periods WHERE account_id=$1)::text AS peak`,
    [accountId],
  );
  return result.rows[0]!;
}

it('downgrade between intent and commit rejects the commits and leaves storage and peak untouched', async () => {
  const { accountId, customer, driveId, writeToken } = await teamAccountWithBytes(500n);
  const intents = [
    await startUpload(writeToken, driveId, '/a.bin', 1024),
    await startUpload(writeToken, driveId, '/b.bin', 1024),
  ];
  const before = await ledgerState(accountId);
  expect(before.plan).toBe('team');

  await cancelToFree(accountId, customer, new Date());

  const results = await Promise.all(intents.map((id) => commit(writeToken, driveId, id)));
  const after = await ledgerState(accountId);
  expect(results.map((response) => response.status)).toEqual([402, 402]);
  expect(after.plan).toBe('free');
  expect({ stored: after.stored, versions: after.versions }).toEqual({
    stored: (500n * GIB).toString(),
    versions: '1',
  });
  // Unsent reservations remain recorded but never count as stored bytes.
  expect({ reserved: after.reserved, open_intents: after.open_intents }).toEqual({
    reserved: '2048',
    open_intents: '2',
  });
  expect(after.peak).toBe((500n * GIB).toString());
});

it('downgrade racing the commit serializes: accepted commits are stored, rejected ones leave nothing', async () => {
  const { accountId, customer, driveId, writeToken } = await teamAccountWithBytes(500n);
  const intents = [
    await startUpload(writeToken, driveId, '/c.bin', 2048),
    await startUpload(writeToken, driveId, '/d.bin', 2048),
    await startUpload(writeToken, driveId, '/e.bin', 2048),
  ];
  const downgrade = cancelToFree(accountId, customer, new Date());
  const commits = intents.map((id) => commit(writeToken, driveId, id));
  const [, ...responses] = await Promise.all([downgrade, ...commits]);
  const settled = responses as Response[];
  const after = await ledgerState(accountId);
  expect(after.plan).toBe('free');

  // Whatever the lock order, every accepted commit is a stored version (2 x 500 GiB + accepted
  // bytes) and every rejected commit left no version behind. Nothing is double-counted.
  const accepted = settled.filter((response) => response.status === 201).length;
  const rejected = settled.filter((response) => response.status === 402).length;
  console.log('RACE', { accepted, rejected, after });
  expect(accepted + rejected).toBe(3);
  expect(BigInt(after.stored)).toBe(500n * GIB + BigInt(accepted) * 2048n);
  expect(after.versions).toBe(String(1 + accepted));
  // Peak high-water always covers stored bytes; reservations are the remaining uncommitted size.
  expect(BigInt(after.peak)).toBeGreaterThanOrEqual(BigInt(after.stored));
  expect(BigInt(after.reserved)).toBe(BigInt(rejected) * 2048n);
  expect(after.open_intents).toBe(String(rejected));
});
