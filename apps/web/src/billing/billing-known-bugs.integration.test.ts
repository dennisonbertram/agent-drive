// Billing bugs found by fuzzing. Each test states the right behavior. The ones marked `it.fails` are
// not fixed yet; when one is fixed its test starts to pass, vitest reports that, and `.fails` goes.
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

/** One customer and one subscription, with Stripe's replay of a repeated idempotency key. */
const stripe = vi.hoisted(() => ({
  price: 'price_developer',
  status: 'active',
  endedAt: null as number | null,
  customer: '',
  subscription: '',
  replies: new Map<string, unknown>(),
  loseReply: false,
  onCustomerCreate: async () => {},
}));
vi.mock('stripe', async (original) => {
  const { default: RealStripe } = await original<typeof import('stripe')>();
  const price = (id: string, unit_amount: number, usage_type = 'licensed') => ({
    id,
    active: true,
    livemode: false,
    currency: 'usd',
    unit_amount,
    billing_scheme: 'per_unit',
    transform_quantity: null,
    tiers_mode: null,
    recurring: { interval: 'month', interval_count: 1, usage_type, meter: 'mtr' },
  });
  const prices = [
    price('price_developer', 2000),
    price('price_team', 20000),
    price('price_usage', 1, 'metered'),
  ];
  const subscription = () => ({
    id: stripe.subscription,
    customer: stripe.customer,
    status: stripe.status,
    ended_at: stripe.endedAt,
    metadata: {},
    items: {
      data: [
        { id: 'si_base', price: { id: stripe.price }, quantity: 1 },
        { id: 'si_usage', price: { id: 'price_usage' }, quantity: 1 },
      ],
    },
  });
  return {
    default: class {
      static errors = RealStripe.errors;
      webhooks = { constructEvent: (body: string) => JSON.parse(body) as unknown };
      prices = { retrieve: async (id: string) => prices.find((item) => item.id === id) };
      billing = {
        meters: {
          retrieve: async () => ({
            event_name: 'usage',
            livemode: false,
            default_aggregation: { formula: 'sum' },
            customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
            value_settings: { event_payload_key: 'value' },
            status: 'active',
          }),
        },
      };
      customers = {
        retrieve: async (id: string) => ({ id }),
        create: async () => {
          await stripe.onCustomerCreate();
          return { id: stripe.customer };
        },
      };
      checkout = { sessions: { create: async () => ({ id: 'cs_1', url: 'https://pay.test' }) } };
      subscriptions = {
        retrieve: async () => subscription(),
        update: async (
          _id: string,
          params: { items: { price: string }[] },
          { idempotencyKey }: { idempotencyKey: string },
        ) => {
          if (!stripe.replies.has(idempotencyKey)) {
            stripe.price = params.items[0]!.price;
            stripe.replies.set(idempotencyKey, subscription());
          }
          if (stripe.loseReply) throw new Error('The reply was lost.');
          return stripe.replies.get(idempotencyKey);
        },
      };
    },
  };
});

import { confirmClaim } from '../api/claim';
import { withTransaction } from '../db/client';
import { billingState, billingSummary } from './ledger';
import { ingestLogs, refreshPeriods } from './maintenance';
import { createCheckout, processStripeWebhook } from './providers';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const accounts: string[] = [];
const logSource = sha('known-bug-logs\0access/');

async function account(plan: string, columns: { customer?: string; subscription?: string } = {}) {
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO accounts (name) VALUES ($1) RETURNING id',
    [`known-bugs-${randomUUID()}`],
  );
  const id = rows[0]!.id;
  accounts.push(id);
  await pool.query(
    `INSERT INTO billing_accounts
       (account_id, plan, subscription_status, stripe_customer_id, stripe_subscription_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, plan, plan === 'free' ? null : 'active', columns.customer, columns.subscription],
  );
  return id;
}

/** An account whose plan is what the Stripe stub says. */
async function subscribed(plan: 'developer' | 'team') {
  Object.assign(stripe, {
    customer: `cus_${randomUUID()}`,
    subscription: `sub_${randomUUID()}`,
    price: `price_${plan}`,
  });
  return account(plan, { customer: stripe.customer, subscription: stripe.subscription });
}

let created = Math.floor(Date.now() / 1000);
const webhook = (type: string) =>
  processStripeWebhook(
    JSON.stringify({
      id: `evt_${randomUUID()}`,
      type,
      livemode: false,
      created: (created += 1),
      data: { object: { id: stripe.subscription, customer: stripe.customer } },
    }),
    'signature',
  );
const planOf = async (id: string) =>
  (
    await pool.query<{ plan: string }>('SELECT plan FROM billing_accounts WHERE account_id = $1', [
      id,
    ])
  ).rows[0]!.plan;

beforeAll(async () => {
  for (const [name, value] of Object.entries({
    STRIPE_SECRET_KEY: 'sk_test_known_bugs',
    STRIPE_WEBHOOK_SECRET: 'whsec_known_bugs',
    STRIPE_DEVELOPER_PRICE_ID: 'price_developer',
    STRIPE_TEAM_PRICE_ID: 'price_team',
    STRIPE_USAGE_PRICE_ID: 'price_usage',
    STRIPE_METER_EVENT_NAME: 'usage',
    AGENT_DRIVE_PUBLIC_URL: 'https://billing.example.test',
    S3_BUCKET: 'known-bug-data',
    S3_LOGS_BUCKET: 'known-bug-logs',
    S3_LOGS_PREFIX: 'access/',
    BILLING_DRIVE_MONTH_CENTS: '200',
    BILLING_STORAGE_GIB_MONTH_CENTS: '5',
    BILLING_EGRESS_GIB_CENTS: '15',
    BILLING_OPERATIONS_1000_CENTS: '1',
  }))
    vi.stubEnv(name, value);
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});
beforeEach(() => {
  stripe.replies.clear();
  Object.assign(stripe, {
    status: 'active',
    endedAt: null,
    loseReply: false,
    onCustomerCreate: async () => {},
  });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  for (const table of ['object_progress', 'processed_objects', 'scan_state', 'ingest_leases'])
    await pool.query(`DELETE FROM billing_log_${table} WHERE source_hash = $1`, [logSource]);
  await pool.query(
    'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))',
    [accounts],
  );
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
  await pool.end();
});

const monthStart = () => {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
};

// Subscriptions renew at 00:00 UTC on the first, so a cancellation at period end always arrives in
// the new month.
it('charges nothing for a month that began after the subscription ended', async () => {
  const id = await subscribed('team');
  await billingSummary(id);
  await pool.query(
    "UPDATE billing_periods SET period_start = period_start - interval '1 month' WHERE account_id = $1",
    [id],
  );
  Object.assign(stripe, { status: 'canceled', endedAt: monthStart() });
  await webhook('customer.subscription.deleted');
  expect(await billingSummary(id)).toMatchObject({ plan: 'free', totalCents: '0' });
});

it('charges only the new subscription when the old one ended before the month', async () => {
  const id = await subscribed('team');
  // The hourly job opens the month before the cancellation arrives.
  await billingSummary(id);
  const old = stripe.subscription;
  const ended = { status: 'canceled', endedAt: monthStart(), price: 'price_team' };
  Object.assign(stripe, ended);
  await webhook('customer.subscription.deleted');
  expect(await billingSummary(id)).toMatchObject({ plan: 'free', totalCents: '0' });

  Object.assign(stripe, {
    status: 'active',
    endedAt: null,
    price: 'price_developer',
    subscription: `sub_${randomUUID()}`,
  });
  await webhook('customer.subscription.created');
  expect(await billingSummary(id)).toMatchObject({ plan: 'developer', totalCents: '2000' });

  // A late event for the old subscription must not remove the new one's price.
  Object.assign(stripe, ended, { subscription: old });
  await webhook('customer.subscription.deleted');
  expect(await billingSummary(id)).toMatchObject({ plan: 'developer', totalCents: '2000' });
});

it('drops unsent overage of a month that began after the subscription ended', async () => {
  const id = await subscribed('developer');
  await billingSummary(id);
  // The hourly job queued one report and sent another before the cancellation arrived.
  await pool.query(
    `INSERT INTO billing_meter_reports
       (account_id, period_start, stripe_customer_id, cents, first_attempt_at)
     VALUES ($1, to_timestamp($2), $3, 25, NULL), ($1, to_timestamp($2), $3, 7, now())`,
    [id, monthStart(), stripe.customer],
  );
  Object.assign(stripe, { status: 'canceled', endedAt: monthStart() });
  await webhook('customer.subscription.deleted');
  const left = await pool.query<{ cents: string }>(
    'SELECT cents::text AS cents FROM billing_meter_reports WHERE account_id = $1',
    [id],
  );
  expect(left.rows).toEqual([{ cents: '7' }]);
});

it('keeps the highest base price of a month in which the plan changed and then ended', async () => {
  const id = await subscribed('developer');
  await billingSummary(id);
  for (const plan of ['team', 'developer']) {
    stripe.price = `price_${plan}`;
    await webhook('customer.subscription.updated');
    expect(await billingSummary(id)).toMatchObject({ plan, totalCents: '20000' });
  }
  Object.assign(stripe, { status: 'canceled', endedAt: monthStart() + 1 });
  await webhook('customer.subscription.deleted');
  expect(await billingSummary(id)).toMatchObject({ plan: 'free', totalCents: '20000' });
});

// Not fixed: billing_periods does not store when the plan changed, so a download whose log arrives
// after the change cannot be told apart from one made after it. The fix needs a stored history of
// plan changes for each month (time, plan and rates), and then egress priced from occurred_at.
it.fails(
  'does not bill a Team download as Developer overage when its log arrives late',
  async () => {
    const id = await account('team');
    await billingSummary(id);
    await withTransaction(async (client) => {
      await billingState(client, id);
      await client.query("UPDATE billing_accounts SET plan = 'developer' WHERE account_id = $1", [
        id,
      ]);
      await billingState(client, id);
    });
    // 500 GiB, inside Team's 1024 GiB, downloaded before the change and logged after it.
    await pool.query(
      `INSERT INTO billing_egress_events (id, account_id, object_key, bytes_sent, occurred_at)
     VALUES ($1, $2, 'object', 500 * 1024::bigint ^ 3, date_trunc('month', now()))`,
      [randomUUID(), id],
    );
    expect((await billingSummary(id)).overageCents).toBe('0');
  },
);

it.fails('keeps Developer download overage when its log arrives after an upgrade', async () => {
  const id = await account('developer');
  await billingSummary(id);
  await pool.query("UPDATE billing_accounts SET plan = 'team' WHERE account_id = $1", [id]);
  await billingSummary(id);
  // 300 GiB, 200 GiB over Developer's 100, downloaded before the change and logged after it.
  await pool.query(
    `INSERT INTO billing_egress_events (id, account_id, object_key, bytes_sent, occurred_at)
     VALUES ($1, $2, 'object', 300 * 1024::bigint ^ 3, date_trunc('month', now()))`,
    [randomUUID(), id],
  );
  expect((await billingSummary(id)).overageCents).toBe('3000');
});

it('refreshes the other accounts when one disappears during the run', async () => {
  const [gone, other] = [await account('free'), await account('free')].sort() as [string, string];
  const claim = await pool.connect();
  try {
    await claim.query('BEGIN');
    await claim.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [gone]);
    const run = refreshPeriods().catch(() => undefined);
    await vi.waitFor(async () => {
      const waiting = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
      );
      expect(waiting.rowCount).toBeGreaterThan(0);
    });
    await claim.query('DELETE FROM accounts WHERE id = $1', [gone]);
    await claim.query('COMMIT');
    await run;
  } finally {
    claim.release();
  }
  const refreshed = await pool.query('SELECT 1 FROM billing_periods WHERE account_id = $1', [
    other,
  ]);
  expect(refreshed.rowCount).toBe(1);
});

it('reports an account that cannot be refreshed after it refreshed the others', async () => {
  const [broken, other] = [await account('free'), await account('free')].sort() as [string, string];
  await billingSummary(broken);
  await pool.query(
    `UPDATE billing_periods SET rates = '{"drive":"not a number"}' WHERE account_id = $1`,
    [broken],
  );
  try {
    await expect(refreshPeriods()).rejects.toThrow('1 accounts could not be refreshed.');
  } finally {
    await pool.query('DELETE FROM accounts WHERE id = $1', [broken]);
  }
  const refreshed = await pool.query('SELECT 1 FROM billing_periods WHERE account_id = $1', [
    other,
  ]);
  expect(refreshed.rowCount).toBe(1);
});

// The second case adds a line over the 1 MiB limit that the end of the first read cuts. It is skipped.
it.each([
  ['a line', 0],
  ['an oversized line', 1_500_000],
])(
  'resumes a log object at the right byte after %s that is not valid UTF-8',
  async (name, oversized) => {
    await pool.query('DELETE FROM billing_log_scan_state WHERE source_hash = $1', [logSource]);
    const id = await account('developer');
    const one = async (sql: string, values: unknown[]) =>
      (await pool.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;
    const drive = await one("INSERT INTO drives (account_id, name) VALUES ($1, 'd')", [id]);
    const agent = await one("INSERT INTO agents (account_id, name) VALUES ($1, 'a')", [id]);
    const file = await one("INSERT INTO files (drive_id, path) VALUES ($1, '/f')", [drive]);
    const key = `objects/${id}/${drive}/v`;
    await one(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
     VALUES ($1, $2, $3, 1, 'w', $4)`,
      [file, drive, key, agent],
    );
    // 5 MiB in 600 lines, so it takes two reads. The user agent of every line is Latin-1.
    const log = Buffer.concat(
      Array.from({ length: 600 }, (_, n) =>
        Buffer.from(
          (oversized && n === 300 ? `${'\u00e9'.repeat(oversized)}\n` : '') +
            `o known-bug-data [30/Oct/2026:10:03:00 +0000] 1.1.1.1 r ${id}-${n} REST.GET.OBJECT ` +
            `${encodeURIComponent(key)} "GET /x HTTP/1.1" 200 - 1 1 1 1 "-" "${'\u00e9'.repeat(9000)}" -\n`,
          'latin1',
        ),
      ),
    );
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockImplementation(async (command: unknown) => {
        if (command instanceof ListObjectsV2Command)
          return {
            Contents: command.input.StartAfter
              ? []
              : [{ Key: 'access/2020-01-01', ETag: name, Size: log.length }],
          } as never;
        const [, from, to] = /(\d+)-(\d+)/u.exec((command as GetObjectCommand).input.Range!)!;
        const part = log.subarray(Number(from), Number(to) + 1);
        if (!part.length) throw Object.assign(new Error(), { $metadata: { httpStatusCode: 404 } });
        return {
          Body: Readable.from(
            Array.from({ length: Math.ceil(part.length / 65536) }, (_, n) =>
              part.subarray(n * 65536, (n + 1) * 65536),
            ),
          ),
          ContentLength: part.length,
          ContentRange: `bytes ${from}-${Number(from) + part.length - 1}/${log.length}`,
        } as never;
      });
    try {
      for (let run = 0; run < 5; run += 1) await ingestLogs();
    } finally {
      send.mockRestore();
    }
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM billing_egress_events WHERE account_id = $1',
      [id],
    );
    expect(rows[0]!.n).toBe(600);
  },
);

it('does not record a plan that a replayed Stripe reply did not apply', async () => {
  const id = await subscribed('developer');
  // The upgrade reaches Stripe but its reply is lost, so the key is kept; the webhook applies it.
  stripe.loseReply = true;
  await expect(createCheckout(id, 'team')).rejects.toThrow();
  stripe.loseReply = false;
  await webhook('customer.subscription.updated');
  expect(await planOf(id)).toBe('team');
  // Support moves the subscription back in the Stripe dashboard, and the user upgrades again.
  stripe.price = 'price_developer';
  await webhook('customer.subscription.updated');
  await createCheckout(id, 'team');
  expect(`price_${await planOf(id)}`).toBe(stripe.price);
});

/** A login's empty account, and a claim link for a partner account that would replace it. */
async function claimable() {
  const [own, partner] = [await account('free'), await account('free')];
  const user = `user_${randomUUID()}`;
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '').slice(0, 11);
  await pool.query('UPDATE accounts SET external_clerk_user_id = $2 WHERE id = $1', [own, user]);
  await pool.query(
    "UPDATE accounts SET external_partner = 'freepi', external_partner_user_id = $2 WHERE id = $1",
    [partner, randomUUID()],
  );
  await pool.query(
    `INSERT INTO partner_claim_links (account_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '10 minutes')`,
    [partner, sha(token)],
  );
  stripe.customer = `cus_${randomUUID()}`;
  return { own, user, token };
}

it('opens no checkout for an account that lost its login to a claim meanwhile', async () => {
  const { own, user, token } = await claimable();
  let claim = '';
  stripe.onCustomerCreate = async () => {
    claim = (await confirmClaim(token, user)).state;
  };
  const checkout = createCheckout(own, 'developer');
  await expect(checkout).rejects.toThrow();
  expect(claim).toBe('claimed');
});

it('opens no checkout when the claim came between the sign-in check and the checkout', async () => {
  const { own, user, token } = await claimable();
  expect((await confirmClaim(token, user)).state).toBe('claimed');
  await expect(createCheckout(own, 'developer', user)).rejects.toMatchObject({ code: 'conflict' });
});

it('keeps the login on an account that has opened a checkout', async () => {
  const { own, user, token } = await claimable();
  expect(await createCheckout(own, 'developer', user)).toEqual({ url: 'https://pay.test' });
  expect(await confirmClaim(token, user)).toEqual({ state: 'has_own', reason: 'paid' });
});
