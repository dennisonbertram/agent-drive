import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { billingState, enforceClaimRateLimit } from '../billing/ledger';
import { billingOrigin } from '../billing/policy';
import { getPool, withTransaction } from '../db/client';
import { ApiError, errorFromDatabase, responseForError } from './errors';
import { jsonBody, onlyFields, secureTransportAllowed } from './validation';

// Claim links let a partner's user attach the partner-created account (no Clerk user) to their
// own Agent Drive login. Contract: docs/deployment.md, "Partner claim links".

/** 32 random bytes, base64url without padding. */
const CLAIM_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * Mints a claim link for the account. A new link replaces every unused one, so only the newest
 * works. The token is in the URL fragment, which browsers never send to a server, so it stays out
 * of request logs and Referer headers. Call inside the transaction that holds the account row lock.
 */
export async function mintClaimLink(
  client: PoolClient,
  accountId: string,
  displayName: string | null,
) {
  const token = randomBytes(32).toString('base64url');
  await client.query('DELETE FROM partner_claim_links WHERE account_id = $1 AND used_at IS NULL', [
    accountId,
  ]);
  const { rows } = await client.query<{ expires_at: Date }>(
    `INSERT INTO partner_claim_links (account_id, token_hash, display_name, expires_at)
     VALUES ($1, $2, $3, clock_timestamp() + interval '15 minutes') RETURNING expires_at`,
    [accountId, sha256(token), displayName],
  );
  await client.query(
    `INSERT INTO audit_events (account_id, action, outcome, http_status)
     VALUES ($1, 'partner.claim_link.create', 'success', 200)`,
    [accountId],
  );
  return {
    url: `${billingOrigin()}/claim#t=${token}`,
    expires_at: rows[0]!.expires_at.toISOString(),
  };
}

/**
 * Serializes work on one partner user: provisioning, claim-link minting and a claim that merges
 * the partner account into another. Take it before any account row lock.
 */
export function lockPartnerUser(client: Queryable, partner: string, partnerUserId: string) {
  return client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `partner:${partner}:${partnerUserId}`,
  ]);
}

/**
 * What a claim link does for this signed-in user:
 * - expired: unknown, used, expired or replaced, or the account is being deleted.
 * - yours: the account already belongs to this login; just open the console.
 * - other_login: the account belongs to a different login.
 * - has_own: this login already has an account with something in it that cannot take the partner
 *   drive (reason): it already has a partner drive, it is being deleted, it has a paid plan or
 *   Stripe billing, an upload into the partner drive is in progress (busy, retry later), or the
 *   partner account holds something a merge does not move. Nothing changes.
 * - ready: confirming attaches the account to this login. replaces_empty: the login's current
 *   account is empty, and confirming detaches the login from it (nothing is deleted). merges: the
 *   login's account has files; confirming moves the partner drive into it as a separate drive.
 */
export type ClaimState = 'expired' | 'yours' | 'other_login' | 'has_own' | 'ready';
export type MergeRefusal = 'partner' | 'deleting' | 'paid' | 'busy' | 'unsupported';
/** What confirming does: the preview returns it and confirm must repeat it (with the target). */
export type ClaimOperation = 'attach' | 'replace' | 'merge';

type LinkRow = {
  id: string;
  account_id: string;
  display_name: string | null;
  used_at: Date | null;
  expired: boolean;
};
type AccountRow = {
  external_clerk_user_id: string | null;
  external_partner: string | null;
  external_partner_user_id: string | null;
  deleting_at: Date | null;
};
type Queryable = Pick<PoolClient, 'query'>;
type Own = { id: string; empty: boolean; refusal: MergeRefusal | null };

const LINK_SQL = `SELECT id, account_id, display_name, used_at,
                         expires_at <= clock_timestamp() AS expired
                    FROM partner_claim_links WHERE token_hash = $1`;
const ACCOUNT_SQL = `SELECT external_clerk_user_id, external_partner, external_partner_user_id,
                            deleting_at FROM accounts WHERE id = $1`;
const OWN_SQL = 'SELECT id FROM accounts WHERE external_clerk_user_id = $1 AND id <> $2';
// Empty (owner decision): no drives (even empty or trash-only), no enrolled account keys, no agent
// other than the console's, no active key, Free plan with no Stripe customer/subscription/checkout,
// and no historical non-free billing periods. Never a partner account or one being deleted.
const EMPTY_SQL = `
SELECT a.deleting_at IS NULL AND a.external_partner IS NULL
   AND NOT EXISTS (SELECT 1 FROM drives d WHERE d.account_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM account_keys ak WHERE ak.account_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM agents g WHERE g.account_id = a.id AND g.name <> '__console__')
   AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.account_id = a.id AND k.revoked_at IS NULL)
   AND NOT EXISTS (SELECT 1 FROM billing_accounts b WHERE b.account_id = a.id
                    AND (b.plan <> 'free' OR b.stripe_customer_id IS NOT NULL
                         OR b.stripe_subscription_id IS NOT NULL
                         OR b.checkout_session_id IS NOT NULL
                         OR b.checkout_idempotency_key IS NOT NULL))
   AND NOT EXISTS (SELECT 1 FROM billing_periods p WHERE p.account_id = a.id AND p.plan <> 'free') AS empty
  FROM accounts a WHERE a.id = $1`;
// Whether a non-empty login account ($1) can take the partner account's ($2) drive. The target must
// have no partner drive of its own, not be deleting, and be on the plain Free plan with no Stripe
// billing: billing then cannot charge it for the partner drive's earlier use, in this month or
// recomputed past ones, and there is no spend cap to bypass. The partner account must have no
// upload in progress (its staging objects sit under its own id). The partner account must hold only what
// the merge moves: its one live partner drive, drive-scoped partner keys, agents and machines, on
// the plain Free plan, with no account key, key slots, trace inbox or webhook tokens (all
// console-only; their composite foreign keys would also pin the drive to the old account).
const MERGE_SQL = `
SELECT CASE
  WHEN t.external_partner IS NOT NULL THEN 'partner'
  WHEN t.deleting_at IS NOT NULL THEN 'deleting'
  WHEN EXISTS (SELECT 1 FROM billing_accounts b WHERE b.account_id = t.id
                AND (b.plan <> 'free' OR b.stripe_customer_id IS NOT NULL
                     OR b.stripe_subscription_id IS NOT NULL OR b.checkout_session_id IS NOT NULL
                     OR b.checkout_idempotency_key IS NOT NULL))
    -- A sandbox reset can return an account to Free while it keeps paid periods.
    OR EXISTS (SELECT 1 FROM billing_periods p WHERE p.account_id = t.id AND p.plan <> 'free')
    THEN 'paid'
  WHEN EXISTS (SELECT 1 FROM upload_intents u WHERE u.account_id = s.id
                AND u.committed_version_id IS NULL AND u.expires_at > now()) THEN 'busy'
  WHEN s.external_partner IS NULL OR s.external_clerk_user_id IS NOT NULL
    OR s.deleting_at IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM drives d WHERE d.id = s.partner_drive_id AND d.account_id = s.id
                    AND d.deleting_at IS NULL)
    OR EXISTS (SELECT 1 FROM drives d WHERE d.account_id = s.id AND d.id <> s.partner_drive_id)
    OR EXISTS (SELECT 1 FROM account_keys WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM account_key_slots WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM drive_trace_inboxes WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM drive_webhook_tokens WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM oauth_codes WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM mcp_drive_keys WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM mcp_recovery_keys WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM device_offers WHERE account_id = s.id)
    OR EXISTS (SELECT 1 FROM api_keys k WHERE k.account_id = s.id AND k.revoked_at IS NULL
                AND (k.partner IS DISTINCT FROM s.external_partner
                     OR NOT k.drive_ids <@ ARRAY[s.partner_drive_id]
                     OR k.scopes && ARRAY['manage', 'delegate']::text[]))
    OR EXISTS (SELECT 1 FROM billing_accounts b WHERE b.account_id = s.id
                AND (b.plan <> 'free' OR b.stripe_customer_id IS NOT NULL
                     OR b.stripe_subscription_id IS NOT NULL OR b.checkout_session_id IS NOT NULL
                     OR b.checkout_idempotency_key IS NOT NULL))
    OR EXISTS (SELECT 1 FROM billing_periods p WHERE p.account_id = s.id AND p.plan <> 'free')
    THEN 'unsupported'
  END AS refusal
  FROM accounts t, accounts s WHERE t.id = $1 AND s.id = $2`;

type Decision = { state: ClaimState; reason?: MergeRefusal };

function operationOf(own: Own | null): { operation: ClaimOperation; target: string | null } {
  if (!own) return { operation: 'attach', target: null };
  return { operation: own.empty ? 'replace' : 'merge', target: own.id };
}

function decide(
  link: LinkRow | undefined,
  account: AccountRow | undefined,
  userId: string,
  own: Own | null,
): Decision {
  if (!link || !account || account.deleting_at) return { state: 'expired' };
  if (account.external_clerk_user_id === userId) return { state: 'yours' };
  if (link.used_at || link.expired) return { state: 'expired' };
  if (account.external_clerk_user_id) return { state: 'other_login' };
  if (own && !own.empty && own.refusal) return { state: 'has_own', reason: own.refusal };
  return { state: 'ready' };
}

async function ownAccount(
  client: Queryable,
  userId: string,
  partnerAccountId: string,
  ownId?: string,
): Promise<Own | null> {
  const id =
    ownId ?? (await client.query<{ id: string }>(OWN_SQL, [userId, partnerAccountId])).rows[0]?.id;
  if (!id) return null;
  const empty = !!(await client.query<{ empty: boolean }>(EMPTY_SQL, [id])).rows[0]?.empty;
  // No row means the partner account is gone; decide() then answers expired.
  const refusal = empty
    ? null
    : ((await client.query<{ refusal: MergeRefusal | null }>(MERGE_SQL, [id, partnerAccountId]))
        .rows[0]?.refusal ?? null);
  return { id, empty, refusal };
}

export type ClaimPreview = {
  state: ClaimState;
  user_id: string;
  reason?: MergeRefusal;
  display_name?: string | null;
  drives?: string[];
  storage_bytes?: string;
  replaces_empty?: boolean;
  merges?: boolean;
  operation?: ClaimOperation;
  target_account_id?: string | null;
};

/** Read-only view for the /claim page. Confirm re-checks everything under locks. */
export async function claimPreview(token: string, userId: string): Promise<ClaimPreview> {
  const pool = getPool();
  const link = CLAIM_TOKEN.test(token)
    ? (await pool.query<LinkRow>(LINK_SQL, [sha256(token)])).rows[0]
    : undefined;
  if (!link) return { state: 'expired', user_id: userId };
  const account = (await pool.query<AccountRow>(ACCOUNT_SQL, [link.account_id])).rows[0];
  const own = await ownAccount(pool, userId, link.account_id);
  const { state, reason } = decide(link, account, userId, own);
  if (state !== 'ready') return { state, user_id: userId, ...(reason ? { reason } : {}) };
  const { rows } = await pool.query<{ drives: string[] | null; storage_bytes: string }>(
    `SELECT (SELECT array_agg(name ORDER BY created_at, name) FROM drives
              WHERE account_id = $1 AND deleting_at IS NULL) AS drives,
            (SELECT COALESCE(sum(v.ciphertext_size), 0) FROM drives d
               JOIN versions v ON v.drive_id = d.id
              WHERE d.account_id = $1 AND d.deleting_at IS NULL)::text AS storage_bytes`,
    [link.account_id],
  );
  return {
    state,
    user_id: userId,
    display_name: link.display_name,
    drives: rows[0]?.drives ?? [],
    storage_bytes: rows[0]?.storage_bytes ?? '0',
    replaces_empty: !!own?.empty,
    merges: !!own && !own.empty,
    operation: operationOf(own).operation,
    target_account_id: operationOf(own).target,
  };
}

async function auditClaim(
  client: PoolClient,
  accountId: string,
  userId: string | null,
  status: number,
  action = 'partner.account.claim',
) {
  await client.query(
    `INSERT INTO audit_events (account_id, user_id, action, outcome, error_code, http_status)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      accountId,
      userId,
      action,
      status < 400 ? 'success' : 'failure',
      status < 400 ? null : 'conflict',
      status,
    ],
  );
}

/** The first of name, name-2, name-3, ... not used by another row of this account. */
async function freeName(
  client: PoolClient,
  table: 'agents' | 'drives',
  accountId: string,
  name: string,
) {
  const { rows } = await client.query<{ name: string }>(
    `SELECT c.name FROM generate_series(1, 100) n,
            LATERAL (SELECT CASE WHEN n = 1 THEN $2 ELSE $2 || '-' || n END AS name) c
      WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.account_id = $1 AND t.name = c.name)
      ORDER BY n LIMIT 1`,
    [accountId, name],
  );
  if (!rows[0]) throw new ApiError('conflict', `No free ${table.slice(0, -1)} name is left.`);
  return rows[0].name;
}

/**
 * Moves the partner account's drive, with its agents, machines, partner keys, shares and uploads,
 * into the login's account, gives that account the partner mapping, and removes the emptied
 * partner account row, after moving its activity log and egress records. Its remaining rows
 * (billing account and periods, rate limits, older links) are only the shell's and go with it. Storage objects stay under objects/<source id>/<drive id>/: versions keep
 * their object keys, and deletion purges those prefixes too (deletion.ts, foreignPrefixes).
 * Not the deletion path: an account purge removes objects/<source id>/, which now holds the
 * moved drive's files. Call under the login, partner-user and both account row locks.
 */
async function mergeInto(
  client: PoolClient,
  sourceId: string,
  targetId: string,
  userId: string,
  linkId: string,
) {
  const source = (
    await client.query<{
      external_partner: string;
      external_partner_user_id: string;
      partner_drive_id: string;
    }>(
      'SELECT external_partner, external_partner_user_id, partner_drive_id FROM accounts WHERE id = $1',
      [sourceId],
    )
  ).rows[0]!;
  const drive = (
    await client.query<{ name: string }>('SELECT name FROM drives WHERE id = $1 FOR UPDATE', [
      source.partner_drive_id,
    ])
  ).rows[0]!;
  const agents = await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM agents WHERE account_id = $1 ORDER BY created_at, id',
    [sourceId],
  );
  for (const agent of agents.rows)
    await client.query('UPDATE agents SET account_id = $2, name = $3 WHERE id = $1', [
      agent.id,
      targetId,
      await freeName(client, 'agents', targetId, agent.name),
    ]);
  await client.query('UPDATE drives SET account_id = $2, name = $3 WHERE id = $1', [
    source.partner_drive_id,
    targetId,
    await freeName(client, 'drives', targetId, drive.name),
  ]);
  for (const table of ['machines', 'api_keys', 'shares', 'upload_intents'])
    await client.query(`UPDATE ${table} SET account_id = $2 WHERE account_id = $1`, [
      sourceId,
      targetId,
    ]);
  // Kept (on the target, spent) so a replayed confirm reads back as "yours".
  await client.query(
    'UPDATE partner_claim_links SET account_id = $2, used_at = now() WHERE id = $1',
    [linkId, targetId],
  );
  // History moves with the drive: the activity log and the drive's egress records. Both count
  // toward the target's usage this month, as real use of a drive it now holds.
  await client.query('UPDATE audit_events SET account_id = $2 WHERE account_id = $1', [
    sourceId,
    targetId,
  ]);
  await client.query('UPDATE billing_egress_events SET account_id = $2 WHERE account_id = $1', [
    sourceId,
    targetId,
  ]);
  // Downloads already authorized this month stay counted against the allowance they now share.
  // billingState creates the target's current period row if needed.
  const { start } = await billingState(client, targetId);
  await client.query(
    `UPDATE billing_periods t SET authorized_egress_bytes = t.authorized_egress_bytes + s.authorized_egress_bytes
       FROM billing_periods s
      WHERE t.account_id = $1 AND t.period_start = $3 AND s.account_id = $2 AND s.period_start = $3`,
    [targetId, sourceId, start],
  );
  await client.query('DELETE FROM accounts WHERE id = $1', [sourceId]);
  await client.query(
    `UPDATE accounts SET external_partner = $2, external_partner_user_id = $3, partner_drive_id = $4
      WHERE id = $1`,
    [targetId, source.external_partner, source.external_partner_user_id, source.partner_drive_id],
  );
  await auditClaim(client, targetId, userId, 200, 'partner.account.merge');
}

/**
 * Attaches the link's account to this login when the state is ready; changes nothing otherwise.
 * expected is what the preview showed: if the operation or its target account changed since, the
 * answer is changed and nothing happens, so the user reviews it again.
 */
export async function confirmClaim(
  token: string,
  userId: string,
  expected?: { operation: ClaimOperation; target: string | null },
): Promise<{
  state: Exclude<ClaimState, 'ready'> | 'claimed' | 'changed';
  reason?: MergeRefusal;
}> {
  if (!CLAIM_TOKEN.test(token)) return { state: 'expired' };
  const tokenHash = sha256(token);
  // Unknown, spent and expired links are answered without locks or audit rows, so replaying them
  // costs indexed reads only.
  const found = (await getPool().query<LinkRow>(LINK_SQL, [tokenHash])).rows[0];
  if (!found) return { state: 'expired' };
  const before = (await getPool().query<AccountRow>(ACCOUNT_SQL, [found.account_id])).rows[0];
  if (found.used_at || found.expired)
    return { state: before?.external_clerk_user_id === userId ? 'yours' : 'expired' };
  return withTransaction(async (client) => {
    // Lock order: the login's advisory lock (console sign-in and deletion take it first too), then
    // the partner user's (provisioning and link minting take it before the account row), then
    // account rows in id order, then the link row (link minting holds the account row first).
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [userId]);
    if (
      (
        await client.query('SELECT 1 FROM console_user_tombstones WHERE external_user_hash = $1', [
          sha256(userId),
        ])
      ).rowCount
    )
      throw new ApiError('unauthorized', 'The console session is invalid.');
    // A partner account's mapping changes only in a merge, which holds this same lock; once the
    // lock is ours the mapping read before it is either still current or the account is gone.
    if (before?.external_partner && before.external_partner_user_id)
      await lockPartnerUser(client, before.external_partner, before.external_partner_user_id);
    const ownId = (await client.query<{ id: string }>(OWN_SQL, [userId, found.account_id])).rows[0]
      ?.id;
    await client.query(
      'SELECT id FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [ownId ? [found.account_id, ownId] : [found.account_id]],
    );
    const account = (await client.query<AccountRow>(ACCOUNT_SQL, [found.account_id])).rows[0];
    // Re-read under lock: a newer link may have replaced this one, or another confirm used it.
    const link = (await client.query<LinkRow>(`${LINK_SQL} FOR UPDATE`, [tokenHash])).rows[0];
    // An overlapping confirm merged it meanwhile: the spent link now sits on the merged account.
    if (link && link.account_id !== found.account_id && link.used_at) {
      const now = (await client.query<AccountRow>(ACCOUNT_SQL, [link.account_id])).rows[0];
      return { state: now?.external_clerk_user_id === userId ? 'yours' : 'expired' };
    }
    const own = ownId ? await ownAccount(client, userId, found.account_id, ownId) : null;
    const { state, reason } = decide(
      link?.account_id === found.account_id ? link : undefined,
      account,
      userId,
      own,
    );
    if (state === 'ready' && expected) {
      const actual = operationOf(own);
      if (actual.operation !== expected.operation || actual.target !== expected.target)
        return { state: 'changed' as const };
    }
    if (state === 'ready' && own && !own.empty) {
      await mergeInto(client, found.account_id, own.id, userId, link!.id);
      return { state: 'claimed' as const };
    }
    if (state === 'ready') {
      if (own) {
        // The login's empty account loses its login and is otherwise left as it is.
        await client.query(
          'UPDATE accounts SET external_clerk_user_id = NULL WHERE id = $1 AND external_clerk_user_id = $2',
          [own.id, userId],
        );
        await auditClaim(client, own.id, userId, 200, 'partner.account.claim.replace');
      }
      // The partner columns stay, so the partner keeps provisioning keys for this account.
      const attached = await client.query(
        'UPDATE accounts SET external_clerk_user_id = $2 WHERE id = $1 AND external_clerk_user_id IS NULL',
        [found.account_id, userId],
      );
      if (attached.rowCount !== 1) throw new Error('The claimed account changed under its lock.');
      await client.query(
        `INSERT INTO agents (account_id, name) VALUES ($1, '__console__')
         ON CONFLICT (account_id, name) DO NOTHING`,
        [found.account_id],
      );
      await client.query('UPDATE partner_claim_links SET used_at = now() WHERE id = $1', [
        link!.id,
      ]);
      await auditClaim(client, found.account_id, userId, 200);
      return { state: 'claimed' as const };
    }
    // Refusals of a live link are recorded on the partner account without the actor: it may belong
    // to someone else, whose activity log must not show another login's ID. Only live links get
    // here, and each lasts 15 minutes, which bounds these rows.
    if (state === 'other_login' || state === 'has_own')
      await auditClaim(client, found.account_id, null, 409);
    return reason ? { state, reason } : { state };
  });
}

/**
 * POST /api/claim/preview {"token"} and POST /api/claim {"token","user_id","operation",
 * "target_account_id"}: a same-origin console session, rate-limited per login. operation and
 * target_account_id repeat what the preview returned. user_id is the login the preview showed; a different signed-in
 * login is refused, so switching accounts in another tab cannot confirm for the wrong login.
 */
export async function handleClaimRequest(
  request: Request,
  userId: string | null,
  action: 'preview' | 'confirm',
) {
  try {
    const url = new URL(request.url);
    if (!secureTransportAllowed(url.protocol, process.env.NODE_ENV))
      throw new ApiError('permission_denied', 'HTTPS is required for API requests.');
    if (!userId) throw new ApiError('unauthorized', 'A console session is required.');
    if (request.headers.get('origin') !== url.origin)
      throw new ApiError('permission_denied', 'A same-origin request is required.');
    await enforceClaimRateLimit(userId);
    const body = await jsonBody(request);
    onlyFields(
      body,
      action === 'preview' ? ['token'] : ['token', 'user_id', 'operation', 'target_account_id'],
    );
    if (typeof body.token !== 'string')
      throw new ApiError('validation_error', 'token is required.');
    if (action === 'confirm' && body.user_id !== userId)
      throw new ApiError('conflict', 'The signed-in login changed. Reload this page.');
    if (
      action === 'confirm' &&
      (!['attach', 'replace', 'merge'].includes(body.operation as string) ||
        (body.target_account_id !== null && typeof body.target_account_id !== 'string'))
    )
      throw new ApiError(
        'validation_error',
        'This page is out of date. Reload it and confirm again.',
      );
    const result =
      action === 'preview'
        ? await claimPreview(body.token, userId)
        : await confirmClaim(body.token, userId, {
            operation: body.operation as ClaimOperation,
            target: body.target_account_id as string | null,
          });
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return responseForError(error instanceof ApiError ? error : errorFromDatabase(error));
  }
}
