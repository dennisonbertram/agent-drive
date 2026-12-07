import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POST as PROVISION } from '../../app/api/partner/accounts/route';
import { POST as CLAIM_LINK } from '../../app/api/partner/accounts/claim-link/route';
import { claimPreview, confirmClaim, handleClaimConfirmRequest } from './claim';
import { handleConsoleApiRequest } from './handler';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const root = 'http://agent-drive.test';
const secret = `partner-secret-${randomUUID()}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const accountIds = new Set<string>();
const savedPartners = process.env.AGENT_DRIVE_PARTNERS;
const savedPublicUrl = process.env.AGENT_DRIVE_PUBLIC_URL;

type Link = { url: string; expires_at: string };

function partnerPost(
  route: typeof CLAIM_LINK,
  path: string,
  body: unknown,
  authorization = `Bearer ${secret}`,
) {
  return route(
    new Request(`${root}/api/partner/accounts/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization },
      body: JSON.stringify(body),
    }),
  );
}

async function claimLink(partnerUserId: string) {
  const response = await partnerPost(CLAIM_LINK, 'claim-link', { partner_user_id: partnerUserId });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = (await response.json()) as Link;
  const token = body.url.slice(body.url.lastIndexOf('/') + 1);
  const accountId = await accountOf(partnerUserId);
  accountIds.add(accountId);
  return { ...body, token, accountId };
}

async function accountOf(partnerUserId: string) {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM accounts WHERE external_partner = 'freepi' AND external_partner_user_id = $1",
    [partnerUserId],
  );
  return rows[0]!.id;
}

async function owner(accountId: string) {
  const { rows } = await pool.query<{
    external_clerk_user_id: string | null;
    external_partner: string | null;
    external_partner_user_id: string | null;
  }>(
    'SELECT external_clerk_user_id, external_partner, external_partner_user_id FROM accounts WHERE id = $1',
    [accountId],
  );
  return rows[0]!;
}

const newPartnerUser = () => `fp_${randomUUID().replaceAll('-', '')}`;
const newClerkUser = () => `user_${randomUUID().replaceAll('-', '')}`;

function consoleRequest(userId: string, path: string, method = 'GET', body?: unknown) {
  return handleConsoleApiRequest(
    new Request(`${root}/api/console/${path}`, {
      method,
      headers: {
        origin: root,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    userId,
    true,
  );
}

beforeAll(async () => {
  process.env.AGENT_DRIVE_PARTNERS = `freepi:${sha(secret)}`;
  process.env.AGENT_DRIVE_PUBLIC_URL = 'https://agentdrive.example';
  await migrate(drizzle(pool), {
    migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
  });
});

afterAll(async () => {
  if (savedPartners === undefined) delete process.env.AGENT_DRIVE_PARTNERS;
  else process.env.AGENT_DRIVE_PARTNERS = savedPartners;
  if (savedPublicUrl === undefined) delete process.env.AGENT_DRIVE_PUBLIC_URL;
  else process.env.AGENT_DRIVE_PUBLIC_URL = savedPublicUrl;
  const ids = [...accountIds];
  await pool.query('DELETE FROM deletion_jobs WHERE account_id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM audit_events WHERE account_id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM partner_rate_limits WHERE partner = $1', ['freepi']);
  await pool.end();
});

describe('POST /api/partner/accounts/claim-link', () => {
  it('creates the account when missing, mints no API key, and returns a 15-minute link', async () => {
    const partnerUserId = newPartnerUser();
    const before = Date.now();
    const link = await claimLink(partnerUserId);
    expect(link.url).toMatch(/^https:\/\/agentdrive\.example\/claim\/[A-Za-z0-9_-]{43}$/u);
    const ttl = new Date(link.expires_at).getTime() - before;
    expect(ttl).toBeGreaterThan(14 * 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000 + 5_000);

    const account = await pool.query(
      `SELECT a.external_clerk_user_id, b.plan,
              (SELECT count(*)::int FROM agents g WHERE g.account_id = a.id AND g.name = 'free-pi-cli') AS agents,
              (SELECT count(*)::int FROM drives d WHERE d.account_id = a.id AND d.name = 'freepi') AS drives,
              (SELECT count(*)::int FROM api_keys k WHERE k.account_id = a.id) AS keys
         FROM accounts a JOIN billing_accounts b ON b.account_id = a.id WHERE a.id = $1`,
      [link.accountId],
    );
    expect(account.rows[0]).toEqual({
      external_clerk_user_id: null,
      plan: 'free',
      agents: 1,
      drives: 1,
      keys: 0,
    });
    // Only the hash is stored.
    const stored = await pool.query(
      'SELECT token_hash FROM partner_claim_links WHERE account_id = $1',
      [link.accountId],
    );
    expect(stored.rows).toEqual([{ token_hash: sha(link.token) }]);
  });

  it('reuses the account a provisioning call made', async () => {
    const partnerUserId = newPartnerUser();
    const provisioned = await partnerPost(PROVISION, '', { partner_user_id: partnerUserId });
    expect(provisioned.status).toBe(200);
    const { account_id } = (await provisioned.json()) as { account_id: string };
    const link = await claimLink(partnerUserId);
    expect(link.accountId).toBe(account_id);
  });

  it('invalidates the older unused link when a new one is minted', async () => {
    const partnerUserId = newPartnerUser();
    const first = await claimLink(partnerUserId);
    const second = await claimLink(partnerUserId);
    expect(second.token).not.toBe(first.token);
    const userId = newClerkUser();
    expect(await claimPreview(first.token, userId)).toEqual({ state: 'expired' });
    expect(await confirmClaim(first.token, userId)).toEqual({ state: 'expired' });
    expect((await claimPreview(second.token, userId)).state).toBe('ready');
  });

  it('rejects a wrong secret with 401 and a bad body with 400', async () => {
    const wrong = await partnerPost(
      CLAIM_LINK,
      'claim-link',
      { partner_user_id: newPartnerUser() },
      'Bearer wrong',
    );
    expect(wrong.status).toBe(401);
    const bad = await partnerPost(CLAIM_LINK, 'claim-link', { partner_user_id: 'no spaces' });
    expect(bad.status).toBe(400);
    const extra = await partnerPost(CLAIM_LINK, 'claim-link', {
      partner_user_id: newPartnerUser(),
      key_label: 'x',
    });
    expect(extra.status).toBe(400);
  });
});

describe('claim confirm', () => {
  it('attaches the account to a fresh login and keeps the partner columns', async () => {
    const partnerUserId = newPartnerUser();
    const link = await claimLink(partnerUserId);
    const userId = newClerkUser();
    expect(await claimPreview(link.token, userId)).toEqual({
      state: 'ready',
      drives: ['freepi'],
      storageBytes: '0',
    });

    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'claimed' });
    expect(await owner(link.accountId)).toEqual({
      external_clerk_user_id: userId,
      external_partner: 'freepi',
      external_partner_user_id: partnerUserId,
    });
    const audit = await pool.query(
      `SELECT user_id, outcome FROM audit_events
        WHERE account_id = $1 AND action = 'partner.account.claim'`,
      [link.accountId],
    );
    expect(audit.rows).toEqual([{ user_id: userId, outcome: 'success' }]);

    // The console now resolves this login to the claimed account, with the FreePi drive.
    const session = await consoleRequest(userId, 'session');
    expect(session.status).toBe(200);
    const drives = await consoleRequest(userId, 'drives');
    const listed = (await drives.json()) as { items: { name: string }[] };
    expect(listed.items.map((drive) => drive.name)).toEqual(['freepi']);
    expect((await consoleRequest(userId, 'usage')).status).toBe(200);

    // The owner is sent to the console; the link is spent for anyone else.
    expect(await claimPreview(link.token, userId)).toEqual({ state: 'yours' });
    expect(await claimPreview(link.token, newClerkUser())).toEqual({ state: 'expired' });

    // FreePi keeps provisioning keys for the same account.
    const provisioned = await partnerPost(PROVISION, '', { partner_user_id: partnerUserId });
    expect(((await provisioned.json()) as { account_id: string }).account_id).toBe(link.accountId);

    // A claimed account can use normal console features, including account deletion.
    const deletion = await consoleRequest(userId, 'account', 'DELETE', {
      confirmation: 'DELETE MY ACCOUNT',
    });
    expect(deletion.status).toBeLessThan(300);
    const deleting = await pool.query('SELECT deleting_at FROM accounts WHERE id = $1', [
      link.accountId,
    ]);
    expect(deleting.rows[0]?.deleting_at).not.toBeNull();
  });

  it('changes nothing when the login already has its own account', async () => {
    const link = await claimLink(newPartnerUser());
    const userId = newClerkUser();
    const own = await pool.query<{ id: string }>(
      "INSERT INTO accounts (name, external_clerk_user_id) VALUES ('Personal workspace', $1) RETURNING id",
      [userId],
    );
    accountIds.add(own.rows[0]!.id);

    expect(await claimPreview(link.token, userId)).toEqual({ state: 'has_own' });
    expect(await confirmClaim(link.token, userId)).toEqual({ state: 'has_own' });
    expect((await owner(link.accountId)).external_clerk_user_id).toBeNull();
    const used = await pool.query('SELECT used_at FROM partner_claim_links WHERE account_id = $1', [
      link.accountId,
    ]);
    expect(used.rows).toEqual([{ used_at: null }]);
    // A different login can still use the same link.
    expect(await confirmClaim(link.token, newClerkUser())).toEqual({ state: 'claimed' });
  });

  it('refuses a used or expired link', async () => {
    const link = await claimLink(newPartnerUser());
    expect(await confirmClaim(link.token, newClerkUser())).toEqual({ state: 'claimed' });
    expect(await confirmClaim(link.token, newClerkUser())).toEqual({ state: 'expired' });

    const stale = await claimLink(newPartnerUser());
    await pool.query(
      "UPDATE partner_claim_links SET expires_at = now() - interval '1 second' WHERE account_id = $1",
      [stale.accountId],
    );
    const userId = newClerkUser();
    expect(await claimPreview(stale.token, userId)).toEqual({ state: 'expired' });
    expect(await confirmClaim(stale.token, userId)).toEqual({ state: 'expired' });
    expect((await owner(stale.accountId)).external_clerk_user_id).toBeNull();

    expect(await confirmClaim('A'.repeat(43), userId)).toEqual({ state: 'expired' });
    expect(await confirmClaim('not a token', userId)).toEqual({ state: 'expired' });
  });

  it('lets exactly one of two concurrent confirms succeed', async () => {
    const link = await claimLink(newPartnerUser());
    const users = [newClerkUser(), newClerkUser()];
    const results = await Promise.all(users.map((userId) => confirmClaim(link.token, userId)));
    expect(results.map((result) => result.state).sort()).toEqual(['claimed', 'expired']);
    const winner = users[results.findIndex((result) => result.state === 'claimed')];
    expect((await owner(link.accountId)).external_clerk_user_id).toBe(winner);
  });

  it('never reattaches an account another login already claimed', async () => {
    const partnerUserId = newPartnerUser();
    const first = await claimLink(partnerUserId);
    const ownerId = newClerkUser();
    expect(await confirmClaim(first.token, ownerId)).toEqual({ state: 'claimed' });

    // A claimed account still gets a link.
    const again = await claimLink(partnerUserId);
    const intruder = newClerkUser();
    expect(await claimPreview(again.token, intruder)).toEqual({ state: 'other_login' });
    expect(await confirmClaim(again.token, intruder)).toEqual({ state: 'other_login' });
    expect((await owner(again.accountId)).external_clerk_user_id).toBe(ownerId);
    // The owner following the same link just goes to the console.
    expect(await confirmClaim(again.token, ownerId)).toEqual({ state: 'yours' });
    const failures = await pool.query(
      `SELECT user_id, outcome, http_status FROM audit_events
        WHERE account_id = $1 AND action = 'partner.account.claim' AND outcome = 'failure'`,
      [again.accountId],
    );
    expect(failures.rows).toEqual([{ user_id: null, outcome: 'failure', http_status: 409 }]);
  });
});

describe('POST /api/claim', () => {
  function post(body: unknown, origin: string | null = root) {
    return new Request(`${root}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify(body),
    });
  }

  it('requires a session and a same-origin request', async () => {
    const link = await claimLink(newPartnerUser());
    expect((await handleClaimConfirmRequest(post({ token: link.token }), null)).status).toBe(401);
    const crossSite = await handleClaimConfirmRequest(
      post({ token: link.token }, 'https://evil.example'),
      newClerkUser(),
    );
    expect(crossSite.status).toBe(403);
    expect((await owner(link.accountId)).external_clerk_user_id).toBeNull();

    const ok = await handleClaimConfirmRequest(post({ token: link.token }), newClerkUser());
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toEqual({ state: 'claimed' });
  });
});
