import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { billingOrigin } from '../billing/policy';
import { getPool, withTransaction } from '../db/client';
import { ApiError, errorFromDatabase, responseForError } from './errors';
import { jsonBody, onlyFields, secureTransportAllowed } from './validation';

// Claim links let a partner's user attach the partner-created account (no Clerk user) to their
// own Agent Drive login. Contract: docs/deployment.md, "Partner claim links".

/** 32 random bytes, base64url without padding. */
export const CLAIM_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Mints a claim link for the account. A new link replaces every unused one, so only the newest
 * works. Call inside the transaction that holds the account's row lock.
 */
export async function mintClaimLink(client: PoolClient, accountId: string) {
  const token = randomBytes(32).toString('base64url');
  await client.query('DELETE FROM partner_claim_links WHERE account_id = $1 AND used_at IS NULL', [
    accountId,
  ]);
  const { rows } = await client.query<{ expires_at: Date }>(
    `INSERT INTO partner_claim_links (account_id, token_hash, expires_at)
     VALUES ($1, $2, clock_timestamp() + interval '15 minutes') RETURNING expires_at`,
    [accountId, hashToken(token)],
  );
  await client.query(
    `INSERT INTO audit_events (account_id, action, outcome, http_status)
     VALUES ($1, 'partner.claim_link.create', 'success', 200)`,
    [accountId],
  );
  return {
    url: `${billingOrigin()}/claim/${token}`,
    expires_at: rows[0]!.expires_at.toISOString(),
  };
}

/**
 * What a claim link does for this signed-in user:
 * - expired: unknown, used, expired, or the account is being deleted.
 * - yours: the account already belongs to this login; just open the console.
 * - other_login: the account belongs to a different login.
 * - has_own: this login already has its own account; nothing is merged.
 * - ready: confirming attaches the account to this login.
 */
export type ClaimState = 'expired' | 'yours' | 'other_login' | 'has_own' | 'ready';

type LinkRow = { used_at: Date | null; expired: boolean };
type AccountRow = { external_clerk_user_id: string | null; deleting_at: Date | null };

function decide(
  link: LinkRow | undefined,
  account: AccountRow | undefined,
  userId: string,
  hasOwn: boolean,
): ClaimState {
  if (!link || !account || account.deleting_at) return 'expired';
  if (account.external_clerk_user_id === userId) return 'yours';
  if (link.used_at || link.expired) return 'expired';
  if (account.external_clerk_user_id) return 'other_login';
  return hasOwn ? 'has_own' : 'ready';
}

const LINK_SQL = `SELECT id, account_id, used_at, expires_at <= clock_timestamp() AS expired
                    FROM partner_claim_links WHERE token_hash = $1`;
const OWN_SQL = 'SELECT 1 FROM accounts WHERE external_clerk_user_id = $1 AND id <> $2';

export type ClaimPreview =
  | { state: Exclude<ClaimState, 'ready'> }
  | { state: 'ready'; drives: string[]; storageBytes: string };

/** Read-only view for the /claim page. Confirm re-checks everything under locks. */
export async function claimPreview(token: string, userId: string): Promise<ClaimPreview> {
  if (!CLAIM_TOKEN.test(token)) return { state: 'expired' };
  const pool = getPool();
  const link = (await pool.query<LinkRow & { account_id: string }>(LINK_SQL, [hashToken(token)]))
    .rows[0];
  if (!link) return { state: 'expired' };
  const account = (
    await pool.query<AccountRow>(
      'SELECT external_clerk_user_id, deleting_at FROM accounts WHERE id = $1',
      [link.account_id],
    )
  ).rows[0];
  const hasOwn = !!(await pool.query(OWN_SQL, [userId, link.account_id])).rowCount;
  const state = decide(link, account, userId, hasOwn);
  if (state !== 'ready') return { state };
  const { rows } = await pool.query<{ drives: string[] | null; storage_bytes: string }>(
    `SELECT (SELECT array_agg(name ORDER BY created_at, name) FROM drives
              WHERE account_id = $1 AND deleting_at IS NULL) AS drives,
            (SELECT COALESCE(sum(v.ciphertext_size), 0) FROM drives d
               JOIN versions v ON v.drive_id = d.id
              WHERE d.account_id = $1 AND d.deleting_at IS NULL)::text AS storage_bytes`,
    [link.account_id],
  );
  return { state, drives: rows[0]?.drives ?? [], storageBytes: rows[0]?.storage_bytes ?? '0' };
}

async function auditClaim(
  client: PoolClient,
  accountId: string,
  userId: string | null,
  status: number,
  errorCode: string | null,
) {
  await client.query(
    `INSERT INTO audit_events (account_id, user_id, action, outcome, error_code, http_status)
     VALUES ($1, $2, 'partner.account.claim', $3, $4, $5)`,
    [accountId, userId, status < 400 ? 'success' : 'failure', errorCode, status],
  );
}

/** Attaches the link's account to this login when the state is ready; changes nothing otherwise. */
export async function confirmClaim(
  token: string,
  userId: string,
): Promise<{ state: Exclude<ClaimState, 'ready'> | 'claimed' }> {
  if (!CLAIM_TOKEN.test(token)) return { state: 'expired' };
  const tokenHash = hashToken(token);
  const found = (await getPool().query<{ account_id: string }>(LINK_SQL, [tokenHash])).rows[0];
  if (!found) return { state: 'expired' };
  return withTransaction(async (client) => {
    // Lock order matches console sign-in and deletion (user advisory lock, then the account row)
    // and link minting (account row, then link rows), so these never deadlock.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [userId]);
    if (
      (
        await client.query('SELECT 1 FROM console_user_tombstones WHERE external_user_hash = $1', [
          hashToken(userId),
        ])
      ).rowCount
    )
      throw new ApiError('unauthorized', 'The console session is invalid.');
    const account = (
      await client.query<AccountRow>(
        'SELECT external_clerk_user_id, deleting_at FROM accounts WHERE id = $1 FOR UPDATE',
        [found.account_id],
      )
    ).rows[0];
    // Re-read under lock: a newer link may have replaced this one, or another confirm used it.
    const link = (
      await client.query<LinkRow & { id: string; account_id: string }>(`${LINK_SQL} FOR UPDATE`, [
        tokenHash,
      ])
    ).rows[0];
    const hasOwn = !!(await client.query(OWN_SQL, [userId, found.account_id])).rowCount;
    const state = decide(
      link?.account_id === found.account_id ? link : undefined,
      account,
      userId,
      hasOwn,
    );
    if (state === 'ready') {
      // The partner columns stay, so the partner keeps provisioning keys for this account.
      await client.query(
        'UPDATE accounts SET external_clerk_user_id = $2 WHERE id = $1 AND external_clerk_user_id IS NULL',
        [found.account_id, userId],
      );
      await client.query(
        `INSERT INTO agents (account_id, name) VALUES ($1, '__console__')
         ON CONFLICT (account_id, name) DO NOTHING`,
        [found.account_id],
      );
      await client.query('UPDATE partner_claim_links SET used_at = now() WHERE id = $1', [
        link!.id,
      ]);
      await auditClaim(client, found.account_id, userId, 200, null);
      return { state: 'claimed' as const };
    }
    // Failures are recorded on the partner account without the actor: it may belong to someone
    // else, whose activity log must not show another login's ID.
    if (state === 'expired') await auditClaim(client, found.account_id, null, 410, 'not_found');
    if (state === 'other_login' || state === 'has_own')
      await auditClaim(client, found.account_id, null, 409, 'conflict');
    return { state };
  });
}

/** POST /api/claim {"token"}: same-origin console session only. */
export async function handleClaimConfirmRequest(request: Request, userId: string | null) {
  try {
    const url = new URL(request.url);
    if (!secureTransportAllowed(url.protocol, process.env.NODE_ENV))
      throw new ApiError('permission_denied', 'HTTPS is required for API requests.');
    if (!userId) throw new ApiError('unauthorized', 'A console session is required.');
    if (request.headers.get('origin') !== url.origin)
      throw new ApiError('permission_denied', 'A same-origin request is required.');
    const body = await jsonBody(request);
    onlyFields(body, ['token']);
    if (typeof body.token !== 'string')
      throw new ApiError('validation_error', 'token is required.');
    const result = await confirmClaim(body.token, userId);
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return responseForError(error instanceof ApiError ? error : errorFromDatabase(error));
  }
}
