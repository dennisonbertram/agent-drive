import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTransaction } from '../db/client';
import { enforcePartnerRateLimit, enforceWriteBudget, lockBillingAccount } from '../billing/ledger';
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

/** Shared partner gate: config (404), HTTPS, secret (401), rate limit (429), body (400). */
async function partnerRequest(
  request: Request,
  fields: string[],
  run: (partner: string, partnerUserId: string, body: Record<string, unknown>) => Promise<unknown>,
) {
  try {
    const partners = configuredPartners();
    if (partners.length === 0) throw new ApiError('not_found', 'Endpoint not found.');
    if (!secureTransportAllowed(new URL(request.url).protocol, process.env.NODE_ENV))
      throw new ApiError('permission_denied', 'HTTPS is required for API requests.');
    const partner = authenticatePartner(request, partners);
    await enforcePartnerRateLimit(partner);
    const body = await jsonBody(request);
    onlyFields(body, fields);
    const partnerUserId = body.partner_user_id;
    if (typeof partnerUserId !== 'string' || !PARTNER_USER_ID.test(partnerUserId))
      throw new ApiError(
        'validation_error',
        'partner_user_id must be 1-128 characters of letters, digits, "_" or "-".',
      );
    const output = await run(partner, partnerUserId, body);
    return Response.json(output, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return responseForError(error instanceof ApiError ? error : errorFromDatabase(error));
  }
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

/** Mints a /claim link for the partner user, creating their account first if needed (no API key). */
export function handlePartnerClaimLinkRequest(request: Request) {
  return partnerRequest(request, ['partner_user_id'], (partner, partnerUserId) =>
    withTransaction(async (client) =>
      mintClaimLink(client, (await ensurePartnerAccount(client, partner, partnerUserId)).accountId),
    ),
  );
}
