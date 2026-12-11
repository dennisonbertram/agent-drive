import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPool, withTransaction } from '../db/client';
import { enforcePartnerRateLimit, enforceWriteBudget, lockBillingAccount } from '../billing/ledger';
import { egressMeteringConfigured } from '../billing/providers';
import { lockPartnerUser, mintClaimLink } from './claim';
import { ApiError, errorFromDatabase, responseForError } from './errors';
import { jsonBody, onlyFields, secureTransportAllowed, stringField, uuid } from './validation';

// What a partner's users get. Only partners listed here can be enabled through
// AGENT_DRIVE_PARTNERS; the env var holds the secret hashes, this holds the names.
const PROFILES: Record<string, { accountName: string; agentName: string; driveName: string }> = {
  freepi: { accountName: 'FreePi workspace', agentName: 'free-pi-cli', driveName: 'freepi' },
};
const SCOPES = ['read', 'write', 'delete', 'share'];
const MAX_ACTIVE_KEYS = 10;
const DEFAULT_PARTNER_USAGE_LIMIT = 500;
const MAX_PARTNER_USAGE_LIMIT = 1000;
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

const gone = () =>
  new ApiError(
    'gone',
    "This partner user's account or drive was deleted. No account or key was created.",
  );

/**
 * Finds or creates the partner user's account, free billing row and agent. A new account also gets
 * its partner drive, recorded in accounts.partner_drive_id; an existing account never gets a new
 * one. With create false a missing account is 410 gone instead. Returns driveId null when the
 * recorded drive is gone or being deleted. Mints no key. Takes the per-partner-user lock, then the
 * account row lock; call inside a transaction.
 */
async function ensurePartnerAccount(
  client: PoolClient,
  partner: string,
  partnerUserId: string,
  create = true,
) {
  const profile = PROFILES[partner]!;
  // Serialize calls for one partner user so concurrent first calls create one account and the
  // key cap below counts a stable set. The unique index is the backstop.
  await lockPartnerUser(client, partner, partnerUserId);
  const inserted = create
    ? await client.query<{ id: string }>(
        `INSERT INTO accounts (name, external_partner, external_partner_user_id) VALUES ($1, $2, $3)
         ON CONFLICT (external_partner, external_partner_user_id) WHERE external_partner IS NOT NULL
         DO NOTHING RETURNING id`,
        [profile.accountName, partner, partnerUserId],
      )
    : null;
  const created = inserted?.rowCount === 1;
  const existing = created
    ? undefined
    : (
        await client.query<{ id: string; deleting_at: Date | null }>(
          `SELECT id, deleting_at FROM accounts
            WHERE external_partner = $1 AND external_partner_user_id = $2 FOR UPDATE`,
          [partner, partnerUserId],
        )
      ).rows[0];
  if (!created && !existing) throw gone();
  if (existing?.deleting_at)
    throw new ApiError('account_deleting', 'The account is being deleted. No key was issued.');
  const accountId = created ? inserted!.rows[0]!.id : existing!.id;
  // Creates the standard free-plan billing row.
  const billing = await lockBillingAccount(client, accountId);
  // The agent this partner's keys already use. After a claim merge into an account that had its own
  // agent with the profile's name, the moved agent was renamed, so the name alone would pick the
  // owner's agent instead.
  const keyAgentId = created
    ? undefined
    : (
        await client.query<{ agent_id: string }>(
          `SELECT agent_id FROM api_keys WHERE account_id = $1 AND partner = $2
            ORDER BY created_at DESC, id DESC LIMIT 1`,
          [accountId, partner],
        )
      ).rows[0]?.agent_id;
  const agentId =
    keyAgentId ??
    (
      await client.query<{ id: string }>(
        `INSERT INTO agents (account_id, name) VALUES ($1, $2)
         ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [accountId, profile.agentName],
      )
    ).rows[0]!.id;
  let driveId: string | null = null;
  if (created) {
    await enforceWriteBudget(client, accountId, { drives: 1n });
    driveId = (
      await client.query<{ id: string }>(
        'INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id',
        [accountId, profile.driveName],
      )
    ).rows[0]!.id;
    await client.query('UPDATE accounts SET partner_drive_id = $2 WHERE id = $1', [
      accountId,
      driveId,
    ]);
    await client.query(
      `INSERT INTO audit_events (account_id, agent_id, action, outcome, http_status)
       VALUES ($1, $2, 'partner.account.create', 'success', 200)`,
      [accountId, agentId],
    );
  } else {
    driveId =
      (
        await client.query<{ id: string }>(
          `SELECT d.id FROM accounts a
             JOIN drives d ON d.id = a.partner_drive_id AND d.account_id = a.id
            WHERE a.id = $1 AND d.deleting_at IS NULL`,
          [accountId],
        )
      ).rows[0]?.id ?? null;
  }
  return { accountId, agentId, driveId, created, plan: billing.plan };
}

/**
 * Mints a partner key. With refreshDriveId (a key refresh for a drive the partner already has) it
 * never creates an account, and answers 410 gone unless that drive is still the account's live
 * partner drive.
 */
async function provision(
  partner: string,
  partnerUserId: string,
  keyLabel: string,
  refreshDriveId?: string,
) {
  const token = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  const result = await withTransaction(async (client) => {
    const { accountId, agentId, driveId, created, plan } = await ensurePartnerAccount(
      client,
      partner,
      partnerUserId,
      !refreshDriveId,
    );
    // The account owner deleted the drive (possible once the account is claimed). Granting a new
    // drive would silently fork the user's files, so the partner has to handle this case.
    if (!driveId || (refreshDriveId && driveId !== refreshDriveId))
      throw new ApiError('gone', "This account's partner drive was deleted. No key was issued.");
    // Keep at most MAX_ACTIVE_KEYS live partner keys: revoke all but the newest
    // MAX_ACTIVE_KEYS - 1 before adding this one. Keys the owner made in the console are not
    // partner keys and are never touched.
    const revoked = await client.query<{ id: string }>(
      `UPDATE api_keys SET revoked_at = now()
        WHERE id IN (SELECT id FROM api_keys
                      WHERE account_id = $1 AND partner = $2 AND revoked_at IS NULL
                      ORDER BY created_at DESC, id DESC OFFSET $3)
        RETURNING id`,
      [accountId, partner, MAX_ACTIVE_KEYS - 1],
    );
    const keyId = (
      await client.query<{ id: string }>(
        // clock_timestamp(), not now(): taken after the advisory lock, so a key minted later always
        // sorts newer than one minted by a transaction that started earlier but locked first.
        `INSERT INTO api_keys
           (account_id, agent_id, label, token_hash, drive_ids, scopes, partner, created_at)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7, clock_timestamp()) RETURNING id`,
        [
          accountId,
          agentId,
          keyLabel,
          createHash('sha256').update(token).digest('hex'),
          [driveId],
          SCOPES,
          partner,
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
    // Lock the account row before the key rows, the same order as deletion and console requests.
    const account = (
      await client.query<{ id: string }>(
        `SELECT id FROM accounts WHERE external_partner = $1 AND external_partner_user_id = $2
         FOR UPDATE`,
        [partner, partnerUserId],
      )
    ).rows[0];
    if (!account) return { revoked: 0 };
    // Only keys this partner minted; keys the owner made in the console stay.
    const revoked = await client.query<{ id: string; agent_id: string }>(
      `UPDATE api_keys SET revoked_at = now()
        WHERE account_id = $1 AND partner = $2 AND revoked_at IS NULL
        RETURNING id, agent_id`,
      [account.id, partner],
    );
    for (const row of revoked.rows) {
      await client.query(
        `INSERT INTO audit_events (api_key_id, account_id, agent_id, action, outcome, http_status)
         VALUES ($1, $2, $3, 'partner.keys.revoke', 'success', 200)`,
        [row.id, account.id, row.agent_id],
      );
    }
    return { revoked: revoked.rowCount ?? 0 };
  });
}

// One statement, so every figure comes from the same snapshot. The candidate account set `p` is
// strictly bounded by $3 (LIMIT) and optional keyset cursor ($2) over the
// (external_partner, external_partner_user_id) index. Partner-owned drives (`pd`) and
// partner-issued keys (`pk`) are restricted BEFORE joining versions, files, audit_events, or
// billing_egress_events. Once a user claims the account, their own drives and console activity
// stay private. "Active" means a successful drive.* request (rename replays included).
export const PARTNER_USAGE_SQL = `
WITH bounds AS (
  SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS generated_at,
         date_trunc('day', now() AT TIME ZONE 'UTC') AS today,
         date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month_start,
         (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS month_end
), p_window AS MATERIALIZED (
  SELECT id, external_partner_user_id, partner_drive_id, created_at
    FROM accounts
   WHERE external_partner = $1
     AND deleting_at IS NULL
     AND ($2::text IS NULL OR external_partner_user_id > $2::text)
   ORDER BY external_partner_user_id ASC
   LIMIT CASE WHEN $3::int IS NULL THEN NULL ELSE $3::int + 1 END
), p AS MATERIALIZED (
  SELECT id, external_partner_user_id, partner_drive_id, created_at
    FROM p_window
   ORDER BY external_partner_user_id ASC
   LIMIT $3::int
), pd AS MATERIALIZED (
  SELECT p.id AS account_id, p.external_partner_user_id AS partner_user_id, d.id AS drive_id
    FROM p
    JOIN drives d ON d.id = p.partner_drive_id AND d.account_id = p.id
), pk AS MATERIALIZED (
  SELECT k.id AS key_id, k.account_id
    FROM p
    JOIN api_keys k ON k.account_id = p.id AND k.partner = $1
), version_agg AS (
  SELECT pd.account_id, COALESCE(sum(v.ciphertext_size), 0)::bigint AS storage_bytes
    FROM pd
    JOIN versions v ON v.drive_id = pd.drive_id
   GROUP BY pd.account_id
), file_agg AS (
  SELECT pd.account_id, count(*)::bigint AS files
    FROM pd
    JOIN files f ON f.drive_id = pd.drive_id AND f.deleted_at IS NULL
   GROUP BY pd.account_id
), recent_activity AS MATERIALIZED (
  SELECT pk.account_id, max(e.created_at) AS last_active_at
    FROM pk
    JOIN audit_events e ON e.api_key_id = pk.key_id
   WHERE e.account_id = pk.account_id
     AND e.created_at >= now() - interval '720 hours'
     AND e.outcome = 'success'
     AND e.action LIKE 'drive.%'
   GROUP BY pk.account_id
), per AS (
  SELECT p.id AS account_id,
         p.external_partner_user_id AS partner_user_id,
         COALESCE(va.storage_bytes, 0)::bigint AS storage_bytes,
         COALESCE(fa.files, 0)::bigint AS files,
         ra.last_active_at AS recent_last_active_at
    FROM p
    LEFT JOIN version_agg va ON va.account_id = p.id
    LEFT JOIN file_agg fa ON fa.account_id = p.id
    LEFT JOIN recent_activity ra ON ra.account_id = p.id
), top_base AS (
  SELECT account_id, partner_user_id, storage_bytes, files, recent_last_active_at
    FROM per
   ORDER BY storage_bytes DESC, partner_user_id ASC
   LIMIT 20
), top_enriched AS (
  SELECT t.partner_user_id,
         t.storage_bytes,
         t.files,
         COALESCE(
           t.recent_last_active_at,
           (SELECT max(e.created_at)
              FROM pk
              JOIN audit_events e ON e.api_key_id = pk.key_id
             WHERE pk.account_id = t.account_id
               AND e.account_id = t.account_id
               AND e.outcome = 'success'
               AND e.action LIKE 'drive.%')
         ) AS last_active_at
    FROM top_base t
), signups AS (
  SELECT date_trunc('day', p.created_at AT TIME ZONE 'UTC') AS day, count(*)::int AS n
    FROM p, bounds WHERE p.created_at >= (today - interval '29 days') AT TIME ZONE 'UTC'
   GROUP BY 1
)
SELECT
  (SELECT generated_at FROM bounds) AS generated_at,
  (SELECT count(*) FROM p)::int AS total,
  (SELECT CASE WHEN $3::int IS NOT NULL AND (SELECT count(*) FROM p_window) > $3::int
               THEN (SELECT max(external_partner_user_id) FROM p)
               ELSE NULL END) AS next_cursor,
  (SELECT json_agg(json_build_object('date', to_char(s.day, 'YYYY-MM-DD'), 'count', COALESCE(signups.n, 0))
            ORDER BY s.day)
     FROM bounds, generate_series(today - interval '29 days', today, interval '1 day') AS s(day)
     LEFT JOIN signups ON signups.day = s.day) AS new_by_day,
  (SELECT count(*) FROM recent_activity WHERE last_active_at >= now() - interval '168 hours')::int AS active_7d,
  (SELECT count(*) FROM recent_activity WHERE last_active_at >= now() - interval '720 hours')::int AS active_30d,
  (SELECT COALESCE(sum(storage_bytes), 0) FROM per)::text AS storage_bytes,
  (SELECT COALESCE(sum(files), 0) FROM per)::text AS files,
  (SELECT count(*) FROM bounds, pk JOIN audit_events e ON e.api_key_id = pk.key_id
    WHERE e.account_id = pk.account_id AND e.created_at >= month_start AND e.created_at < month_end AND e.outcome = 'success'
      AND e.action <> 'drive.rename.replay')::text AS operations,
  (SELECT COALESCE(sum(b.bytes_sent), 0) FROM bounds, pd JOIN billing_egress_events b
      ON b.account_id = pd.account_id AND b.drive_id = pd.drive_id
    WHERE b.occurred_at >= month_start AND b.occurred_at < month_end)::text AS egress_bytes,
  (SELECT json_agg(json_build_object(
            'partner_user_id', partner_user_id,
            'storage_bytes', storage_bytes::text,
            'files', files,
            'last_active_at', to_char(last_active_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
          ORDER BY storage_bytes DESC, partner_user_id)
     FROM top_enriched) AS top_accounts`;

function parsePartnerUsagePage(url: URL) {
  const rawLimit = url.searchParams.get('limit');
  const rawCursor = url.searchParams.get('cursor');
  let cursor: string | null = null;
  if (rawCursor !== null) {
    if (!PARTNER_USER_ID.test(rawCursor)) {
      throw new ApiError('validation_error', 'cursor is invalid.');
    }
    cursor = rawCursor;
  }
  let limit: number | null = cursor !== null ? DEFAULT_PARTNER_USAGE_LIMIT : null;
  if (rawLimit !== null) {
    if (!/^\d+$/u.test(rawLimit)) {
      throw new ApiError(
        'validation_error',
        `limit must be an integer between 1 and ${MAX_PARTNER_USAGE_LIMIT}.`,
      );
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PARTNER_USAGE_LIMIT) {
      throw new ApiError(
        'validation_error',
        `limit must be an integer between 1 and ${MAX_PARTNER_USAGE_LIMIT}.`,
      );
    }
  }
  return { limit, cursor };
}

async function partnerUsage(partner: string, request: Request) {
  const { limit, cursor } = parsePartnerUsagePage(new URL(request.url));
  const row = (await getPool().query(PARTNER_USAGE_SQL, [partner, cursor, limit])).rows[0];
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
    pagination: {
      limit,
      next_cursor: (row.next_cursor as string | null) ?? null,
    },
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
  return partnerRequest(
    request,
    ['partner_user_id', 'key_label', 'drive_id'],
    (partner, userId, body) =>
      provision(
        partner,
        userId,
        stringField(body, 'key_label', { max: 64 }) ?? `${PROFILES[partner]!.agentName} (partner)`,
        body.drive_id === undefined
          ? undefined
          : uuid(
              typeof body.drive_id === 'string' ? body.drive_id : undefined,
              'drive_id',
            ).toLowerCase(),
      ),
  );
}

export function handlePartnerRevokeRequest(request: Request) {
  return partnerRequest(request, ['partner_user_id'], revokeAll);
}

export function handlePartnerUsageRequest(request: Request) {
  return partnerResponse(request, (partner) => partnerUsage(partner, request));
}

/**
 * Mints a /claim link for the partner user, creating their account first if needed (no API key and,
 * for an existing account, no new drive). display_name (optional) is shown on the confirm screen.
 */
export function handlePartnerClaimLinkRequest(request: Request) {
  return partnerRequest(
    request,
    ['partner_user_id', 'display_name'],
    (partner, partnerUserId, body) => {
      const displayName = stringField(body, 'display_name', { max: 64 })?.trim() || null;
      return withTransaction(async (client) => {
        const { accountId } = await ensurePartnerAccount(client, partner, partnerUserId);
        return mintClaimLink(client, accountId, displayName);
      });
    },
  );
}
