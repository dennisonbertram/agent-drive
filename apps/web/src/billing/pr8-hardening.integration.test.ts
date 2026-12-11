import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const stripeMocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  priceRetrieve: vi.fn(),
  meterRetrieve: vi.fn(),
  customerRetrieve: vi.fn(),
  customerCreate: vi.fn(),
  subscriptionRetrieve: vi.fn(),
  subscriptionUpdate: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: class StripeMock {
    static errors = {
      StripeInvalidRequestError: class StripeInvalidRequestError extends Error {
        code?: string;
      },
    };
    webhooks = { constructEvent: stripeMocks.constructEvent };
    prices = { retrieve: stripeMocks.priceRetrieve };
    billing = { meters: { retrieve: stripeMocks.meterRetrieve } };
    customers = {
      retrieve: stripeMocks.customerRetrieve,
      create: stripeMocks.customerCreate,
    };
    subscriptions = {
      retrieve: stripeMocks.subscriptionRetrieve,
      update: stripeMocks.subscriptionUpdate,
    };
  },
}));

import { getPool } from '../db/client';
import { ensureConcurrentIndex } from '../db/concurrent-index';
import { handleApiRequest, handleConsoleApiRequest } from '../api/handler';
import { confirmClaim, mintClaimLink } from '../api/claim';
import { handlePartnerUsageRequest } from '../api/partner';
import { cleanupExpiredUploads } from '../api/upload-cleanup';
import { setVerifiedConsoleEmailsResolverForTests } from '../console/identity';
import {
  billingSummary,
  EgressAttributionRetryableError,
  MAX_BILLING_NOTIFICATIONS_PER_PERIOD,
  recordTransfer,
} from './ledger';
import { drainOutboxes } from './maintenance';
import { createCheckout, processStripeWebhook } from './providers';

const consoleOrigin = 'http://console.test';
const apiOrigin = 'http://api.test';
const cleanupAccountIds: string[] = [];
const cleanupEventIds: string[] = [];
const cleanupTables: string[] = [];

function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function consoleRequest(userId: string, path: string, method = 'GET', body?: unknown) {
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (method !== 'GET') headers.set('origin', consoleOrigin);
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleConsoleApiRequest(new Request(`${consoleOrigin}/api/console${path}`, init), userId);
}

function apiRequest(path: string, apiKey: string, method = 'GET') {
  return handleApiRequest(
    new Request(`${apiOrigin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}` },
    }),
  );
}

beforeAll(async () => {
  const pool = getPool();
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});

afterEach(() => {
  setVerifiedConsoleEmailsResolverForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  const pool = getPool();
  for (const table of cleanupTables) {
    await pool.query(`DROP TABLE IF EXISTS "${table}"`);
  }
  if (cleanupEventIds.length) {
    await pool.query('DELETE FROM stripe_events WHERE id = ANY($1::text[])', [cleanupEventIds]);
  }
  if (cleanupAccountIds.length) {
    await pool.query(
      'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))',
      [cleanupAccountIds],
    );
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [cleanupAccountIds]);
  }
});

describe('PR 8: verified alert recipients and bounded notifications', () => {
  it('blocks existing unverified emails, skips zero-total zero-threshold, caps period notifications, and cancels newly unverified recipients outside tx', async () => {
    const pool = getPool();
    const userId = `e2e_pr8_alerts_${randomUUID().replaceAll('-', '_')}`;
    const verifiedEmail = `verified-${randomUUID()}@example.test`;
    let currentlyVerified = true;
    setVerifiedConsoleEmailsResolverForTests(async (id) =>
      id === userId && currentlyVerified ? [verifiedEmail] : [],
    );

    const accountId = (
      await pool.query<{ id: string }>(
        'INSERT INTO accounts (name, external_clerk_user_id) VALUES ($1, $2) RETURNING id',
        [`pr8-alerts-${randomUUID()}`, userId],
      )
    ).rows[0]!.id;
    cleanupAccountIds.push(accountId);

    // 1. Existing stored unverified address (alert_email_verified_at IS NULL) must not queue.
    await pool.query(
      `INSERT INTO billing_accounts
         (account_id, plan, subscription_status, alert_threshold_cents, alert_email, alert_email_verified_at)
       VALUES ($1, 'developer', 'active', 0, 'legacy-unverified@example.test', NULL)`,
      [accountId],
    );
    await billingSummary(accountId);
    expect(
      (await pool.query('SELECT 1 FROM billing_notifications WHERE account_id = $1', [accountId]))
        .rowCount,
    ).toBe(0);

    // Even if a notification was already queued for that unverified address, drainOutboxes cancels it.
    await pool.query(
      `INSERT INTO billing_notifications (account_id, period_start, threshold_cents, email)
       VALUES ($1, date_trunc('month', now()), 100, 'legacy-unverified@example.test')`,
      [accountId],
    );
    const sent: string[] = [];
    await drainOutboxes({
      meterDeliveryConfigured: () => false,
      emailConfigured: () => true,
      sendMeterReport: async () => undefined,
      sendBillingEmail: async ({ to }) => {
        sent.push(to);
      },
    });
    expect(sent).toEqual([]);
    expect(
      (await pool.query('SELECT 1 FROM billing_notifications WHERE account_id = $1', [accountId]))
        .rowCount,
    ).toBe(0);

    // 2. Legacy unverified alert_email must NOT block spendCapCents edits when resubmitted unchanged,
    // while keeping alert_email_verified_at NULL and queueing zero alerts.
    expect(
      (
        await consoleRequest(userId, '/billing/settings', 'PATCH', {
          spendCapCents: 1500,
          alertThresholdCents: 0,
          alertEmail: 'legacy-unverified@example.test',
        })
      ).status,
    ).toBe(200);
    const legacyAfterSpendCap = (
      await pool.query<{ spend_cap_cents: string; alert_email_verified_at: Date | null }>(
        'SELECT spend_cap_cents::text, alert_email_verified_at FROM billing_accounts WHERE account_id = $1',
        [accountId],
      )
    ).rows[0]!;
    expect(legacyAfterSpendCap).toEqual({
      spend_cap_cents: '1500',
      alert_email_verified_at: null,
    });
    expect(
      (await pool.query('SELECT 1 FROM billing_notifications WHERE account_id = $1', [accountId]))
        .rowCount,
    ).toBe(0);

    // Setting a NEW/different unverified email is still rejected with 400.
    expect(
      (
        await consoleRequest(userId, '/billing/settings', 'PATCH', {
          spendCapCents: 1500,
          alertThresholdCents: 0,
          alertEmail: 'other-unverified@example.test',
        })
      ).status,
    ).toBe(400);

    // Switch to free plan (totalCents = 0) and set threshold = 0 with verified email.
    await pool.query("UPDATE billing_accounts SET plan = 'free' WHERE account_id = $1", [
      accountId,
    ]);
    await pool.query('DELETE FROM billing_periods WHERE account_id = $1', [accountId]);
    expect(
      (
        await consoleRequest(userId, '/billing/settings', 'PATCH', {
          spendCapCents: null,
          alertThresholdCents: 0,
          alertEmail: verifiedEmail,
        })
      ).status,
    ).toBe(200);
    // 3. Zero-threshold with zero period total must NOT queue a notification.
    expect(
      (await pool.query('SELECT 1 FROM billing_notifications WHERE account_id = $1', [accountId]))
        .rowCount,
    ).toBe(0);

    // 4. Positive period total: repeated threshold changes must hit MAX_BILLING_NOTIFICATIONS_PER_PERIOD.
    await pool.query(
      "UPDATE billing_accounts SET plan = 'developer', subscription_status = 'active' WHERE account_id = $1",
      [accountId],
    );
    for (let threshold = 1; threshold <= MAX_BILLING_NOTIFICATIONS_PER_PERIOD + 3; threshold++) {
      const res = await consoleRequest(userId, '/billing/settings', 'PATCH', {
        spendCapCents: null,
        alertThresholdCents: threshold,
        alertEmail: verifiedEmail,
      });
      expect(res.status).toBe(200);
    }
    const queuedCount = (
      await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM billing_notifications WHERE account_id = $1',
        [accountId],
      )
    ).rows[0]!.n;
    expect(queuedCount).toBe(MAX_BILLING_NOTIFICATIONS_PER_PERIOD);

    // 5. Verified send runs with NO DB transaction lock held on accounts!
    // Leave 2 notifications queued: send 1 while verified, then unverify before the 2nd.
    await pool.query(
      `DELETE FROM billing_notifications
        WHERE id IN (
          SELECT id FROM billing_notifications WHERE account_id = $1 ORDER BY threshold_cents OFFSET 2
        )`,
      [accountId],
    );
    let sawUnlockedAccountDuringResend = false;
    await drainOutboxes({
      meterDeliveryConfigured: () => false,
      emailConfigured: () => true,
      sendMeterReport: async () => undefined,
      sendBillingEmail: async ({ to }) => {
        // Prove no transaction holds FOR UPDATE on accounts during Resend HTTP.
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const locked = await client.query(
            'SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT',
            [accountId],
          );
          sawUnlockedAccountDuringResend = locked.rowCount === 1;
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
        sent.push(to);
        // Revoke verification in Clerk before the next notification is processed!
        currentlyVerified = false;
      },
    });
    expect(sawUnlockedAccountDuringResend).toBe(true);
    expect(sent).toEqual([verifiedEmail]);
    // The second queued notification was canceled when recipient became unverified,
    // and alert_email_verified_at was cleared on billing_accounts.
    const remaining = await pool.query<{ sent_at: Date | null }>(
      'SELECT sent_at FROM billing_notifications WHERE account_id = $1',
      [accountId],
    );
    expect(remaining.rows).toHaveLength(1);
    expect(remaining.rows[0]!.sent_at).toBeInstanceOf(Date);
    const verifiedAt = (
      await pool.query<{ alert_email_verified_at: Date | null }>(
        'SELECT alert_email_verified_at FROM billing_accounts WHERE account_id = $1',
        [accountId],
      )
    ).rows[0]!.alert_email_verified_at;
    expect(verifiedAt).toBeNull();
  });
});

describe('PR 8: claim-safe egress attribution', () => {
  it('retries across a partner claim merge between owner lookup and lock, and surfaces retryable failure when owner keeps moving', async () => {
    vi.stubEnv('S3_BUCKET', 'pr8-egress-bucket');
    const pool = getPool();
    const partnerUserId = `pu_${randomUUID().replaceAll('-', '_')}`;
    const targetClerkUser = `e2e_claim_target_${randomUUID().replaceAll('-', '_')}`;

    // Create target Clerk account (non-empty so claim triggers a merge!).
    const targetAccountId = (
      await pool.query<{ id: string }>(
        'INSERT INTO accounts (name, external_clerk_user_id) VALUES ($1, $2) RETURNING id',
        [`target-${randomUUID()}`, targetClerkUser],
      )
    ).rows[0]!.id;
    cleanupAccountIds.push(targetAccountId);
    await pool.query("INSERT INTO drives (account_id, name) VALUES ($1, 'existing-drive')", [
      targetAccountId,
    ]);
    await pool.query("INSERT INTO agents (account_id, name) VALUES ($1, 'existing-agent')", [
      targetAccountId,
    ]);

    // Create source partner account with a drive, file, and version.
    const sourceAccountId = (
      await pool.query<{ id: string }>(
        `INSERT INTO accounts (name, external_partner, external_partner_user_id)
         VALUES ($1, 'freepi', $2) RETURNING id`,
        [`source-${randomUUID()}`, partnerUserId],
      )
    ).rows[0]!.id;
    cleanupAccountIds.push(sourceAccountId);
    const sourceAgentId = (
      await pool.query<{ id: string }>(
        "INSERT INTO agents (account_id, name) VALUES ($1, 'free-pi-cli') RETURNING id",
        [sourceAccountId],
      )
    ).rows[0]!.id;
    const sourceDriveId = (
      await pool.query<{ id: string }>(
        "INSERT INTO drives (account_id, name) VALUES ($1, 'freepi') RETURNING id",
        [sourceAccountId],
      )
    ).rows[0]!.id;
    await pool.query('UPDATE accounts SET partner_drive_id = $2 WHERE id = $1', [
      sourceAccountId,
      sourceDriveId,
    ]);
    const fileId = (
      await pool.query<{ id: string }>(
        "INSERT INTO files (drive_id, path) VALUES ($1, '/claim-test.bin') RETURNING id",
        [sourceDriveId],
      )
    ).rows[0]!.id;
    const objectKey = `objects/${sourceAccountId}/${randomUUID()}`;
    await pool.query(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1, $2, $3, 1024, 'wrapped', $4)`,
      [fileId, sourceDriveId, objectKey, sourceAgentId],
    );

    const claimClient = await pool.connect();
    let claimToken = '';
    try {
      await claimClient.query('BEGIN');
      const minted = await mintClaimLink(claimClient, sourceAccountId, 'test-user');
      claimToken = minted.url.split('#t=')[1]!;
      await claimClient.query('COMMIT');
    } finally {
      claimClient.release();
    }

    const requestId = `CLAIM-MERGE-${randomUUID()}`;
    let mergedDuringLookup = false;
    await recordTransfer(
      {
        bucket: 'pr8-egress-bucket',
        requestId,
        objectKey,
        bytes: 4096n,
        occurredAt: new Date(),
      },
      {
        beforeLock: async (candidateId, attempt) => {
          if (attempt === 1 && candidateId === sourceAccountId) {
            const res = await confirmClaim(claimToken, targetClerkUser, {
              operation: 'merge',
              target: targetAccountId,
            });
            expect(res.state).toBe('claimed');
            mergedDuringLookup = true;
          }
        },
      },
    );
    expect(mergedDuringLookup).toBe(true);

    // Exactly one event attributed to the final target owner!
    const events = await pool.query<{ account_id: string; bytes_sent: string }>(
      'SELECT account_id, bytes_sent::text AS bytes_sent FROM billing_egress_events WHERE id = $1',
      [`pr8-egress-bucket:${requestId}`],
    );
    expect(events.rows).toEqual([{ account_id: targetAccountId, bytes_sent: '4096' }]);

    // Idempotent replay with same bytes succeeds; conflicting bytes throws.
    await recordTransfer({
      bucket: 'pr8-egress-bucket',
      requestId,
      objectKey,
      bytes: 4096n,
      occurredAt: new Date(),
    });
    await expect(
      recordTransfer({
        bucket: 'pr8-egress-bucket',
        requestId,
        objectKey,
        bytes: 9999n,
        occurredAt: new Date(),
      }),
    ).rejects.toThrow(/conflict/i);

    // Bounded retries: if owner keeps moving on every attempt, surface retryable error.
    const thirdAccountId = (
      await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
        `third-${randomUUID()}`,
      ])
    ).rows[0]!.id;
    cleanupAccountIds.push(thirdAccountId);
    const movingReqId = `MOVING-${randomUUID()}`;
    await expect(
      recordTransfer(
        {
          bucket: 'pr8-egress-bucket',
          requestId: movingReqId,
          objectKey,
          bytes: 128n,
          occurredAt: new Date(),
        },
        {
          maxAttempts: 2,
          beforeLock: async (candidateId) => {
            const nextOwner = candidateId === targetAccountId ? thirdAccountId : targetAccountId;
            await pool.query('UPDATE drives SET account_id = $2 WHERE id = $1', [
              sourceDriveId,
              nextOwner,
            ]);
          },
        },
      ),
    ).rejects.toBeInstanceOf(EgressAttributionRetryableError);
    expect(
      (
        await pool.query('SELECT 1 FROM billing_egress_events WHERE id = $1', [
          `pr8-egress-bucket:${movingReqId}`,
        ])
      ).rowCount,
    ).toBe(0);
  });
});

describe('PR 8: Stripe tier-change and webhook state machines', () => {
  function configureStripeEnv() {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_pr8_fixture');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_pr8_fixture');
    vi.stubEnv('STRIPE_DEVELOPER_PRICE_ID', 'price_dev_pr8');
    vi.stubEnv('STRIPE_TEAM_PRICE_ID', 'price_team_pr8');
    vi.stubEnv('STRIPE_USAGE_PRICE_ID', 'price_usage_pr8');
    vi.stubEnv('STRIPE_METER_EVENT_NAME', 'agent_drive_overage_cents');
    vi.stubEnv('AGENT_DRIVE_PUBLIC_URL', 'https://app.example.test');
    vi.stubEnv('S3_EGRESS_METERING', 'none');
    vi.stubEnv('BILLING_DRIVE_MONTH_CENTS', '100');
    vi.stubEnv('BILLING_STORAGE_GIB_MONTH_CENTS', '10');
    vi.stubEnv('BILLING_EGRESS_GIB_CENTS', '10');
    vi.stubEnv('BILLING_OPERATIONS_1000_CENTS', '100');
  }

  function mockStripeValidation(
    subRetriever: (id: string) => Promise<unknown>,
    subUpdater?: (id: string, params: unknown, opts: unknown) => Promise<unknown>,
  ) {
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
        meter: usageType === 'metered' ? 'mtr_pr8' : null,
      },
    });
    stripeMocks.customerRetrieve.mockImplementation(async (id: string) => ({ id, deleted: false }));
    stripeMocks.priceRetrieve.mockImplementation(async (id: string) => {
      if (id === 'price_dev_pr8') return fakePrice(id, 2000, 'licensed');
      if (id === 'price_team_pr8') return fakePrice(id, 20000, 'licensed');
      return fakePrice(id, 1, 'metered');
    });
    stripeMocks.meterRetrieve.mockImplementation(async () => ({
      event_name: 'agent_drive_overage_cents',
      livemode: false,
      default_aggregation: { formula: 'sum' },
      customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
      value_settings: { event_payload_key: 'value' },
      status: 'active',
    }));
    stripeMocks.subscriptionRetrieve.mockImplementation(subRetriever);
    stripeMocks.subscriptionUpdate.mockImplementation(
      subUpdater ??
        (async () => {
          throw new Error('Unexpected subscriptions.update');
        }),
    );
  }

  it('persists and reuses tier-change idempotency key, holds no DB lock during Stripe HTTP, and reconciles remote success', async () => {
    configureStripeEnv();
    const pool = getPool();
    const accountId = (
      await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
        `pr8-tier-${randomUUID()}`,
      ])
    ).rows[0]!.id;
    cleanupAccountIds.push(accountId);
    const customerId = `cus_pr8_${randomUUID().slice(0, 8)}`;
    const subId = `sub_pr8_${randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO billing_accounts
         (account_id, plan, stripe_customer_id, stripe_subscription_id, subscription_status)
       VALUES ($1, 'developer', $2, $3, 'active')`,
      [accountId, customerId, subId],
    );

    let stripePrice = 'price_dev_pr8';
    const seenKeys: string[] = [];
    let failNextUpdate = true;
    let lockFreeDuringStripe = false;
    let duplicateWorkerBlocked = false;

    mockStripeValidation(
      async () => ({
        id: subId,
        customer: customerId,
        status: 'active',
        metadata: { accountId },
        items: {
          data: [
            { id: 'si_base', price: stripePrice, quantity: 1 },
            { id: 'si_usage', price: 'price_usage_pr8', quantity: 1 },
          ],
        },
      }),
      async (_id, _params, opts) => {
        const key = (opts as { idempotencyKey?: string }).idempotencyKey ?? '';
        seenKeys.push(key);
        // Prove no DB transaction holds FOR UPDATE on billing_accounts during Stripe HTTP!
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const row = await client.query(
            'SELECT tier_change_idempotency_key FROM billing_accounts WHERE account_id = $1 FOR UPDATE NOWAIT',
            [accountId],
          );
          lockFreeDuringStripe = row.rows[0]?.tier_change_idempotency_key === key;
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
        // While lease is live, a concurrent worker must be rejected with conflict.
        try {
          await createCheckout(accountId, 'team');
        } catch (err) {
          duplicateWorkerBlocked = (err as { code?: string }).code === 'conflict';
        }
        if (failNextUpdate) {
          failNextUpdate = false;
          throw new Error('ambiguous Stripe network timeout');
        }
        stripePrice = 'price_team_pr8';
        return {
          id: subId,
          customer: customerId,
          status: 'active',
          items: {
            data: [
              { id: 'si_base', price: stripePrice, quantity: 1 },
              { id: 'si_usage', price: 'price_usage_pr8', quantity: 1 },
            ],
          },
        };
      },
    );

    // 1. First attempt fails ambiguously -> lease released, idempotency key retained!
    await expect(createCheckout(accountId, 'team')).rejects.toThrow('ambiguous Stripe');
    expect(lockFreeDuringStripe).toBe(true);
    expect(duplicateWorkerBlocked).toBe(true);
    const afterFailure = (
      await pool.query<{
        tier_change_idempotency_key: string | null;
        tier_change_lease_until: Date | null;
      }>(
        'SELECT tier_change_idempotency_key, tier_change_lease_until FROM billing_accounts WHERE account_id = $1',
        [accountId],
      )
    ).rows[0]!;
    expect(afterFailure.tier_change_idempotency_key).toBe(seenKeys[0]);
    expect(afterFailure.tier_change_lease_until).toBeNull();

    // 2. Retry reuses the EXACT same idempotency key and completes!
    const result = await createCheckout(accountId, 'team');
    expect(result).toEqual({ updated: true });
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[1]).toBe(seenKeys[0]);

    // 3. Crash after remote success (Stripe already on developer, DB still on team):
    // reconciliation skips subscriptions.update and completes cleanly!
    stripePrice = 'price_dev_pr8';
    const keysBeforeReconcile = seenKeys.length;
    const reconciled = await createCheckout(accountId, 'developer');
    expect(reconciled).toEqual({ updated: true });
    expect(seenKeys).toHaveLength(keysBeforeReconcile);
    expect(
      (
        await pool.query<{ plan: string }>(
          'SELECT plan FROM billing_accounts WHERE account_id = $1',
          [accountId],
        )
      ).rows[0]!.plan,
    ).toBe('developer');
  });

  it('preserves webhook event ordering when newer webhook completes while older is in flight without holding DB locks', async () => {
    configureStripeEnv();
    const pool = getPool();
    const accountId = (
      await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
        `pr8-webhook-${randomUUID()}`,
      ])
    ).rows[0]!.id;
    cleanupAccountIds.push(accountId);
    const customerId = `cus_wh_${randomUUID().slice(0, 8)}`;
    const subId = `sub_wh_${randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO billing_accounts (account_id, plan, stripe_customer_id) VALUES ($1, 'free', $2)`,
      [accountId, customerId],
    );

    const olderEventId = `evt_old_${randomUUID()}`;
    const newerEventId = `evt_new_${randomUUID()}`;
    cleanupEventIds.push(olderEventId, newerEventId);

    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolveGate) => {
      releaseOlder = resolveGate;
    });
    let olderEnteredStripe!: () => void;
    const olderReady = new Promise<void>((resolveReady) => {
      olderEnteredStripe = resolveReady;
    });
    let retrieveCount = 0;

    stripeMocks.constructEvent.mockImplementation((rawBody: string) => JSON.parse(rawBody));
    mockStripeValidation(async () => {
      retrieveCount += 1;
      if (retrieveCount === 1) {
        // Older webhook pauses in Stripe HTTP; prove DB lock is NOT held!
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const locked = await client.query(
            'SELECT account_id FROM billing_accounts WHERE account_id = $1 FOR UPDATE NOWAIT',
            [accountId],
          );
          expect(locked.rowCount).toBe(1);
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
        olderEnteredStripe();
        await olderGate;
        return {
          id: subId,
          customer: customerId,
          status: 'active',
          metadata: { accountId },
          items: {
            data: [
              { id: 'si_b', price: 'price_dev_pr8', quantity: 1 },
              { id: 'si_u', price: 'price_usage_pr8', quantity: 1 },
            ],
          },
        };
      }
      return {
        id: subId,
        customer: customerId,
        status: 'active',
        metadata: { accountId },
        items: {
          data: [
            { id: 'si_b', price: 'price_team_pr8', quantity: 1 },
            { id: 'si_u', price: 'price_usage_pr8', quantity: 1 },
          ],
        },
      };
    });

    const olderPayload = JSON.stringify({
      id: olderEventId,
      created: 1_700_000_100,
      livemode: false,
      type: 'customer.subscription.updated',
      data: { object: { id: subId, customer: customerId } },
    });
    const newerPayload = JSON.stringify({
      id: newerEventId,
      created: 1_700_000_200,
      livemode: false,
      type: 'customer.subscription.updated',
      data: { object: { id: subId, customer: customerId } },
    });

    const olderPromise = processStripeWebhook(olderPayload, 'sig_test');
    await olderReady;
    // Newer webhook arrives and commits while older is still in flight.
    await processStripeWebhook(newerPayload, 'sig_test');
    releaseOlder();
    await olderPromise;

    const finalState = (
      await pool.query<{ plan: string; stripe_event_created: string; stripe_event_id: string }>(
        'SELECT plan, stripe_event_created::text, stripe_event_id FROM billing_accounts WHERE account_id = $1',
        [accountId],
      )
    ).rows[0]!;
    expect(finalState).toEqual({
      plan: 'team',
      stripe_event_created: '1700000200',
      stripe_event_id: newerEventId,
    });
  });

  it('re-fetches instead of overwriting with a stale snapshot when two webhooks share the same event.created second', async () => {
    configureStripeEnv();
    const pool = getPool();
    const accountId = (
      await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
        `pr8-same-sec-${randomUUID()}`,
      ])
    ).rows[0]!.id;
    cleanupAccountIds.push(accountId);
    const customerId = `cus_ss_${randomUUID().slice(0, 8)}`;
    const subId = `sub_ss_${randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO billing_accounts (account_id, plan, stripe_customer_id) VALUES ($1, 'free', $2)`,
      [accountId, customerId],
    );

    const eventAId = `evt_ss_a_${randomUUID()}`;
    const eventBId = `evt_ss_b_${randomUUID()}`;
    cleanupEventIds.push(eventAId, eventBId);

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolveGate) => {
      releaseA = resolveGate;
    });
    let aEnteredStripe!: () => void;
    const aReady = new Promise<void>((resolveReady) => {
      aEnteredStripe = resolveReady;
    });
    let fetchCalls = 0;

    stripeMocks.constructEvent.mockImplementation((rawBody: string) => JSON.parse(rawBody));
    mockStripeValidation(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        // Event A fetches an older 'developer' snapshot and pauses.
        aEnteredStripe();
        await gateA;
        return {
          id: subId,
          customer: customerId,
          status: 'active',
          metadata: { accountId },
          items: {
            data: [
              { id: 'si_b', price: 'price_dev_pr8', quantity: 1 },
              { id: 'si_u', price: 'price_usage_pr8', quantity: 1 },
            ],
          },
        };
      }
      // Event B (call 2) and Event A's retry re-fetch (call 3) both observe the fresh 'team' state.
      return {
        id: subId,
        customer: customerId,
        status: 'active',
        metadata: { accountId },
        items: {
          data: [
            { id: 'si_b', price: 'price_team_pr8', quantity: 1 },
            { id: 'si_u', price: 'price_usage_pr8', quantity: 1 },
          ],
        },
      };
    });

    const sameTimestamp = 1_700_000_500;
    const payloadA = JSON.stringify({
      id: eventAId,
      created: sameTimestamp,
      livemode: false,
      type: 'customer.subscription.updated',
      data: { object: { id: subId, customer: customerId } },
    });
    const payloadB = JSON.stringify({
      id: eventBId,
      created: sameTimestamp,
      livemode: false,
      type: 'customer.subscription.updated',
      data: { object: { id: subId, customer: customerId } },
    });

    const promiseA = processStripeWebhook(payloadA, 'sig_test');
    await aReady;
    // Event B arrives in the same second and commits 'team' first.
    await processStripeWebhook(payloadB, 'sig_test');
    releaseA();
    await promiseA;

    // Event A detected the concurrent revision change and re-fetched (3 total retrieves),
    // so the final plan remains 'team' rather than regressing to the stale 'developer' snapshot!
    expect(fetchCalls).toBe(3);
    const finalPlan = (
      await pool.query<{ plan: string }>(
        'SELECT plan FROM billing_accounts WHERE account_id = $1',
        [accountId],
      )
    ).rows[0]!.plan;
    expect(finalPlan).toBe('team');
  });
});

describe('PR 8: S3 upload cleanup lease/fencing state machine', () => {
  it('deletes objects outside any DB transaction, skips leased rows, and recovers expired claims', async () => {
    const pool = getPool();
    const accountId = (
      await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
        `pr8-cleanup-${randomUUID()}`,
      ])
    ).rows[0]!.id;
    cleanupAccountIds.push(accountId);
    const agentId = (
      await pool.query<{ id: string }>(
        "INSERT INTO agents (account_id, name) VALUES ($1, 'a') RETURNING id",
        [accountId],
      )
    ).rows[0]!.id;
    const driveId = (
      await pool.query<{ id: string }>(
        "INSERT INTO drives (account_id, name) VALUES ($1, 'd') RETURNING id",
        [accountId],
      )
    ).rows[0]!.id;
    const keyId = (
      await pool.query<{ id: string }>(
        `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
         VALUES ($1, $2, 'k', $3, $4::uuid[], ARRAY['write']) RETURNING id`,
        [accountId, agentId, sha256Hex(randomUUID()), [driveId]],
      )
    ).rows[0]!.id;

    const insertExpired = async (suffix: string) => {
      const stagingKey = `staging/${accountId}/${suffix}-${randomUUID()}`;
      const id = (
        await pool.query<{ id: string }>(
          `INSERT INTO upload_intents
             (api_key_id, account_id, agent_id, drive_id, path, staging_key, ciphertext_size, wrapped_key, conditional_mode, expires_at)
           VALUES ($1, $2, $3, $4, '/a', $5, 16, 'w', 'unconditional', now() - interval '10 minutes')
           RETURNING id`,
          [keyId, accountId, agentId, driveId, stagingKey],
        )
      ).rows[0]!.id;
      return { id, stagingKey };
    };

    const intent1 = await insertExpired('live');
    let unlockedDuringS3 = false;
    let concurrentCleaned = -1;
    const deletedKeys: string[] = [];

    const cleaned1 = await cleanupExpiredUploads(10, accountId, {
      deleteObject: async (key) => {
        deletedKeys.push(key);
        // Verify row is NOT locked in an open transaction during S3 I/O, and lease is committed!
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const row = await client.query<{
            cleanup_lease_owner: string | null;
            cleanup_lease_until: Date | null;
          }>(
            'SELECT cleanup_lease_owner, cleanup_lease_until FROM upload_intents WHERE id = $1 FOR UPDATE NOWAIT',
            [intent1.id],
          );
          unlockedDuringS3 =
            row.rows[0]?.cleanup_lease_owner !== null && row.rows[0]?.cleanup_lease_until !== null;
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
        // A concurrent worker must skip the leased intent!
        concurrentCleaned = await cleanupExpiredUploads(10, accountId, {
          deleteObject: async () => {
            throw new Error('Concurrent worker should not touch leased intent');
          },
        });
      },
    });
    expect(cleaned1).toBe(1);
    expect(unlockedDuringS3).toBe(true);
    expect(concurrentCleaned).toBe(0);
    expect(deletedKeys).toEqual([intent1.stagingKey]);

    // Expired lease (simulating a crashed worker) is reclaimed and cleaned up!
    const intent2 = await insertExpired('expired-lease');
    await pool.query(
      `UPDATE upload_intents
          SET cleanup_lease_owner = $2::uuid, cleanup_lease_until = now() - interval '1 minute'
        WHERE id = $1`,
      [intent2.id, randomUUID()],
    );
    const recovered = await cleanupExpiredUploads(10, accountId, {
      deleteObject: async (key) => {
        deletedKeys.push(key);
      },
    });
    expect(recovered).toBe(1);
    expect(deletedKeys).toEqual([intent1.stagingKey, intent2.stagingKey]);
  });
});

describe('PR 8: concurrent index helper retry and invalid-index recovery', () => {
  it('creates a valid concurrent index, retries idempotently, and recovers an INVALID index', async () => {
    const pool = getPool();
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const table = `pr8_idx_test_${suffix}`;
    const indexName = `${table}_key_created_idx`;
    cleanupTables.push(table);

    await pool.query(
      `CREATE TABLE "${table}" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), api_key_id uuid, created_at timestamptz NOT NULL DEFAULT now())`,
    );

    const spec = {
      table,
      indexName,
      columnsSql: '"api_key_id", "created_at"',
      whereSql: '"api_key_id" IS NOT NULL',
      lockTimeout: '5s',
    };

    expect(await ensureConcurrentIndex(pool, spec)).toBe('created');
    expect(await ensureConcurrentIndex(pool, spec)).toBe('already_valid');

    // Simulate a previous interrupted concurrent build by marking the index INVALID in pg_index
    // (if role lacks superuser on pg_index, skip only the catalog mutation; otherwise verify full recovery).
    let markedInvalid = false;
    try {
      await pool.query(
        `UPDATE pg_index SET indisvalid = false
          WHERE indexrelid = (SELECT oid FROM pg_class WHERE relname = $1)`,
        [indexName],
      );
      markedInvalid = true;
    } catch {
      markedInvalid = false;
    }
    if (markedInvalid) {
      expect(await ensureConcurrentIndex(pool, spec)).toBe('recovered_and_created');
      const valid = (
        await pool.query<{ indisvalid: boolean }>(
          `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`,
          [indexName],
        )
      ).rows[0]!.indisvalid;
      expect(valid).toBe(true);
    }
  });
});

describe('PR 8: truly read-only scoped usage and bounded partner usage', () => {
  it('performs zero billing writes/locks on GET /api/v1/usage and preserves PR #184 visibility policy', async () => {
    const pool = getPool();
    const accountId = (
      await pool.query<{ id: string }>('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
        `pr8-usage-${randomUUID()}`,
      ])
    ).rows[0]!.id;
    cleanupAccountIds.push(accountId);
    const agentId = (
      await pool.query<{ id: string }>(
        "INSERT INTO agents (account_id, name) VALUES ($1, 'a') RETURNING id",
        [accountId],
      )
    ).rows[0]!.id;
    const driveA = (
      await pool.query<{ id: string }>(
        "INSERT INTO drives (account_id, name) VALUES ($1, 'drive-a') RETURNING id",
        [accountId],
      )
    ).rows[0]!.id;
    const driveB = (
      await pool.query<{ id: string }>(
        "INSERT INTO drives (account_id, name) VALUES ($1, 'drive-b') RETURNING id",
        [accountId],
      )
    ).rows[0]!.id;

    const scopedToken = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
       VALUES ($1, $2, 'scoped', $3, $4::uuid[], ARRAY['read'])`,
      [accountId, agentId, sha256Hex(scopedToken), [driveA]],
    );

    const oauthClientId = (
      await pool.query<{ id: string }>(
        `INSERT INTO oauth_clients (client_name, redirect_uris, ip_hash)
         VALUES ('PR8 MCP', ARRAY['https://client.example.test/cb'], $1) RETURNING id`,
        [sha256Hex('127.0.0.1')],
      )
    ).rows[0]!.id;
    const mcpToken = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, oauth_client_id)
       VALUES ($1, $2, 'mcp', $3, $4::uuid[], ARRAY['read'], $5)`,
      [accountId, agentId, sha256Hex(mcpToken), [driveA], oauthClientId],
    );

    // Assert NO billing rows exist before GET /api/v1/usage.
    const billingCounts = async () =>
      (
        await pool.query<{ accounts: number; periods: number; notifications: number }>(
          `SELECT (SELECT count(*)::int FROM billing_accounts WHERE account_id = $1) AS accounts,
                  (SELECT count(*)::int FROM billing_periods WHERE account_id = $1) AS periods,
                  (SELECT count(*)::int FROM billing_notifications WHERE account_id = $1) AS notifications`,
          [accountId],
        )
      ).rows[0]!;
    expect(await billingCounts()).toEqual({ accounts: 0, periods: 0, notifications: 0 });

    // 1. Ordinary scoped key: read-only, null account-level fields, only driveA visible.
    const scopedRes = await apiRequest('/usage', scopedToken);
    expect(scopedRes.status).toBe(200);
    const scopedBody = (await scopedRes.json()) as Record<string, unknown>;
    expect(scopedBody.subscriptionStatus).toBeNull();
    expect(scopedBody.overageBilled).toBeNull();
    expect(scopedBody.allowanceUsage).toBeNull();
    expect(scopedBody.operations).toBeNull();
    expect((scopedBody.drives as Array<{ id: string }>).map((d) => d.id)).toEqual([driveA]);
    expect(await billingCounts()).toEqual({ accounts: 0, periods: 0, notifications: 0 });

    // 2. Remote-MCP OAuth key: receives PR #184 account view while STILL performing zero writes!
    const mcpRes = await apiRequest('/usage', mcpToken);
    expect(mcpRes.status).toBe(200);
    const mcpBody = (await mcpRes.json()) as Record<string, unknown>;
    expect(mcpBody.overageBilled).toBe(false);
    expect(mcpBody.allowanceUsage).toEqual({
      drives: 2,
      storageBytes: '0',
      operations: '1',
      downloadBytes: '0',
    });
    expect((mcpBody.drives as Array<{ id: string }>).map((d) => d.id)).toEqual([driveA]);
    expect(driveB).toBeTruthy();
    expect(await billingCounts()).toEqual({ accounts: 0, periods: 0, notifications: 0 });
  });

  it('bounds partner usage with limit and cursor pagination', async () => {
    const pool = getPool();
    const secret = `partner-secret-${randomUUID()}`;
    vi.stubEnv('AGENT_DRIVE_PARTNERS', `freepi:${sha256Hex(secret)}`);
    const prefix = `pr8_page_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const u1 = `${prefix}_1`;
    const u2 = `${prefix}_2`;
    for (const u of [u1, u2]) {
      const id = (
        await pool.query<{ id: string }>(
          `INSERT INTO accounts (name, external_partner, external_partner_user_id)
           VALUES ($1, 'freepi', $2) RETURNING id`,
          [`p-${u}`, u],
        )
      ).rows[0]!.id;
      cleanupAccountIds.push(id);
    }

    const page1Res = await handlePartnerUsageRequest(
      new Request(`https://api.test/api/partner/usage?limit=1&cursor=${prefix}_0`, {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      accounts: { total: number };
      pagination: { limit: number; next_cursor: string | null };
    };
    expect(page1.accounts.total).toBe(1);
    expect(page1.pagination.limit).toBe(1);
    expect(page1.pagination.next_cursor).toBe(u1);

    const page2Res = await handlePartnerUsageRequest(
      new Request(`https://api.test/api/partner/usage?limit=1&cursor=${u1}`, {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { accounts: { total: number } };
    expect(page2.accounts.total).toBe(1);

    // Unfiltered request returns full partner totals without truncation.
    const fullRes = await handlePartnerUsageRequest(
      new Request('https://api.test/api/partner/usage', {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    expect(fullRes.status).toBe(200);
    const full = (await fullRes.json()) as {
      accounts: { total: number };
      pagination: { limit: number | null; next_cursor: string | null };
    };
    expect(full.accounts.total).toBeGreaterThanOrEqual(2);
    expect(full.pagination).toEqual({ limit: null, next_cursor: null });

    // Invalid limit rejected with 400.
    const badRes = await handlePartnerUsageRequest(
      new Request('https://api.test/api/partner/usage?limit=99999', {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    expect(badRes.status).toBe(400);
  });
});
