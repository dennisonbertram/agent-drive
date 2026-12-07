import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { enforceClaimRateLimit } from '../billing/ledger';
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
 * What a claim link does for this signed-in user:
 * - expired: unknown, used, expired or replaced, or the account is being deleted.
 * - yours: the account already belongs to this login; just open the console.
 * - other_login: the account belongs to a different login.
 * - has_own: this login already has an account with something in it; nothing is merged.
 * - ready: confirming attaches the account to this login. replaces_empty: the login's current
 *   account is empty, and confirming detaches the login from it (nothing is deleted).
 */
export type ClaimState = 'expired' | 'yours' | 'other_login' | 'has_own' | 'ready';

type LinkRow = {
  id: string;
  account_id: string;
  display_name: string | null;
  used_at: Date | null;
  expired: boolean;
};
type AccountRow = { external_clerk_user_id: string | null; deleting_at: Date | null };
type Queryable = Pick<PoolClient, 'query'>;

const LINK_SQL = `SELECT id, account_id, display_name, used_at,
                         expires_at <= clock_timestamp() AS expired
                    FROM partner_claim_links WHERE token_hash = $1`;
const ACCOUNT_SQL = 'SELECT external_clerk_user_id, deleting_at FROM accounts WHERE id = $1';
const OWN_SQL = 'SELECT id FROM accounts WHERE external_clerk_user_id = $1 AND id <> $2';
// Empty (owner decision): no live files, no agent but the console's, no active key, Free plan
// and no Stripe customer, subscription or checkout. Never a partner account or one being deleted.
const EMPTY_SQL = `
SELECT a.deleting_at IS NULL AND a.external_partner IS NULL
   AND NOT EXISTS (SELECT 1 FROM drives d JOIN files f ON f.drive_id = d.id
                    WHERE d.account_id = a.id AND f.deleted_at IS NULL)
   AND NOT EXISTS (SELECT 1 FROM agents g WHERE g.account_id = a.id AND g.name <> '__console__')
   AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.account_id = a.id AND k.revoked_at IS NULL)
   AND NOT EXISTS (SELECT 1 FROM billing_accounts b WHERE b.account_id = a.id
                    AND (b.plan <> 'free' OR b.stripe_customer_id IS NOT NULL
                         OR b.stripe_subscription_id IS NOT NULL
                         OR b.checkout_session_id IS NOT NULL
                         OR b.checkout_idempotency_key IS NOT NULL)) AS empty
  FROM accounts a WHERE a.id = $1`;

function decide(
  link: LinkRow | undefined,
  account: AccountRow | undefined,
  userId: string,
  own: { empty: boolean } | null,
): ClaimState {
  if (!link || !account || account.deleting_at) return 'expired';
  if (account.external_clerk_user_id === userId) return 'yours';
  if (link.used_at || link.expired) return 'expired';
  if (account.external_clerk_user_id) return 'other_login';
  return own && !own.empty ? 'has_own' : 'ready';
}

async function ownAccount(client: Queryable, userId: string, partnerAccountId: string) {
  const id = (await client.query<{ id: string }>(OWN_SQL, [userId, partnerAccountId])).rows[0]?.id;
  if (!id) return null;
  return { id, empty: !!(await client.query<{ empty: boolean }>(EMPTY_SQL, [id])).rows[0]?.empty };
}

export type ClaimPreview = {
  state: ClaimState;
  user_id: string;
  display_name?: string | null;
  drives?: string[];
  storage_bytes?: string;
  replaces_empty?: boolean;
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
  const state = decide(link, account, userId, own);
  if (state !== 'ready') return { state, user_id: userId };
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
    replaces_empty: !!own,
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

/** Attaches the link's account to this login when the state is ready; changes nothing otherwise. */
export async function confirmClaim(
  token: string,
  userId: string,
): Promise<{ state: Exclude<ClaimState, 'ready'> | 'claimed' }> {
  if (!CLAIM_TOKEN.test(token)) return { state: 'expired' };
  const tokenHash = sha256(token);
  // Unknown, spent and expired links are answered without locks or audit rows, so replaying them
  // costs indexed reads only.
  const found = (await getPool().query<LinkRow>(LINK_SQL, [tokenHash])).rows[0];
  if (!found) return { state: 'expired' };
  if (found.used_at || found.expired) {
    const account = (await getPool().query<AccountRow>(ACCOUNT_SQL, [found.account_id])).rows[0];
    return { state: account?.external_clerk_user_id === userId ? 'yours' : 'expired' };
  }
  return withTransaction(async (client) => {
    // Lock order: the login's advisory lock (console sign-in and deletion take it first too), then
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
    const ownId = (await client.query<{ id: string }>(OWN_SQL, [userId, found.account_id])).rows[0]
      ?.id;
    await client.query(
      'SELECT id FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [ownId ? [found.account_id, ownId] : [found.account_id]],
    );
    const account = (await client.query<AccountRow>(ACCOUNT_SQL, [found.account_id])).rows[0];
    // Re-read under lock: a newer link may have replaced this one, or another confirm used it.
    const link = (await client.query<LinkRow>(`${LINK_SQL} FOR UPDATE`, [tokenHash])).rows[0];
    const own = ownId
      ? {
          id: ownId,
          empty: !!(await client.query<{ empty: boolean }>(EMPTY_SQL, [ownId])).rows[0]?.empty,
        }
      : null;
    const state = decide(
      link?.account_id === found.account_id ? link : undefined,
      account,
      userId,
      own,
    );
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
    return { state };
  });
}

/**
 * POST /api/claim/preview {"token"} and POST /api/claim {"token","user_id"}: a same-origin console
 * session, rate-limited per login. user_id is the login the preview showed; a different signed-in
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
    onlyFields(body, action === 'preview' ? ['token'] : ['token', 'user_id']);
    if (typeof body.token !== 'string')
      throw new ApiError('validation_error', 'token is required.');
    if (action === 'confirm' && body.user_id !== userId)
      throw new ApiError('conflict', 'The signed-in login changed. Reload this page.');
    const result =
      action === 'preview'
        ? await claimPreview(body.token, userId)
        : await confirmClaim(body.token, userId);
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return responseForError(error instanceof ApiError ? error : errorFromDatabase(error));
  }
}
