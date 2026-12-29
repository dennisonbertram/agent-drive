import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { validRedirectUri } from './oauth';
import { drainOutboxes } from '../billing/maintenance';
import { processStripeWebhook } from '../billing/providers';
import { handleConsoleApiRequest } from './handler';
import { handleOAuthRequest } from './device';
import { recordTransfer } from '../billing/ledger';
import { billingState } from '../billing/ledger';
import { withTransaction } from '../db/client';
import { accruedOverage, monthBounds, PLANS, quoteUsage, type PlanName } from '../billing/policy';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const stripeMocks = vi.hoisted(() => ({ retrieve: vi.fn() }));
vi.mock('stripe', () => ({
  default: class StripeMock {
    static errors = {};
    webhooks = { constructEvent: (body: string) => JSON.parse(body) };
    prices = {
      retrieve: async (id: string) => ({
        id,
        active: true,
        livemode: false,
        currency: 'usd',
        unit_amount: id === 'price_usage_fz' ? 1 : id === 'price_team_fz' ? 20000 : 2000,
        billing_scheme: 'per_unit',
        transform_quantity: null,
        tiers_mode: null,
        recurring:
          id === 'price_usage_fz'
            ? { interval: 'month', interval_count: 1, usage_type: 'metered', meter: 'mtr_fz' }
            : { interval: 'month', interval_count: 1, usage_type: 'licensed' },
      }),
    };
    billing = {
      meters: {
        retrieve: async () => ({
          event_name: 'agent_drive_usage',
          livemode: false,
          default_aggregation: { formula: 'sum' },
          customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
          value_settings: { event_payload_key: 'value' },
          status: 'active',
        }),
      },
    };
    subscriptions = { retrieve: stripeMocks.retrieve };
  },
}));
const origin = 'http://localhost:3100';
process.env.AGENT_DRIVE_PUBLIC_URL = origin;

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const NASTY = [
  '',
  ' ',
  '\u0000',
  'a\u0000b',
  '..',
  '../../x',
  '\ud800',
  'é',
  'é',
  'A'.repeat(5000),
  '-1',
  '1e999',
  'NaN',
  '0'.repeat(300),
  "' OR 1=1 --",
  '%00',
  '__proto__',
  'ＡＢＣＤ-ＥＦＧＨ',
];
const pick = <T>(r: () => number, a: T[]) => a[Math.floor(r() * a.length)]!;

afterAll(() => pool.end());

describe('billing policy properties (seeded)', () => {
  it('quote is monotone, non-negative, ceil-rounded and free is always 0', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = prng(seed);
      const big = () => BigInt(Math.floor(r() * 2 ** 40)) * (r() < 0.2 ? 1n << 20n : 1n);
      const rates = {
        drive: BigInt(1 + Math.floor(r() * 999)),
        storage: BigInt(1 + Math.floor(r() * 999)),
        egress: BigInt(Math.floor(r() * 999)),
        operations: BigInt(1 + Math.floor(r() * 999)),
      };
      const plan = pick(r, Object.keys(PLANS) as PlanName[]);
      const u = {
        drives: big() % 1000n,
        storageBytes: big(),
        egressBytes: big(),
        operations: big(),
      };
      const a = quoteUsage(plan, u, rates);
      const grown = {
        ...u,
        storageBytes: u.storageBytes + big(),
        operations: u.operations + big(),
      };
      const b = quoteUsage(plan, grown, rates);
      const ctx = `seed=${seed}`;
      expect(a.overageCents >= 0n, ctx).toBe(true);
      expect(b.overageCents >= a.overageCents, ctx).toBe(true);
      expect(a.totalCents, ctx).toBe(BigInt(PLANS[plan].baseCents) + a.overageCents);
      if (plan === 'free') expect(a.overageCents, ctx).toBe(0n);
      expect(a.overLimit === (a.overageCents > 0n || a.overLimit), ctx).toBe(true);
    }
  });
  it('accruedOverage never decreases and never goes negative across plan switches', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = prng(seed);
      let earned = 0n;
      let baseline = 0n;
      for (let i = 0; i < 20; i++) {
        const quote = BigInt(Math.floor(r() * 10000));
        const next = accruedOverage(quote, baseline, earned);
        expect(next >= earned, `seed=${seed}`).toBe(true);
        earned = next;
        baseline = BigInt(Math.floor(r() * 10000));
      }
    }
  });
  it('monthBounds is contiguous for odd dates', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = prng(seed);
      const d = new Date(Math.floor(r() * 8e12) - 4e12);
      const { start, end } = monthBounds(d);
      expect(start <= d && d < end, `seed=${seed}`).toBe(true);
      expect(monthBounds(end).start.getTime()).toBe(end.getTime());
    }
  });
});

describe('oauth token/device endpoints survive hostile bodies (seeded)', () => {
  beforeAll(async () => {
    await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  });
  beforeEach(() => vi.stubEnv('VERCEL', '1'));

  it('never 5xx and never issues a token for garbage', async () => {
    let ip = 0;
    const paths = ['token', 'device_authorization', 'revoke', 'register', 'authorize'];
    for (let seed = 1; seed <= 120; seed++) {
      const r = prng(seed);
      const body: Record<string, unknown> = {};
      for (const k of [
        'grant_type',
        'device_code',
        'code',
        'code_verifier',
        'redirect_uri',
        'client_id',
        'refresh_token',
        'scope',
        'public_key',
        'client_name',
        'machine',
      ]) {
        if (r() < 0.5)
          body[k] = r() < 0.15 ? Math.floor(r() * 1e9) - 5e8 : r() < 0.1 ? null : pick(r, NASTY);
      }
      if (r() < 0.3)
        body.grant_type = pick(r, [
          'authorization_code',
          'refresh_token',
          'urn:ietf:params:oauth:grant-type:device_code',
        ]);
      const form = r() < 0.4;
      const raw =
        r() < 0.15
          ? pick(r, ['{', '[]', 'null', '"x"', '\u0000', '{"a":'.repeat(50)])
          : form
            ? new URLSearchParams(
                Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)])),
              ).toString()
            : JSON.stringify(body);
      const path = pick(r, paths);
      const get = r() >= 0.9;
      const res = await handleOAuthRequest(
        new Request(`${origin}/api/oauth/${path}`, {
          method: get ? 'GET' : 'POST',
          headers: {
            'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
            'x-forwarded-for': `198.51.100.${(ip = (ip % 250) + 1)}`,
          },
          ...(get ? {} : { body: raw }),
        }),
      ).catch((e) => ({ status: -1, err: e }) as never);
      const ctx = `seed=${seed} path=${path} body=${raw.slice(0, 120)}`;
      expect(res.status, ctx).toBeLessThan(500);
      expect(res.status, ctx).toBeGreaterThan(0);
      const text = await res.text();
      expect(text, ctx).not.toMatch(/access_token/u);
    }
    void randomUUID;
  });
});

describe('egress ledger conserves bytes under duplicate/concurrent/reordered events (seeded)', () => {
  const accountId = randomUUID();
  const keys = [0, 1, 2].map(() => `objects/${accountId}/${randomUUID()}`);
  beforeAll(async () => {
    vi.stubEnv('S3_BUCKET', 'fuzz-bucket');
    await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
    await pool.query('INSERT INTO accounts (id,name) VALUES ($1,$2)', [
      accountId,
      `fz-${accountId}`,
    ]);
    const agent = (
      await pool.query('INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id', [
        accountId,
        'fz',
      ])
    ).rows[0].id;
    const drive = (
      await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
        accountId,
        'fz',
      ])
    ).rows[0].id;
    for (const [i, key] of keys.entries()) {
      const file = (
        await pool.query('INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id', [
          drive,
          `/f${i}`,
        ])
      ).rows[0].id;
      await pool.query(
        "INSERT INTO versions (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id) VALUES ($1,$2,$3,10,'w',$4)",
        [file, drive, key, agent],
      );
    }
  });
  afterAll(async () => {
    await pool.query('DELETE FROM billing_egress_events WHERE account_id=$1', [accountId]);
    await pool.query(
      'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id=$1)',
      [accountId],
    );
    await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    vi.unstubAllEnvs();
  });
  it('sum of stored events equals the model; month buckets partition the events', async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const r = prng(seed);
      await pool.query('DELETE FROM billing_egress_events WHERE account_id=$1', [accountId]);
      const model = new Map<string, bigint>();
      const ops: Promise<unknown>[] = [];
      const month = monthBounds(new Date());
      const edge = [
        month.start.getTime() - 1,
        month.start.getTime(),
        month.end.getTime() - 1,
        month.end.getTime(),
      ];
      let inMonth = 0n;
      const seen = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const id = `rq${seed}-${Math.floor(r() * 12)}`;
        const bytes = BigInt(Math.floor(r() * 1e6)) + (r() < 0.1 ? 0n : 1n);
        const key = pick(r, keys);
        const at = new Date(r() < 0.4 ? pick(r, edge) : Date.now() - Math.floor(r() * 1e6));
        const bucket = r() < 0.1 ? 'other-bucket' : 'fuzz-bucket';
        const conflicting = model.has(id) && model.get(id) !== bytes;
        const t = { bucket, requestId: id, objectKey: key, bytes, occurredAt: at };
        if (bucket === 'fuzz-bucket' && !seen.has(id)) {
          seen.add(id);
          model.set(id, bytes);
          if (at >= month.start && at < month.end) inMonth += bytes;
        } else if (bucket === 'fuzz-bucket' && conflicting) continue; // would throw by design
        ops.push(recordTransfer(t));
        if (r() < 0.5) await Promise.all(ops.splice(0));
      }
      await Promise.all(ops);
      const total = [...model.values()].reduce((a, b) => a + b, 0n);
      const row = (
        await pool.query(
          'SELECT COALESCE(sum(bytes_sent),0)::text AS s, count(*)::int AS n FROM billing_egress_events WHERE account_id=$1',
          [accountId],
        )
      ).rows[0];
      expect(row.s, `seed=${seed}`).toBe(total.toString());
      expect(row.n, `seed=${seed}`).toBe(model.size);
      const state = await withTransaction((c) => billingState(c, accountId));
      expect(state.current.egressBytes, `seed=${seed}`).toBe(inMonth);
    }
  });
});

describe('device approve never grants other accounts drives or unlisted scopes (seeded)', () => {
  const sfx = randomUUID().replaceAll('-', '_');
  const users = [`fz_a_${sfx}`, `fz_b_${sfx}`];
  const accounts: string[] = [];
  const drives: string[][] = [[], []];
  const pub = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)]).toString('base64url');
  const code = createHash('sha256')
    .update(Buffer.from(pub, 'base64url'))
    .digest('hex')
    .slice(0, 16)
    .replace(/(.{4})(?=.)/gu, '$1 ');
  const call = (user: string, path: string, body?: unknown) =>
    handleConsoleApiRequest(
      new Request(`${origin}/api/console${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { origin, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      user,
    );
  beforeAll(async () => {
    vi.stubEnv('VERCEL', '1');
    await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
    for (const [i, u] of users.entries()) {
      const id = ((await (await call(u, '/session')).json()) as { account: { id: string } }).account
        .id;
      accounts.push(id);
      for (let d = 0; d < 2; d++)
        drives[i]!.push(
          (
            await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
              id,
              `d${d}`,
            ])
          ).rows[0].id,
        );
    }
  });
  afterAll(async () => {
    await pool.query('DELETE FROM device_authorizations WHERE account_id = ANY($1::uuid[])', [
      accounts,
    ]);
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
  });
  it('approved key drives are a subset of the approver drives; scopes are user scopes only', async () => {
    let ip = 0;
    let approved = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = prng(seed);
      const start = await handleOAuthRequest(
        new Request(`${origin}/api/oauth/device_authorization`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `192.0.2.${(ip = (ip % 250) + 1)}`,
          },
          body: JSON.stringify({ client_name: `fz${seed}`, public_key: pub }),
        }),
      );
      expect(start.status, `seed=${seed}`).toBe(200);
      const st = (await start.json()) as { user_code: string; device_code: string };
      const pool_ = [
        ...drives[0]!,
        ...drives[1]!,
        ...drives[1]!.map((d) => d.toUpperCase()),
        randomUUID(),
        'x',
        '',
        null,
        5,
      ];
      const ids = Array.from({ length: Math.floor(r() * 4) }, () =>
        pick(r, r() < 0.6 ? pool_.slice(0, 6) : pool_),
      );
      const scopeP = [
        'read',
        'write',
        'delete',
        'share',
        'manage',
        'delegate',
        '__proto__',
        'READ',
        'admin',
        5,
      ];
      const scopes = Array.from({ length: 1 + Math.floor(r() * 3) }, () =>
        pick(r, r() < 0.7 ? scopeP.slice(0, 4) : scopeP),
      );
      const res = await call(users[0]!, `/device/${st.user_code}/approve`, {
        driveIds: ids,
        scopes,
        deviceVerification: code,
      });
      const ctx = `seed=${seed} ids=${JSON.stringify(ids)} scopes=${JSON.stringify(scopes)} status=${res.status}`;
      expect(res.status, ctx).toBeLessThan(500);
      const row = (
        await pool.query(
          'SELECT status, drive_ids, scopes, account_id FROM device_authorizations WHERE user_code=$1 ORDER BY created_at DESC',
          [st.user_code],
        )
      ).rows[0];
      if (res.status === 200) {
        approved++;
        expect(row.account_id, ctx).toBe(accounts[0]);
        for (const d of row.drive_ids ?? []) expect(drives[0], ctx).toContain(d);
        for (const sc of row.scopes ?? [])
          expect(['read', 'write', 'delete', 'share'], ctx).toContain(sc);
        expect(row.scopes?.length ?? 0, ctx).toBeGreaterThan(0);
      } else {
        expect(row.status, ctx).not.toBe('approved');
      }
    }
    expect(approved).toBeGreaterThan(3);
  });
});

describe('stripe webhooks converge under duplicate, reordered and concurrent delivery (seeded)', () => {
  const accountId = randomUUID();
  const customer = `cus_${randomUUID().replaceAll('-', '')}`;
  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      STRIPE_SECRET_KEY: 'sk_test_fz',
      STRIPE_WEBHOOK_SECRET: 'whsec_fz',
      STRIPE_DEVELOPER_PRICE_ID: 'price_developer_fz',
      STRIPE_TEAM_PRICE_ID: 'price_team_fz',
      STRIPE_USAGE_PRICE_ID: 'price_usage_fz',
      STRIPE_METER_EVENT_NAME: 'agent_drive_usage',
      AGENT_DRIVE_PUBLIC_URL: 'https://billing.example.test',
    }))
      vi.stubEnv(k, v);
    await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
    await pool.query('INSERT INTO accounts (id,name) VALUES ($1,$2)', [
      accountId,
      `fz-wh-${accountId}`,
    ]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM stripe_events WHERE id LIKE $1', [`evt_fz_${accountId}%`]);
    await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
  });
  it('final plan equals Stripe truth, every event is recorded once, no stale downgrade', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const r = prng(seed);
      await pool.query('DELETE FROM billing_accounts WHERE account_id=$1', [accountId]);
      await pool.query(
        'INSERT INTO billing_accounts (account_id, stripe_customer_id) VALUES ($1,$2)',
        [accountId, customer],
      );
      const sub = `sub_fz_${seed}`;
      const states = [
        { status: 'active', price: 'price_developer_fz' },
        { status: 'active', price: 'price_team_fz' },
        { status: 'canceled', price: 'price_developer_fz' },
        { status: 'past_due', price: 'price_developer_fz' },
      ];
      const n = 3 + Math.floor(r() * 5);
      const events = Array.from({ length: n }, (_, i) => ({
        id: `evt_fz_${accountId}_${seed}_${i}`,
        created: 1_900_000_000 + Math.floor(r() * 4),
        i,
      }));
      const truth = pick(r, states);
      stripeMocks.retrieve.mockImplementation(async () => ({
        id: sub,
        customer,
        metadata: { accountId },
        status: truth.status,
        items: {
          data: [
            { id: 'si_a', price: { id: truth.price }, quantity: 1 },
            { id: 'si_b', price: { id: 'price_usage_fz' }, quantity: 1 },
          ],
        },
      }));
      const body = (e: (typeof events)[number]) =>
        JSON.stringify({
          id: e.id,
          created: e.created,
          livemode: false,
          type: 'customer.subscription.updated',
          data: { object: { id: sub, customer, status: truth.status } },
        });
      const queue = [...events, ...events.filter(() => r() < 0.5)].sort(() => r() - 0.5);
      const errors: string[] = [];
      while (queue.length) {
        const batch = queue.splice(0, 1 + Math.floor(r() * 3));
        const out = await Promise.allSettled(
          batch.map((e) => processStripeWebhook(body(e), 'sig')),
        );
        out.forEach((o, k) => {
          if (o.status === 'rejected') {
            const msg = String((o.reason as Error).message);
            errors.push(msg);
            if (!/concurrently|already has a different/u.test(msg))
              throw new Error(`seed=${seed} unexpected: ${msg}`);
            queue.push(batch[k]!); // Stripe retries a failed delivery
          }
        });
        if (errors.length > 200) throw new Error(`seed=${seed} livelock ${errors.slice(-2)}`);
      }
      const acc = (
        await pool.query(
          'SELECT plan, subscription_status, stripe_subscription_id FROM billing_accounts WHERE account_id=$1',
          [accountId],
        )
      ).rows[0];
      const wantPlan =
        truth.status === 'canceled'
          ? 'free'
          : truth.status === 'active'
            ? truth.price === 'price_team_fz'
              ? 'team'
              : 'developer'
            : 'free';
      const rec = (
        await pool.query('SELECT count(*)::int n FROM stripe_events WHERE id LIKE $1', [
          `evt_fz_${accountId}_${seed}_%`,
        ])
      ).rows[0].n;
      expect(rec, `seed=${seed}`).toBe(events.length);
      if (truth.status !== 'past_due')
        expect(acc.plan, `seed=${seed} truth=${JSON.stringify(truth)}`).toBe(wantPlan);
      else expect(['free', 'developer'], `seed=${seed}`).toContain(acc.plan);
    }
  });
});

describe('meter outbox drains deliver each report once and lose none (seeded)', () => {
  const accountId = randomUUID();
  beforeAll(async () => {
    await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
    await pool.query('INSERT INTO accounts (id,name) VALUES ($1,$2)', [
      accountId,
      `fz-meter-${accountId}`,
    ]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM billing_meter_reports WHERE account_id=$1', [accountId]);
    await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
  });
  it('concurrent drains with failing sends: no duplicate delivery after success, nothing lost', async () => {
    for (let seed = 1; seed <= 8; seed++) {
      const r = prng(seed);
      await pool.query('DELETE FROM billing_meter_reports WHERE account_id=$1', [accountId]);
      const ids: string[] = [];
      let total = 0n;
      for (let i = 0; i < 10; i++) {
        const cents = 1n + BigInt(Math.floor(r() * 5000));
        total += cents;
        ids.push(
          (
            await pool.query(
              "INSERT INTO billing_meter_reports (account_id,period_start,stripe_customer_id,cents,created_at) VALUES ($1,date_trunc('month',now()),'cus_fz',$2,now()) RETURNING id",
              [accountId, cents.toString()],
            )
          ).rows[0].id,
        );
      }
      const delivered = new Map<string, number>();
      const sentCents = new Map<string, string>();
      const failOnce = new Set(ids.filter(() => r() < 0.4));
      const providers = {
        meterDeliveryConfigured: () => true,
        emailConfigured: () => false,
        sendBillingEmail: async () => undefined as never,
        sendMeterReport: (async (input: { id: string; cents: string }) => {
          if (!ids.includes(input.id)) return undefined as never;
          if (failOnce.has(input.id)) {
            failOnce.delete(input.id);
            throw new Error('boom');
          }
          delivered.set(input.id, (delivered.get(input.id) ?? 0) + 1);
          sentCents.set(input.id, input.cents);
          return undefined as never;
        }) as never,
      };
      for (let round = 0; round < 3; round++) {
        await Promise.all([
          drainOutboxes(providers),
          drainOutboxes(providers),
          drainOutboxes(providers),
        ]);
      }
      const rows = (
        await pool.query(
          'SELECT id, cents::text, reported_at FROM billing_meter_reports WHERE account_id=$1',
          [accountId],
        )
      ).rows;
      for (const [id, n] of delivered) expect(n, `seed=${seed} id=${id}`).toBe(1);
      const reported = rows.filter((x) => x.reported_at);
      expect(reported.length, `seed=${seed}`).toBe(delivered.size);
      for (const x of reported) expect(sentCents.get(x.id), `seed=${seed}`).toBe(x.cents);
      expect(reported.length + rows.filter((x) => !x.reported_at).length, `seed=${seed}`).toBe(
        ids.length,
      );
      expect(reported.length, `seed=${seed} all delivered`).toBe(ids.length);
      expect(
        rows.reduce((a, x) => a + BigInt(x.cents), 0n),
        `seed=${seed}`,
      ).toBe(total);
    }
  });
});

describe('redirect URI validation (seeded)', () => {
  it('accepted URIs round-trip through URL with the same host and no credentials', () => {
    const parts = [
      'https://',
      'http://',
      'cursor://',
      'javascript:',
      'data:',
      'http://localhost',
      'http://127.0.0.1',
      'http://[::1]',
      '@',
      ':',
      '/',
      '\\',
      '#',
      '%2f',
      '.evil.com',
      'a',
      '\u0000',
      ' ',
      '\u2028',
      '？',
      '＠',
      'é',
      '..',
      '?x=1',
      'good.example',
    ];
    for (let seed = 1; seed <= 3000; seed++) {
      const r = prng(seed);
      const uri = Array.from({ length: 1 + Math.floor(r() * 6) }, () => pick(r, parts)).join('');
      const ok = validRedirectUri(uri);
      if (ok === null) continue;
      const u = new URL(ok);
      const ctx = `seed=${seed} uri=${JSON.stringify(uri)}`;
      expect(ok, ctx).toBe(uri);
      expect(u.username + u.password + u.hash, ctx).toBe('');
      expect(/^(javascript|data|vbscript|file|blob|about):$/u.test(u.protocol), ctx).toBe(false);
      if (u.protocol === 'http:')
        expect(['localhost', '127.0.0.1', '[::1]'], ctx).toContain(u.hostname);
      // a registered URI must keep its host after the code is appended
      const redirected = new URL(ok);
      redirected.searchParams.set('code', 'x');
      expect(redirected.host, ctx).toBe(u.host);
    }
  });
});
