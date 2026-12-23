import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { ApiError } from '../api/errors';
import { getPool, withTransaction } from '../db/client';
import { billingOrigin, billingRates } from './policy';
import { billingState, lockBillingAccount } from './ledger';
import { uniqueCheckoutSession, type CheckoutCandidate } from './reconcile-policy';

const placeholder = /replace[-_]me/iu;

export function configured(value: string | undefined) {
  return !!value?.trim() && !placeholder.test(value);
}

export function checkoutConfigured() {
  return (
    configured(process.env.STRIPE_SECRET_KEY) &&
    configured(process.env.STRIPE_WEBHOOK_SECRET) &&
    configured(process.env.STRIPE_DEVELOPER_PRICE_ID) &&
    configured(process.env.STRIPE_TEAM_PRICE_ID) &&
    configured(process.env.STRIPE_USAGE_PRICE_ID) &&
    configured(process.env.STRIPE_METER_EVENT_NAME) &&
    configured(process.env.AGENT_DRIVE_PUBLIC_URL) &&
    billingRates() !== null &&
    (process.env.S3_EGRESS_METERING === 'none' ||
      (configured(process.env.S3_LOGS_BUCKET) && configured(process.env.S3_LOGS_PREFIX)))
  );
}

export function egressMeteringConfigured() {
  return (
    billingRates() !== null &&
    configured(process.env.S3_LOGS_BUCKET) &&
    configured(process.env.S3_LOGS_PREFIX)
  );
}

export function meterDeliveryConfigured() {
  return (
    configured(process.env.STRIPE_SECRET_KEY) &&
    stripeKeyMode() !== null &&
    configured(process.env.STRIPE_METER_EVENT_NAME)
  );
}

export function emailConfigured() {
  return configured(process.env.RESEND_API_KEY) && configured(process.env.EMAIL_FROM);
}

export async function closeStripeBillingForDeletion(
  accountId: string,
  customerId: string,
  maxChanges = 10,
) {
  const client = stripe();
  const customer = await client.customers.retrieve(customerId);
  if (customer.deleted) return true;
  if (customer.livemode !== stripeLiveMode() || customer.metadata.accountId !== accountId) {
    throw new ApiError('internal_error', 'The billing customer could not be verified.');
  }
  let changes = 0;
  for await (const session of client.checkout.sessions.list({
    customer: customerId,
    status: 'open',
    limit: 100,
  })) {
    if (changes >= maxChanges) return false;
    if (session.customer !== customerId || session.livemode !== stripeLiveMode()) {
      throw new ApiError('internal_error', 'The billing session could not be verified.');
    }
    changes++;
    try {
      await client.checkout.sessions.expire(
        session.id,
        {},
        { idempotencyKey: `delete-checkout/${accountId}/${session.id}` },
      );
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
      const current = await client.checkout.sessions.retrieve(session.id);
      if (
        current.status === 'open' ||
        current.customer !== customerId ||
        current.livemode !== stripeLiveMode()
      ) {
        throw error;
      }
    }
  }
  for await (const subscription of client.subscriptions.list({
    customer: customerId,
    status: 'all',
    limit: 100,
  })) {
    if (subscription.customer !== customerId || subscription.livemode !== stripeLiveMode()) {
      throw new ApiError('internal_error', 'The billing subscription could not be verified.');
    }
    if (['canceled', 'incomplete_expired'].includes(subscription.status)) continue;
    if (changes >= maxChanges) return false;
    changes++;
    const canceled = await client.subscriptions.cancel(
      subscription.id,
      { invoice_now: true, prorate: true },
      { idempotencyKey: `delete-subscription/${accountId}/${subscription.id}` },
    );
    if (canceled.status !== 'canceled') {
      throw new ApiError('internal_error', 'The billing subscription could not be canceled.');
    }
  }
  return true;
}

function stripeKeyMode() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (key?.startsWith('sk_live_') || key?.startsWith('rk_live_')) return 'live';
  if (key?.startsWith('sk_test_') || key?.startsWith('rk_test_')) return 'test';
  return null;
}

function stripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!configured(key)) throw new ApiError('internal_error', 'Stripe billing is not configured.');
  if (!stripeKeyMode()) throw new ApiError('internal_error', 'The Stripe key mode is invalid.');
  return new Stripe(key!, { timeout: 10_000 });
}

function stripeLiveMode() {
  return stripeKeyMode() === 'live';
}

function stripeCustomerMissing(error: unknown) {
  return (
    error instanceof Stripe.errors.StripeInvalidRequestError && error.code === 'resource_missing'
  );
}

/**
 * Stripe customer state machine (no DB transaction held across Stripe HTTP):
 * 1. Short read tx: lock billing_accounts and read current stripe_customer_id.
 * 2. External Stripe calls outside tx: retrieve stored customer (if any); if missing/deleted,
 *    create a customer using a deterministic idempotency key derived from (accountId, stored).
 *    A crash after remote success before DB commit replays the same key and reconciles cleanly.
 * 3. Fenced completion tx: conditionally persist created.id only if stripe_customer_id still
 *    matches the claimed `stored` value; otherwise return the concurrently committed customer ID.
 */
async function ensureUsableCustomer(
  accountId: string,
  client: Stripe,
  options: { requireExisting?: boolean } = {},
) {
  const stored = await withTransaction(async (db) => {
    const billing = await lockBillingAccount(db, accountId);
    if (options.requireExisting && !billing.stripe_customer_id) {
      throw new ApiError('conflict', 'A Stripe customer has not been created yet.');
    }
    return billing.stripe_customer_id;
  });

  if (stored) {
    try {
      const existing = await client.customers.retrieve(stored);
      if (!existing.deleted) return existing.id;
    } catch (error) {
      if (!stripeCustomerMissing(error)) throw error;
    }
  }

  const created = await client.customers.create(
    { metadata: { accountId, app: 'agent-drive' } },
    {
      idempotencyKey: stored
        ? `customer-replace/v2/${accountId}/${stored}`
        : `customer/v2/${accountId}`,
    },
  );

  return withTransaction(async (db) => {
    const billing = await lockBillingAccount(db, accountId);
    if (billing.stripe_customer_id !== stored) {
      if (billing.stripe_customer_id) return billing.stripe_customer_id;
    }
    await db.query(
      `UPDATE billing_accounts
          SET stripe_customer_id = $2
        WHERE account_id = $1 AND stripe_customer_id IS NOT DISTINCT FROM $3`,
      [accountId, created.id, stored],
    );
    return created.id;
  });
}

async function customerForAccount(accountId: string, client: Stripe) {
  return ensureUsableCustomer(accountId, client);
}

async function releaseTierChangeLease(accountId: string, revision: string, clearIntent: boolean) {
  await getPool().query(
    clearIntent
      ? `UPDATE billing_accounts
            SET tier_change_idempotency_key = NULL,
                tier_change_target_plan = NULL,
                tier_change_subscription_id = NULL,
                tier_change_lease_until = NULL,
                tier_change_created_at = NULL
          WHERE account_id = $1 AND tier_change_revision = $2`
      : `UPDATE billing_accounts
            SET tier_change_lease_until = NULL
          WHERE account_id = $1 AND tier_change_revision = $2`,
    [accountId, revision],
  );
}

/**
 * Stripe tier-change state machine (no DB transaction held across Stripe HTTP):
 * 1. Claim tx: lock billing_accounts, reject concurrent in-flight leases, reuse an existing
 *    unfinished key for the same (subscription, plan) within 23h, or persist a new intent + key
 *    and bump tier_change_revision as a fencing token with a 2-minute lease.
 * 2. External Stripe calls outside tx: retrieve subscription and reconcile first — if Stripe
 *    already has the target price (e.g., crash after remote success), skip update and proceed to
 *    fenced completion; otherwise call subscriptions.update with the persisted idempotency key.
 *    Deterministic 402 clears the intent; ambiguous failures release only the lease so retries
 *    reuse the persisted key and reconcile before repeating.
 * 3. Fenced completion tx: verify tier_change_revision still matches, snapshot billingState,
 *    update plan/status, clear intent, and bump tier_change_revision.
 */
async function changeSubscriptionTier(
  accountId: string,
  customer: string,
  plan: 'developer' | 'team',
  client: Stripe,
): Promise<{ updated?: true; portal?: true }> {
  const targetPrice =
    plan === 'developer'
      ? process.env.STRIPE_DEVELOPER_PRICE_ID!
      : process.env.STRIPE_TEAM_PRICE_ID!;

  const claimed = await withTransaction(async (db) => {
    const billing = await lockBillingAccount(db, accountId);
    if (!billing.stripe_customer_id || billing.stripe_customer_id !== customer) {
      throw new ApiError('conflict', 'The Stripe customer does not belong to this account.');
    }
    if (!billing.stripe_subscription_id) {
      throw new ApiError('conflict', 'The paid subscription is not available for update.');
    }
    if (!['active', 'trialing'].includes(billing.subscription_status ?? '')) {
      return { portal: true as const };
    }
    if (billing.tier_change_lease_until && billing.tier_change_lease_until.getTime() > Date.now()) {
      throw new ApiError('conflict', 'A plan change is already in progress. Please retry shortly.');
    }
    const canReuseKey =
      !!billing.tier_change_idempotency_key &&
      billing.tier_change_subscription_id === billing.stripe_subscription_id &&
      billing.tier_change_target_plan === plan &&
      !!billing.tier_change_created_at &&
      Date.now() - billing.tier_change_created_at.getTime() < 23 * 60 * 60 * 1000;

    if (canReuseKey) {
      const updated = await db.query<{ tier_change_revision: string }>(
        `UPDATE billing_accounts
            SET tier_change_revision = tier_change_revision + 1,
                tier_change_lease_until = clock_timestamp() + interval '2 minutes'
          WHERE account_id = $1
          RETURNING tier_change_revision::text AS tier_change_revision`,
        [accountId],
      );
      return {
        portal: false as const,
        subscriptionId: billing.stripe_subscription_id,
        idempotencyKey: billing.tier_change_idempotency_key!,
        revision: updated.rows[0]!.tier_change_revision,
      };
    }

    if (billing.tier_change_idempotency_key) {
      // A previous intent for another plan or older than 23h exists: acquire a lease and
      // reconcile actual Stripe state before issuing any new mutation key.
      const updated = await db.query<{ tier_change_revision: string }>(
        `UPDATE billing_accounts
            SET tier_change_revision = tier_change_revision + 1,
                tier_change_lease_until = clock_timestamp() + interval '2 minutes'
          WHERE account_id = $1
          RETURNING tier_change_revision::text AS tier_change_revision`,
        [accountId],
      );
      return {
        portal: false as const,
        subscriptionId: billing.stripe_subscription_id,
        idempotencyKey: null as string | null,
        revision: updated.rows[0]!.tier_change_revision,
      };
    }

    const newKey = `tier-change/v2/${accountId}/${billing.stripe_subscription_id}/${plan}/${randomUUID()}`;
    const updated = await db.query<{ tier_change_revision: string }>(
      `UPDATE billing_accounts
          SET tier_change_idempotency_key = $2,
              tier_change_target_plan = $3,
              tier_change_subscription_id = $4,
              tier_change_created_at = clock_timestamp(),
              tier_change_revision = tier_change_revision + 1,
              tier_change_lease_until = clock_timestamp() + interval '2 minutes'
        WHERE account_id = $1
        RETURNING tier_change_revision::text AS tier_change_revision`,
      [accountId, newKey, plan, billing.stripe_subscription_id],
    );
    return {
      portal: false as const,
      subscriptionId: billing.stripe_subscription_id,
      idempotencyKey: newKey,
      revision: updated.rows[0]!.tier_change_revision,
    };
  });

  if (claimed.portal) return { portal: true };

  let activeRevision = claimed.revision;
  let idempotencyKey = claimed.idempotencyKey;
  let nextStatus: Stripe.Subscription.Status;

  try {
    const current = await client.subscriptions.retrieve(claimed.subscriptionId);
    if (current.customer !== customer || !['active', 'trialing'].includes(current.status)) {
      await releaseTierChangeLease(accountId, activeRevision, true);
      return { portal: true };
    }
    const items = current.items.data;
    const base = items.find((item) => {
      const id = typeof item.price === 'string' ? item.price : item.price.id;
      return (
        id === process.env.STRIPE_DEVELOPER_PRICE_ID || id === process.env.STRIPE_TEAM_PRICE_ID
      );
    });
    const usage = items.find((item) => {
      const id = typeof item.price === 'string' ? item.price : item.price.id;
      return id === process.env.STRIPE_USAGE_PRICE_ID;
    });
    if (!base || !usage || items.length !== 2 || base.quantity !== 1) {
      await releaseTierChangeLease(accountId, activeRevision, true);
      throw new ApiError(
        'conflict',
        'The Stripe subscription items are incompatible with billing.',
      );
    }
    const currentId = typeof base.price === 'string' ? base.price : base.price.id;
    nextStatus = current.status;

    if (currentId !== targetPrice) {
      if (!idempotencyKey) {
        const freshKey = `tier-change/v2/${accountId}/${claimed.subscriptionId}/${plan}/${randomUUID()}`;
        const persisted = await getPool().query<{ tier_change_revision: string }>(
          `UPDATE billing_accounts
              SET tier_change_idempotency_key = $2,
                  tier_change_target_plan = $3,
                  tier_change_subscription_id = $4,
                  tier_change_created_at = clock_timestamp(),
                  tier_change_revision = tier_change_revision + 1,
                  tier_change_lease_until = clock_timestamp() + interval '2 minutes'
            WHERE account_id = $1 AND tier_change_revision = $5
            RETURNING tier_change_revision::text AS tier_change_revision`,
          [accountId, freshKey, plan, claimed.subscriptionId, activeRevision],
        );
        if (!persisted.rowCount) {
          throw new ApiError('conflict', 'Subscription state changed during plan update.');
        }
        activeRevision = persisted.rows[0]!.tier_change_revision;
        idempotencyKey = freshKey;
      }

      let updated: Stripe.Subscription;
      try {
        updated = await client.subscriptions.update(
          current.id,
          {
            items: [{ id: base.id, price: targetPrice, quantity: 1 }],
            proration_behavior: 'create_prorations',
            payment_behavior: 'error_if_incomplete',
          },
          { idempotencyKey },
        );
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 402) {
          await releaseTierChangeLease(accountId, activeRevision, true);
          throw new ApiError(
            'payment_required',
            'The plan change could not be completed. Update payment details in the billing portal and retry.',
            undefined,
            { upgradeUrl: `${billingOrigin()}/console/billing` },
          );
        }
        // Ambiguous or transient failure: release lease but retain idempotencyKey so retries
        // reconcile from Stripe and reuse the same key.
        await releaseTierChangeLease(accountId, activeRevision, false);
        throw error;
      }

      if (
        updated.customer !== customer ||
        !['active', 'trialing'].includes(updated.status) ||
        updated.items.data.length !== 2
      ) {
        await releaseTierChangeLease(accountId, activeRevision, false);
        throw new ApiError('conflict', 'Stripe returned an incompatible subscription update.');
      }
      const updatedUsage = updated.items.data.find((item) => {
        const id = typeof item.price === 'string' ? item.price : item.price.id;
        return id === process.env.STRIPE_USAGE_PRICE_ID;
      });
      const updatedBase = updated.items.data.find((item) => item.id === base.id);
      const updatedBasePrice =
        updatedBase && typeof updatedBase.price === 'string'
          ? updatedBase.price
          : updatedBase?.price.id;
      if (
        !updatedUsage ||
        updatedUsage.id !== usage.id ||
        !updatedBase ||
        updatedBase.quantity !== 1 ||
        updatedBasePrice !== targetPrice
      ) {
        await releaseTierChangeLease(accountId, activeRevision, false);
        throw new ApiError('conflict', 'Stripe returned an incompatible subscription update.');
      }
      nextStatus = updated.status;
    }
  } catch (error) {
    if (!(error instanceof ApiError)) {
      await releaseTierChangeLease(accountId, activeRevision, false);
    }
    throw error;
  }

  return withTransaction(async (db) => {
    const billing = await lockBillingAccount(db, accountId);
    if (
      billing.tier_change_revision !== activeRevision ||
      billing.stripe_subscription_id !== claimed.subscriptionId
    ) {
      throw new ApiError('conflict', 'Subscription state changed during plan update.');
    }
    await billingState(db, accountId);
    await db.query(
      `UPDATE billing_accounts
          SET plan = $2,
              subscription_status = $3,
              stripe_subscription_id = $4,
              tier_change_idempotency_key = NULL,
              tier_change_target_plan = NULL,
              tier_change_subscription_id = NULL,
              tier_change_lease_until = NULL,
              tier_change_created_at = NULL,
              tier_change_revision = tier_change_revision + 1
        WHERE account_id = $1 AND tier_change_revision = $5`,
      [accountId, plan, nextStatus, claimed.subscriptionId, activeRevision],
    );
    await billingState(db, accountId);
    return { updated: true as const };
  });
}

async function validatePrices(client: Stripe) {
  const baseIds = [process.env.STRIPE_DEVELOPER_PRICE_ID, process.env.STRIPE_TEAM_PRICE_ID];
  const usageId = process.env.STRIPE_USAGE_PRICE_ID;
  if (!baseIds.every(configured) || !configured(usageId))
    throw new ApiError('internal_error', 'Stripe price configuration is incomplete.');
  const prices = await Promise.all([...baseIds, usageId].map((id) => client.prices.retrieve(id!)));
  const developer = prices[0]!;
  const team = prices[1]!;
  const usage = prices[2]!;
  for (const [price, expected] of [
    [developer, 2000],
    [team, 20000],
  ] as const) {
    if (
      !price.active ||
      price.livemode !== stripeLiveMode() ||
      price.currency !== 'usd' ||
      price.unit_amount !== expected ||
      price.billing_scheme !== 'per_unit' ||
      price.transform_quantity !== null ||
      price.tiers_mode !== null ||
      price.recurring?.interval !== 'month' ||
      price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== 'licensed'
    )
      throw new ApiError('internal_error', 'Stripe base prices are not configured correctly.');
  }
  if (
    !usage.active ||
    usage.livemode !== stripeLiveMode() ||
    usage.currency !== 'usd' ||
    usage.unit_amount !== 1 ||
    usage.billing_scheme !== 'per_unit' ||
    usage.transform_quantity !== null ||
    usage.tiers_mode !== null ||
    usage.recurring?.interval !== 'month' ||
    usage.recurring.interval_count !== 1 ||
    usage.recurring.usage_type !== 'metered'
  )
    throw new ApiError('internal_error', 'Stripe usage price is not configured correctly.');
  if (!usage.recurring.meter)
    throw new ApiError('internal_error', 'The usage price must be attached to a Stripe meter.');
  const meter = await client.billing.meters.retrieve(usage.recurring.meter);
  if (
    meter.event_name !== process.env.STRIPE_METER_EVENT_NAME ||
    meter.livemode !== stripeLiveMode() ||
    meter.default_aggregation.formula !== 'sum' ||
    meter.customer_mapping.type !== 'by_id' ||
    meter.customer_mapping.event_payload_key !== 'stripe_customer_id' ||
    meter.value_settings.event_payload_key !== 'value' ||
    meter.status !== 'active'
  )
    throw new ApiError('internal_error', 'The Stripe usage meter is not configured correctly.');
}

function nextMonthStart(createdAt: Date) {
  return Math.floor(Date.UTC(createdAt.getUTCFullYear(), createdAt.getUTCMonth() + 1, 1) / 1000);
}

function checkoutKeyMatchesPlan(key: string | null | undefined, accountId: string, plan: string) {
  return !!key?.startsWith('checkout/') && key.includes(`/${accountId}/${plan}/`);
}

/**
 * Whether a failed checkout.sessions.create call proves that no session exists.
 * Stripe (idempotent requests docs) saves the result of the first request per key once execution
 * begins and replays it for retries, but does not save parameter-validation failures.
 * - invalid_request_error 400/404: validation refused the request before anything was created.
 *   On a reused key a session from an earlier attempt would have been replayed (same params), so
 *   a fresh 400/404 still proves none exists. Excluded: 409 (lock_timeout / in-flight key).
 * - authentication_error 401 / permission_error 403: only prove THIS attempt did not run. An
 *   earlier attempt on the same key (e.g. timed out) may have created a session that a rotated
 *   or restricted key can no longer see, so clear only when this call created the reservation.
 * NOT definitive: connection errors/timeouts (request may have been processed), api_error 5xx
 * (Stripe may have created the session and cached the result under the key), rate_limit_error
 * 429 (retry is safe but state is not proven), idempotency_error (a session from the original
 * key may exist), and anything unrecognized.
 */
function isDefinitiveStripeRejection(error: unknown, createdReservation: boolean) {
  const { type, statusCode } = (error ?? {}) as { type?: string; statusCode?: number };
  return (
    (type === 'StripeInvalidRequestError' && (statusCode === 400 || statusCode === 404)) ||
    (createdReservation &&
      ((type === 'StripeAuthenticationError' && statusCode === 401) ||
        (type === 'StripePermissionError' && statusCode === 403)))
  );
}

/**
 * Store a session whose reservation row was cleared by a concurrent rejected call. Re-adopts it
 * only while the account is usable (not deleting, no live subscription, no other reservation),
 * otherwise expires it so it cannot be paid for untracked. Always throws on the failure path.
 */
async function adoptLateSession(
  client: Stripe,
  accountId: string,
  session: Stripe.Checkout.Session,
  idempotencyKey: string,
  createdAt: Date | null,
) {
  let reason: unknown;
  try {
    const adopted = await withTransaction(async (db) => {
      const billing = await lockBillingAccount(db, accountId); // throws if the account is deleting
      const current = (
        await db.query<{
          checkout_idempotency_key: string | null;
          checkout_session_id: string | null;
        }>(
          'SELECT checkout_idempotency_key, checkout_session_id FROM billing_accounts WHERE account_id = $1',
          [accountId],
        )
      ).rows[0]!;
      if (
        current.checkout_idempotency_key ||
        current.checkout_session_id ||
        (billing.stripe_subscription_id &&
          ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(
            billing.subscription_status ?? '',
          ))
      )
        return false;
      await db.query(
        `UPDATE billing_accounts
            SET checkout_idempotency_key = $2, checkout_session_id = $3, checkout_created_at = $4
          WHERE account_id = $1`,
        [accountId, idempotencyKey, session.id, createdAt ?? new Date()],
      );
      return true;
    });
    if (adopted) return;
    reason = new ApiError('conflict', 'Checkout changed during creation. Please retry.');
  } catch (error) {
    reason = error;
  }
  try {
    await client.checkout.sessions.expire(
      session.id,
      {},
      { idempotencyKey: `checkout-expire/${session.id}` },
    );
  } catch {
    // Same reporting style as billing maintenance: loud, fixed message, no secrets.
    console.error('Checkout session could not be expired and needs operator cleanup:', session.id);
    throw new ApiError(
      'internal_error',
      'Checkout changed during creation and the new session could not be cancelled.',
    );
  }
  throw reason;
}

export async function createCheckout(accountId: string, plan: 'developer' | 'team') {
  if (!checkoutConfigured()) throw new ApiError('conflict', 'Paid checkout is not configured.');
  const client = stripe();
  await validatePrices(client);
  const customer = await customerForAccount(accountId, client);
  const idempotencyKey = `checkout/v4/${accountId}/${plan}/${randomUUID()}`;
  const reserved = await withTransaction(async (db) => {
    const billing = await lockBillingAccount(db, accountId);
    const checkout = await db.query<{
      checkout_idempotency_key: string | null;
      checkout_session_id: string | null;
      checkout_created_at: Date | null;
    }>(
      'SELECT checkout_idempotency_key, checkout_session_id, checkout_created_at FROM billing_accounts WHERE account_id = $1 FOR UPDATE',
      [accountId],
    );
    const {
      checkout_idempotency_key: currentKey,
      checkout_session_id: currentSession,
      checkout_created_at: createdAt,
    } = checkout.rows[0]!;
    if (
      billing.stripe_subscription_id &&
      ['active', 'trialing'].includes(billing.subscription_status ?? '')
    )
      return {
        update: true,
        portal: false,
        idempotencyKey: null,
        sessionId: null,
        createdAt: null,
        created: false,
      };
    if (
      billing.stripe_subscription_id &&
      ['past_due', 'unpaid', 'incomplete'].includes(billing.subscription_status ?? '')
    )
      return {
        update: false,
        portal: true,
        idempotencyKey: null,
        sessionId: null,
        createdAt: null,
        created: false,
      };
    if (currentKey) {
      if (!checkoutKeyMatchesPlan(currentKey, accountId, plan) && !currentSession)
        throw new ApiError('conflict', 'Resume the previous plan checkout before changing plans.');
      if (
        !currentSession &&
        (!createdAt || Date.now() - createdAt.getTime() >= 23 * 60 * 60 * 1000)
      )
        throw new ApiError(
          'conflict',
          'Checkout recovery is ambiguous after 23 hours; reconcile the Stripe checkout manually.',
        );
      return {
        update: false,
        portal: false,
        idempotencyKey: currentKey,
        sessionId: currentSession,
        createdAt,
        created: false,
      };
    }
    await db.query(
      `UPDATE billing_accounts
          SET checkout_idempotency_key = $2, checkout_created_at = now(), checkout_session_id = NULL
        WHERE account_id = $1`,
      [accountId, idempotencyKey],
    );
    const created = await db.query<{ checkout_created_at: Date }>(
      'SELECT checkout_created_at FROM billing_accounts WHERE account_id = $1',
      [accountId],
    );
    return {
      update: false,
      portal: false,
      idempotencyKey,
      sessionId: null,
      createdAt: created.rows[0]!.checkout_created_at,
      created: true,
    };
  });
  if (reserved.update) {
    const result = await changeSubscriptionTier(accountId, customer, plan, client);
    if (result.portal) return createPortal(accountId);
    return result;
  }
  if (reserved.portal) return createPortal(accountId);
  if (reserved.sessionId) {
    let previous = await client.checkout.sessions.retrieve(reserved.sessionId);
    if (previous.status === 'open') {
      if (checkoutKeyMatchesPlan(reserved.idempotencyKey, accountId, plan)) {
        if (previous.url) return { url: previous.url };
        throw new ApiError('internal_error', 'Stripe did not return a checkout URL.');
      }
      previous = await client.checkout.sessions.expire(
        previous.id,
        {},
        { idempotencyKey: `checkout-expire/${previous.id}` },
      );
    }
    if (previous.status !== 'expired')
      throw new ApiError('conflict', 'Checkout completed; subscription status is being updated.');
    await withTransaction(async (db) => {
      await lockBillingAccount(db, accountId);
      await db.query(
        `UPDATE billing_accounts SET checkout_idempotency_key = NULL, checkout_session_id = NULL,
                checkout_created_at = NULL
          WHERE account_id = $1 AND checkout_idempotency_key = $2`,
        [accountId, reserved.idempotencyKey],
      );
    });
    return createCheckout(accountId, plan);
  }
  const price =
    plan === 'developer'
      ? process.env.STRIPE_DEVELOPER_PRICE_ID!
      : process.env.STRIPE_TEAM_PRICE_ID!;
  const usage = process.env.STRIPE_USAGE_PRICE_ID!;
  let session: Stripe.Checkout.Session;
  try {
    // branding_settings requires API 2025-09-30.clover, which the pinned stripe@18.5.0
    // types predate, so it is requested for this call only and the field is typed here.
    const params: Stripe.Checkout.SessionCreateParams & {
      branding_settings: {
        display_name: string;
        icon: { type: 'url'; url: string };
      };
    } = {
      mode: 'subscription',
      customer,
      client_reference_id: accountId,
      ...(reserved.idempotencyKey!.startsWith('checkout/v4/')
        ? {
            metadata: {
              accountId,
              checkoutIdempotencyKey: reserved.idempotencyKey!,
              plan,
              app: 'agent-drive',
            },
          }
        : {}),
      line_items: [{ price, quantity: 1 }, { price: usage }],
      subscription_data: {
        billing_cycle_anchor: nextMonthStart(reserved.createdAt ?? new Date()),
        proration_behavior: 'create_prorations',
        metadata: { accountId, plan, app: 'agent-drive' },
        // API clover defaults new subscriptions to flexible billing; keep the classic behavior.
        billing_mode: { type: 'classic' },
      },
      success_url: `${billingOrigin()}/console/billing?checkout=success`,
      cancel_url: `${billingOrigin()}/console/billing?checkout=cancelled`,
      branding_settings: {
        display_name: 'Agent Drive',
        icon: { type: 'url', url: `${billingOrigin()}/icon.svg` },
      },
    };
    session = await client.checkout.sessions.create(params, {
      idempotencyKey: reserved.idempotencyKey!,
      apiVersion: '2025-09-30.clover',
    });
  } catch (error) {
    const failure = error as { type?: string; param?: string };
    const now = new Date();
    if (
      failure.type === 'StripeInvalidRequestError' &&
      [
        'subscription_data[billing_cycle_anchor]',
        'subscription_data.billing_cycle_anchor',
      ].includes(failure.param ?? '') &&
      reserved.createdAt &&
      nextMonthStart(reserved.createdAt) <= Math.floor(now.getTime() / 1000)
    ) {
      // Stripe does not persist idempotency results for parameter validation failures.
      const renewed = await getPool().query(
        `UPDATE billing_accounts SET checkout_created_at = $3
         WHERE account_id = $1 AND checkout_idempotency_key = $2
           AND checkout_session_id IS NULL AND checkout_created_at < $4`,
        [
          accountId,
          reserved.idempotencyKey,
          now,
          new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        ],
      );
      if (renewed.rowCount) return createCheckout(accountId, plan);
      throw new ApiError('conflict', 'Checkout changed during recovery. Please retry.');
    }
    if (isDefinitiveStripeRejection(error, reserved.created)) {
      // No session can exist, so release the reservation; otherwise it would block plan changes,
      // age into the 23-hour ambiguity error, and block account deletion. A concurrent call that
      // shares this key and did create a session re-adopts the cleared row below.
      await getPool().query(
        `UPDATE billing_accounts SET checkout_idempotency_key = NULL, checkout_created_at = NULL
          WHERE account_id = $1 AND checkout_idempotency_key = $2 AND checkout_session_id IS NULL`,
        [accountId, reserved.idempotencyKey],
      );
    }
    throw error;
  }
  const stored = await getPool().query(
    'UPDATE billing_accounts SET checkout_session_id = $2 WHERE account_id = $1 AND checkout_idempotency_key = $3',
    [accountId, session.id, reserved.idempotencyKey],
  );
  if (!stored.rowCount)
    await adoptLateSession(
      client,
      accountId,
      session,
      reserved.idempotencyKey!,
      reserved.createdAt,
    );
  if (!session.url) throw new ApiError('internal_error', 'Stripe did not return a checkout URL.');
  return { url: session.url };
}

export async function createPortal(accountId: string) {
  const client = stripe();
  const customer = await ensureUsableCustomer(accountId, client, { requireExisting: true });
  const session = await client.billingPortal.sessions.create({
    customer,
    return_url: `${billingOrigin()}/console/billing`,
  });
  return { url: session.url };
}

export async function sendBillingEmail(input: {
  idempotencyKey: string;
  to: string;
  subject: string;
  text: string;
}) {
  if (!emailConfigured()) throw new ApiError('internal_error', 'Email billing is not configured.');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': input.idempotencyKey,
    },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [input.to],
      subject: input.subject,
      text: input.text,
    }),
  });
  if (!response.ok) throw new Error(`Resend request failed with status ${response.status}.`);
}

export async function sendMeterReport(input: {
  id: string;
  customer: string;
  cents: string;
  timestamp: number;
}) {
  await sendMeterReportWithResponse(input);
}

export async function sendMeterReportWithResponse(input: {
  id: string;
  customer: string;
  cents: string;
  timestamp: number;
}): Promise<Stripe.Response<Stripe.Billing.MeterEvent>> {
  if (!configured(process.env.STRIPE_METER_EVENT_NAME))
    throw new Error('Stripe metering is not configured.');
  const client = stripe();
  return client.billing.meterEvents.create(
    {
      event_name: process.env.STRIPE_METER_EVENT_NAME!,
      payload: { value: input.cents, stripe_customer_id: input.customer },
      identifier: input.id,
      timestamp: input.timestamp,
    },
    { idempotencyKey: input.id },
  );
}

export async function findCheckoutRecoverySession(input: {
  accountId: string;
  customerId: string;
  plan: string;
  reservedAt: Date;
  idempotencyKey: string;
}) {
  const client = stripe();
  const customer = await client.customers.retrieve(input.customerId);
  if (
    customer.deleted ||
    customer.livemode !== stripeLiveMode() ||
    customer.metadata.accountId !== input.accountId
  )
    throw new ApiError('internal_error', 'The billing customer could not be verified.');

  const planPriceId =
    input.plan === 'developer'
      ? process.env.STRIPE_DEVELOPER_PRICE_ID
      : input.plan === 'team'
        ? process.env.STRIPE_TEAM_PRICE_ID
        : undefined;
  const usagePriceId = process.env.STRIPE_USAGE_PRICE_ID;
  if (!configured(planPriceId) || !configured(usagePriceId))
    throw new ApiError('internal_error', 'Stripe checkout prices are not configured.');

  const candidates: CheckoutCandidate[] = [];
  const lowerBound = Math.max(0, Math.floor(input.reservedAt.getTime() / 1000) - 60);
  const upperBound = Math.floor(input.reservedAt.getTime() / 1000) + 23 * 60 * 60;
  for await (const session of client.checkout.sessions.list({
    customer: input.customerId,
    created: { gte: lowerBound, lte: upperBound },
    limit: 100,
  })) {
    const sessionCustomer =
      typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (
      !sessionCustomer ||
      sessionCustomer !== input.customerId ||
      session.client_reference_id !== input.accountId ||
      session.mode !== 'subscription' ||
      session.livemode !== stripeLiveMode() ||
      (session.status !== 'open' && session.status !== 'complete' && session.status !== 'expired')
    )
      continue;
    const listedItems = await client.checkout.sessions.listLineItems(session.id, { limit: 100 });
    const lineItems = listedItems.data.map((item) => ({
      price: typeof item.price === 'string' ? item.price : (item.price?.id ?? ''),
      quantity: item.quantity,
    }));
    candidates.push({
      id: session.id,
      customer: sessionCustomer,
      client_reference_id: session.client_reference_id,
      mode: session.mode,
      livemode: session.livemode,
      created: session.created,
      status: session.status,
      lineItems,
      checkoutIdempotencyKey: session.metadata?.checkoutIdempotencyKey ?? null,
    });
  }

  return uniqueCheckoutSession(candidates, {
    accountId: input.accountId,
    customerId: input.customerId,
    liveMode: stripeLiveMode(),
    planPriceId: planPriceId!,
    usagePriceId: usagePriceId!,
    reservedAt: input.reservedAt,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function processStripeWebhook(rawBody: string, signature: string | null) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!configured(secret) || !signature)
    throw new ApiError('unauthorized', 'Invalid Stripe signature.');
  const client = stripe();
  let event: Stripe.Event;
  try {
    event = client.webhooks.constructEvent(rawBody, signature, secret!);
  } catch {
    throw new ApiError('unauthorized', 'Invalid Stripe signature.');
  }
  const expectedLive = stripeLiveMode();
  if (event.livemode !== expectedLive)
    throw new ApiError('unauthorized', 'Stripe mode does not match configuration.');
  const supported = new Set([
    'checkout.session.completed',
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'invoice.payment_succeeded',
    'invoice.payment_failed',
  ]);
  if (!supported.has(event.type)) return { received: true };
  const object = event.data.object as unknown as {
    id?: string;
    customer?: string | { id: string };
    subscription?: string | { id: string } | null;
    parent?: {
      type?: string;
      subscription_details?: { subscription?: string | { id: string } };
    } | null;
    client_reference_id?: string | null;
    mode?: string;
  };
  const customerId = typeof object.customer === 'string' ? object.customer : object.customer?.id;
  const subscriptionId =
    typeof object.subscription === 'string'
      ? object.subscription
      : (object.subscription?.id ??
        (object.parent?.type === 'subscription_details'
          ? typeof object.parent.subscription_details?.subscription === 'string'
            ? object.parent.subscription_details.subscription
            : object.parent.subscription_details?.subscription?.id
          : event.type.startsWith('customer.subscription.')
            ? object.id
            : undefined));
  // The Stripe account can be shared with other products; events that cannot be
  // attributed to an Agent Drive customer must still be acknowledged so Stripe does
  // not retry the delivery and disable the endpoint.
  if (!customerId || !subscriptionId) return { received: true };
  const mapped = await getPool().query(
    `SELECT ba.account_id, a.deleting_at
       FROM billing_accounts ba
       LEFT JOIN accounts a ON a.id=ba.account_id
      WHERE ba.stripe_customer_id = $1`,
    [customerId],
  );
  const accountId = mapped.rows[0]?.account_id as string | undefined;
  if (!accountId) return { received: true };
  if (
    event.type === 'checkout.session.completed' &&
    (object.mode !== 'subscription' || object.client_reference_id !== accountId)
  )
    throw new ApiError('unauthorized', 'The checkout session account or mode does not match.');
  // Stripe webhook state machine (no DB transaction held across Stripe HTTP):
  // 1. Pre-flight snapshot outside tx: fast-path already-processed duplicates, deleting accounts,
  //    or strictly older events without hitting Stripe, and capture the account's current
  //    (stripe_event_created, stripe_event_id, tier_change_revision) fence before fetching.
  // 2. External Stripe calls outside tx: validatePrices + subscriptions.retrieve + item validation.
  // 3. Fenced completion tx: lock accounts + billing_accounts, recheck duplicate, deletion,
  //    customer match, and event ordering. If another webhook (including one with the same
  //    event.created second) or tier change mutated the account while we were fetching, abort and
  //    re-fetch a fresh Stripe snapshot instead of writing a stale one.
  const MAX_WEBHOOK_RETRIES = 3;
  for (let attempt = 1; attempt <= MAX_WEBHOOK_RETRIES; attempt++) {
    const preDuplicate = await getPool().query('SELECT 1 FROM stripe_events WHERE id = $1', [
      event.id,
    ]);
    if (preDuplicate.rowCount) return { received: true };

    const preState = await getPool().query<{
      deleting_at: Date | null;
      stripe_event_created: string;
      stripe_event_id: string | null;
      tier_change_revision: string;
    }>(
      `SELECT a.deleting_at,
              ba.stripe_event_created::text AS stripe_event_created,
              ba.stripe_event_id,
              ba.tier_change_revision::text AS tier_change_revision
         FROM billing_accounts ba
         LEFT JOIN accounts a ON a.id = ba.account_id
        WHERE ba.account_id = $1`,
      [accountId],
    );
    if (
      !preState.rowCount ||
      preState.rows[0]!.deleting_at ||
      BigInt(preState.rows[0]!.stripe_event_created) > BigInt(event.created)
    ) {
      await withTransaction(async (db) => {
        const account = await db.query<{ deleting_at: Date | null }>(
          'SELECT deleting_at FROM accounts WHERE id=$1 FOR UPDATE',
          [accountId],
        );
        if (!account.rowCount || account.rows[0]!.deleting_at) {
          await db.query(
            'INSERT INTO stripe_events (id, created, type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
            [event.id, event.created, event.type],
          );
          return;
        }
        const billing = await lockBillingAccount(db, accountId);
        const duplicate = await db.query('SELECT 1 FROM stripe_events WHERE id = $1', [event.id]);
        if (duplicate.rowCount) return;
        if (BigInt(billing.stripe_event_created) > BigInt(event.created)) {
          await db.query(
            'INSERT INTO stripe_events (id, created, type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
            [event.id, event.created, event.type],
          );
        }
      });
      const recorded = await getPool().query('SELECT 1 FROM stripe_events WHERE id = $1', [
        event.id,
      ]);
      if (recorded.rowCount) return { received: true };
      continue;
    }

    const preSnapshot = preState.rows[0]!;
    await validatePrices(client);
    const subscription = await client.subscriptions.retrieve(subscriptionId);
    const subscriptionCustomer =
      typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
    if (subscriptionCustomer !== customerId)
      throw new ApiError('unauthorized', 'The Stripe subscription customer does not match.');
    if (subscription.metadata.accountId && subscription.metadata.accountId !== accountId)
      throw new ApiError('unauthorized', 'The Stripe subscription account does not match.');
    const priceIds = subscription.items.data.map((item) =>
      typeof item.price === 'string' ? item.price : item.price.id,
    );
    const developerPrice = process.env.STRIPE_DEVELOPER_PRICE_ID!;
    const teamPrice = process.env.STRIPE_TEAM_PRICE_ID!;
    const usagePrice = process.env.STRIPE_USAGE_PRICE_ID!;
    const baseItems = subscription.items.data.filter((item) => {
      const id = typeof item.price === 'string' ? item.price : item.price.id;
      return id === developerPrice || id === teamPrice;
    });
    const usageItems = subscription.items.data.filter((item) => {
      const id = typeof item.price === 'string' ? item.price : item.price.id;
      return id === usagePrice;
    });
    const hasDeveloper = priceIds.includes(developerPrice);
    const hasTeam = priceIds.includes(teamPrice);
    if (
      subscription.items.data.length !== 2 ||
      baseItems.length !== 1 ||
      usageItems.length !== 1 ||
      baseItems[0]!.quantity !== 1 ||
      hasDeveloper === hasTeam
    )
      throw new ApiError(
        'validation_error',
        'The subscription prices do not match billing configuration.',
      );
    const paidPlan = hasTeam ? 'team' : 'developer';

    const outcome = await withTransaction(async (db) => {
      const account = await db.query<{ deleting_at: Date | null }>(
        'SELECT deleting_at FROM accounts WHERE id=$1 FOR UPDATE',
        [accountId],
      );
      if (!account.rowCount || account.rows[0]!.deleting_at) {
        await db.query(
          'INSERT INTO stripe_events (id, created, type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [event.id, event.created, event.type],
        );
        return 'done' as const;
      }
      const billing = await lockBillingAccount(db, accountId);
      if (billing.stripe_customer_id !== customerId) {
        throw new ApiError('unauthorized', 'The Stripe subscription customer does not match.');
      }
      const duplicate = await db.query('SELECT 1 FROM stripe_events WHERE id = $1', [event.id]);
      if (duplicate.rowCount) return 'done' as const;
      if (BigInt(billing.stripe_event_created) > BigInt(event.created)) {
        await db.query(
          'INSERT INTO stripe_events (id, created, type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [event.id, event.created, event.type],
        );
        return 'done' as const;
      }
      // If another webhook (including same-second event.created) or tier change committed while
      // we were fetching from Stripe, our fetched subscription snapshot may be stale; re-fetch.
      if (
        billing.stripe_event_created !== preSnapshot.stripe_event_created ||
        billing.stripe_event_id !== preSnapshot.stripe_event_id ||
        billing.tier_change_revision !== preSnapshot.tier_change_revision
      ) {
        return 'retry' as const;
      }
      const otherSubscriptionIsCurrent =
        !!billing.stripe_subscription_id &&
        billing.stripe_subscription_id !== subscription.id &&
        !['canceled', 'incomplete_expired'].includes(billing.subscription_status ?? '');
      if (
        otherSubscriptionIsCurrent &&
        (BigInt(billing.stripe_event_created) > BigInt(event.created) ||
          ['canceled', 'incomplete_expired'].includes(subscription.status) ||
          !['active', 'trialing'].includes(subscription.status))
      ) {
        await db.query(
          'INSERT INTO stripe_events (id, created, type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [event.id, event.created, event.type],
        );
        return 'done' as const;
      }
      if (otherSubscriptionIsCurrent)
        throw new ApiError('conflict', 'The account already has a different active subscription.');
      await billingState(db, accountId);
      const plan =
        subscription.status === 'canceled' || subscription.status === 'incomplete_expired'
          ? 'free'
          : ['active', 'trialing'].includes(subscription.status)
            ? paidPlan
            : billing.plan;
      await db.query(
        `UPDATE billing_accounts
            SET plan = $2, subscription_status = $3, stripe_subscription_id = $4,
                stripe_event_created = $5, stripe_event_id = $6,
                checkout_idempotency_key = NULL, checkout_session_id = NULL, checkout_created_at = NULL,
                tier_change_revision = tier_change_revision + 1
          WHERE account_id = $1 AND stripe_event_created <= $5 AND tier_change_revision = $7`,
        [
          accountId,
          plan,
          subscription.status,
          subscription.id,
          event.created,
          event.id,
          preSnapshot.tier_change_revision,
        ],
      );
      await billingState(db, accountId);
      await db.query(
        'INSERT INTO stripe_events (id, created, type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [event.id, event.created, event.type],
      );
      return 'done' as const;
    });
    if (outcome === 'done') return { received: true };
  }
  throw new ApiError(
    'conflict',
    'Subscription state changed concurrently while processing webhook; retry delivery.',
  );
}
