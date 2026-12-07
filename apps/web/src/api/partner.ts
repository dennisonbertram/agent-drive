import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPool, withTransaction } from '../db/client';
import { enforcePartnerRateLimit, enforceWriteBudget, lockBillingAccount } from '../billing/ledger';
import { egressMeteringConfigured } from '../billing/providers';
import { mintClaimLink } from './claim';
import { ApiError, errorFromDatabase, responseForError } from './errors';
import { jsonBody, onlyFields, secureTransportAllowed, stringField } from './validation';

// What a partner's users get. Only partners listed here can be enabled through
// AGENT_DRIVE_PARTNERS; the env var holds the secret hashes, this holds the names.
const PROFILES: Record<string, { accountName: string; agentName: string; driveName: string }> = {
  freepi: { accountName: 'FreePi workspace', agentName: 'free-pi-cli', driveName: 'freepi' },
};
const SCOPES = ['read', 'write', 'delete', 'share'];
const MAX_ACTIVE_KEYS = 10;
const PARTNER_USER_ID = /^[A-Za-z0-9_-]{1,128}$/u;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** Parses AGENT_DRIVE_PARTNERS ("name:<sha256 hex>[,name:<hex>]"). Empty or unset means none. */
function configuredPartners() {
  const raw = process.env.AGENT_DRIVE_PARTNERS?.trim();
  if (!raw) return [];
  return raw.split(',').map((entry) => {
    const match = /^([a-z0-9_-]{1,32}):([0-9a-f]{64})$/u.exec(entry.trim());
    if (!match || !Object.hasOwn(PROFILES, match[1]!))
      throw new ApiError('internal_error', 'Partner provisioning is not configured correctly.');
    return { name: match[1]!, hash: Buffer.from(match[2]!, 'hex') };
  });
}

function authenticatePartner(request: Request, partners: ReturnType<typeof configuredPartners>) {
  const header = request.headers.get('authorization') ?? '';
  const presented = header.startsWith('Bearer ') && header.length > 7 ? header.slice(7) : null;
  if (presented === null) throw new ApiError('unauthorized', 'A partner secret is required.');
  const digest = sha256(presented);
  // Compare against every partner, without an early exit, so timing does not reveal which matched.
  let matched: string | null = null;
  for (const partner of partners) if (timingSafeEqual(digest, partner.hash)) matched = partner.name;
  if (!matched) throw new ApiError('unauthorized', 'The partner secret is invalid.');
  return matched;
}

function lockPartnerUser(client: PoolClient, partner: string, partnerUserId: string) {
  return client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `partner:${partner}:${partnerUserId}`,
  ]);
}

/**
 * Finds or creates the partner user's account, free billing row, agent and drive, exactly as
 * provisioning does, and mints no key. Takes the per-partner-user lock; call inside a transaction.
 */
async function ensurePartnerAccount(client: PoolClient, partner: string, partnerUserId: string) {
  const profile = PROFILES[partner]!;
  // Serialize calls for one partner user so concurrent first calls create one account and the
  // key cap below counts a stable set. The unique index is the backstop.
  await lockPartnerUser(client, partner, partnerUserId);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO accounts (name, external_partner, external_partner_user_id) VALUES ($1, $2, $3)
     ON CONFLICT (external_partner, external_partner_user_id) WHERE external_partner IS NOT NULL
     DO NOTHING RETURNING id`,
    [profile.accountName, partner, partnerUserId],
  );
  const created = inserted.rowCount === 1;
  const accountId =
    inserted.rows[0]?.id ??
    (
      await client.query<{ id: string }>(
        'SELECT id FROM accounts WHERE external_partner = $1 AND external_partner_user_id = $2',
        [partner, partnerUserId],
      )
    ).rows[0]!.id;
  // Creates the standard free-plan billing row and refuses an account that is being deleted.
  const billing = await lockBillingAccount(client, accountId);
  const agentId = (
    await client.query<{ id: string }>(
      `INSERT INTO agents (account_id, name) VALUES ($1, $2)
       ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [accountId, profile.agentName],
    )
  ).rows[0]!.id;
  let driveId = (
    await client.query<{ id: string }>(
      'SELECT id FROM drives WHERE account_id = $1 AND name = $2 AND deleting_at IS NULL',
      [accountId, profile.driveName],
    )
  ).rows[0]?.id;
  if (!driveId) {
    await enforceWriteBudget(client, accountId, { drives: 1n });
    driveId = (
      await client.query<{ id: string }>(
        'INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id',
        [accountId, profile.driveName],
      )
    ).rows[0]!.id;
  }
  if (created)
    await client.query(
      `INSERT INTO audit_events (account_id, agent_id, action, outcome, http_status)
       VALUES ($1, $2, 'partner.account.create', 'success', 200)`,
      [accountId, agentId],
    );
  return { accountId, agentId, driveId, created, plan: billing.plan };
}

async function provision(partner: string, partnerUserId: string, keyLabel: string) {
  const token = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  const result = await withTransaction(async (client) => {
    const { accountId, agentId, driveId, created, plan } = await ensurePartnerAccount(
      client,
      partner,
      partnerUserId,
    );
    // Keep at most MAX_ACTIVE_KEYS live keys on the partner agent: revoke all but the newest
    // MAX_ACTIVE_KEYS - 1 before adding this one. Partner keys lack manage and delegate, so every
    // key on this agent was minted here.
    const revoked = await client.query<{ id: string }>(
      `UPDATE api_keys SET revoked_at = now()
        WHERE id IN (SELECT id FROM api_keys
                      WHERE account_id = $1 AND agent_id = $2 AND revoked_at IS NULL
                      ORDER BY created_at DESC, id DESC OFFSET $3)
        RETURNING id`,
      [accountId, agentId, MAX_ACTIVE_KEYS - 1],
    );
    const keyId = (
      await client.query<{ id: string }>(
        // clock_timestamp(), not now(): taken after the advisory lock, so a key minted later always
        // sorts newer than one minted by a transaction that started earlier but locked first.
        `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, created_at)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], clock_timestamp()) RETURNING id`,
        [
          accountId,
          agentId,
          keyLabel,
          createHash('sha256').update(token).digest('hex'),
          [driveId],
          SCOPES,
        ],
      )
    ).rows[0]!.id;
    const events: [string, string][] = [
      ...revoked.rows.map((row) => [row.id, 'partner.keys.revoke'] as [string, string]),
      [keyId, 'partner.keys.create'],
    ];
    for (const [apiKeyId, action] of events) {
      await client.query(
        `INSERT INTO audit_events (api_key_id, account_id, agent_id, action, outcome, http_status)
         VALUES ($1, $2, $3, $4, 'success', 200)`,
        [apiKeyId, accountId, agentId, action],
      );
    }
    return { accountId, agentId, driveId, created, plan };
  });
  return {
    account_id: result.accountId,
    agent_id: result.agentId,
    drive_id: result.driveId,
    api_key: token,
    scopes: SCOPES,
    plan: result.plan,
    created: result.created,
  };
}

async function revokeAll(partner: string, partnerUserId: string) {
  return withTransaction(async (client) => {
    await lockPartnerUser(client, partner, partnerUserId);
    const revoked = await client.query<{ id: string; account_id: string; agent_id: string }>(
      `UPDATE api_keys k SET revoked_at = now()
         FROM accounts a
        WHERE a.id = k.account_id AND a.external_partner = $1 AND a.external_partner_user_id = $2
          AND k.revoked_at IS NULL
        RETURNING k.id, k.account_id, k.agent_id`,
      [partner, partnerUserId],
    );
    for (const row of revoked.rows) {
      await client.query(
        `INSERT INTO audit_events (api_key_id, account_id, agent_id, action, outcome, http_status)
         VALUES ($1, $2, $3, 'partner.keys.revoke', 'success', 200)`,
        [row.id, row.account_id, row.agent_id],
      );
    }
    return { revoked: revoked.rowCount ?? 0 };
  });
}

// One statement, so every figure comes from the same snapshot. Storage, files and operations use
// the billing meter's sources (versions, files, audit_events, billing_egress_events). "Active"
// means a successful drive.* request (file reads and writes, rename replays included), which
// excludes partner provisioning.
const USAGE_SQL = `
WITH p AS (
  SELECT id, external_partner_user_id, created_at FROM accounts
   WHERE external_partner = $1 AND deleting_at IS NULL
), per AS (
  SELECT p.external_partner_user_id AS partner_user_id,
    (SELECT COALESCE(sum(v.ciphertext_size), 0) FROM drives d JOIN versions v ON v.drive_id = d.id
      WHERE d.account_id = p.id) AS storage_bytes,
    (SELECT count(*) FROM drives d JOIN files f ON f.drive_id = d.id
      WHERE d.account_id = p.id AND f.deleted_at IS NULL) AS files,
    (SELECT max(e.created_at) FROM audit_events e
      WHERE e.account_id = p.id AND e.outcome = 'success' AND e.action LIKE 'drive.%') AS last_active_at
  FROM p
), bounds AS (
  SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS generated_at,
         date_trunc('day', now() AT TIME ZONE 'UTC') AS today,
         date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month_start,
         (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS month_end
), signups AS (
  SELECT date_trunc('day', p.created_at AT TIME ZONE 'UTC') AS day, count(*)::int AS n
    FROM p, bounds WHERE p.created_at >= (today - interval '29 days') AT TIME ZONE 'UTC'
   GROUP BY 1
)
SELECT
  (SELECT generated_at FROM bounds) AS generated_at,
  (SELECT count(*) FROM p)::int AS total,
  (SELECT json_agg(json_build_object('date', to_char(s.day, 'YYYY-MM-DD'), 'count', COALESCE(signups.n, 0))
            ORDER BY s.day)
     FROM bounds, generate_series(today - interval '29 days', today, interval '1 day') AS s(day)
     LEFT JOIN signups ON signups.day = s.day) AS new_by_day,
  (SELECT count(*) FROM per WHERE last_active_at >= now() - interval '168 hours')::int AS active_7d,
  (SELECT count(*) FROM per WHERE last_active_at >= now() - interval '720 hours')::int AS active_30d,
  (SELECT COALESCE(sum(storage_bytes), 0) FROM per)::text AS storage_bytes,
  (SELECT COALESCE(sum(files), 0) FROM per)::text AS files,
  (SELECT count(*) FROM bounds, p JOIN audit_events e ON e.account_id = p.id
    WHERE e.created_at >= month_start AND e.created_at < month_end AND e.outcome = 'success'
      AND e.action <> 'drive.rename.replay')::text AS operations,
  (SELECT COALESCE(sum(b.bytes_sent), 0) FROM bounds, p JOIN billing_egress_events b ON b.account_id = p.id
    WHERE b.occurred_at >= month_start AND b.occurred_at < month_end)::text AS egress_bytes,
  (SELECT json_agg(json_build_object(
            'partner_user_id', partner_user_id,
            'storage_bytes', storage_bytes::text,
            'files', files,
            'last_active_at', to_char(last_active_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
          ORDER BY storage_bytes DESC, partner_user_id)
     FROM (SELECT * FROM per ORDER BY storage_bytes DESC, partner_user_id LIMIT 20) top) AS top_accounts`;

async function partnerUsage(partner: string) {
  const row = (await getPool().query(USAGE_SQL, [partner])).rows[0];
  return {
    partner,
    generated_at: row.generated_at,
    accounts: { total: row.total, new_by_day: row.new_by_day },
    active: { accounts_7d: row.active_7d, accounts_30d: row.active_30d },
    storage: { bytes: row.storage_bytes, files: Number(row.files) },
    // Same rule as the account usage API: without egress metering the figure is unknown, not zero.
    this_month: {
      operations: row.operations,
      egress_bytes: egressMeteringConfigured() ? row.egress_bytes : null,
    },
    top_accounts: row.top_accounts ?? [],
  };
}

/** Shared partner gate: config (404), HTTPS, secret (401), rate limit (429). */
async function partnerResponse(request: Request, run: (partner: string) => Promise<unknown>) {
  try {
    const partners = configuredPartners();
    if (partners.length === 0) throw new ApiError('not_found', 'Endpoint not found.');
    if (!secureTransportAllowed(new URL(request.url).protocol, process.env.NODE_ENV))
      throw new ApiError('permission_denied', 'HTTPS is required for API requests.');
    const partner = authenticatePartner(request, partners);
    await enforcePartnerRateLimit(partner);
    return Response.json(await run(partner), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return responseForError(error instanceof ApiError ? error : errorFromDatabase(error));
  }
}

/** The partner gate plus a JSON body with a valid partner_user_id (400). */
function partnerRequest(
  request: Request,
  fields: string[],
  run: (partner: string, partnerUserId: string, body: Record<string, unknown>) => Promise<unknown>,
) {
  return partnerResponse(request, async (partner) => {
    const body = await jsonBody(request);
    onlyFields(body, fields);
    const partnerUserId = body.partner_user_id;
    if (typeof partnerUserId !== 'string' || !PARTNER_USER_ID.test(partnerUserId))
      throw new ApiError(
        'validation_error',
        'partner_user_id must be 1-128 characters of letters, digits, "_" or "-".',
      );
    return run(partner, partnerUserId, body);
  });
}

export function handlePartnerAccountsRequest(request: Request) {
  return partnerRequest(request, ['partner_user_id', 'key_label'], (partner, userId, body) =>
    provision(
      partner,
      userId,
      stringField(body, 'key_label', { max: 64 }) ?? `${PROFILES[partner]!.agentName} (partner)`,
    ),
  );
}

export function handlePartnerRevokeRequest(request: Request) {
  return partnerRequest(request, ['partner_user_id'], revokeAll);
}

export function handlePartnerUsageRequest(request: Request) {
  return partnerResponse(request, partnerUsage);
}

/** Mints a /claim link for the partner user, creating their account first if needed (no API key). */
export function handlePartnerClaimLinkRequest(request: Request) {
  return partnerRequest(request, ['partner_user_id'], (partner, partnerUserId) =>
    withTransaction(async (client) =>
      mintClaimLink(client, (await ensurePartnerAccount(client, partner, partnerUserId)).accountId),
    ),
  );
}
