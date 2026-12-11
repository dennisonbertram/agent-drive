import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleConsoleApiRequest } from './handler';
import { handleOAuthRequest } from './device';
import { cleanupPartnerRateLimits } from './upload-cleanup';
import { SLOT_VECTOR } from '../console/account-key.vectors';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const origin = 'http://localhost:3100';
process.env.AGENT_DRIVE_PUBLIC_URL = origin;
process.env.AGENT_DRIVE_MCP_SECRET = randomBytes(32).toString('base64url');
const suffix = randomUUID().replaceAll('-', '_');
const ownerUser = `tokenlimit_${suffix}`;
const accountIds: string[] = [];
const clientIds: string[] = [];
const startedCodes: string[] = [];
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const deviceTokenGrant = 'urn:ietf:params:oauth:grant-type:device_code';
let ipCounter = 0;

// Every request IP is derived from this run's suffix: fixed cases and the
// per-call alternates all live under one synthetic 2001:db8::/32 prefix that
// no other run or suite can share, so a leftover bucket from an interrupted
// run can never satisfy or exhaust this run's budget. usedIps feeds the
// exact-key cleanup in afterAll.
const ipStem = suffix.replaceAll('_', '').slice(0, 8);
const usedIps = new Set<string>();
const testIp = (n: number) => {
  const ip = `2001:db8:${ipStem.slice(0, 4)}:${ipStem.slice(4)}::${n.toString(16)}`;
  usedIps.add(ip);
  return ip;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (response: Response) => (await response.json()) as Record<string, any>;
const nextIp = () => testIp((ipCounter += 1));
const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');

// Real limiter keys are '<namespace>:' + 64 lowercase hex chars (device.ts,
// trace-webhook.ts). A probe key pads the hash with leading zeros into a
// bucket no real key occupies, so it sorts before every real key under any
// collation; the mark letter orders probe keys within and across tests.
const ZERO_HASH = '0'.repeat(16);
const probe = (namespace: 'oauth-token' | 'webhook', mark: string) =>
  `${namespace}:${ZERO_HASH}${mark}-${suffix}`;

function consoleCall(path: string, method = 'GET', body?: unknown) {
  const headers = new Headers();
  if (method !== 'GET') headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleConsoleApiRequest(new Request(`${origin}/api/console${path}`, init), ownerUser);
}

function oauthPost(path: string, body: Record<string, unknown>, ip: string, form = false) {
  return handleOAuthRequest(
    new Request(`${origin}/api/oauth/${path}`, {
      method: 'POST',
      headers: {
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'x-forwarded-for': ip,
      },
      body: form
        ? new URLSearchParams(body as Record<string, string>).toString()
        : JSON.stringify(body),
    }),
  );
}

const tokenPost = (body: Record<string, unknown>, ip: string) => oauthPost('token', body, ip, true);

const startPending = async (ip: string) => {
  const response = await oauthPost(
    'device_authorization',
    { client_name: `poller-${randomUUID()}`, public_key: SLOT_VECTOR.sealed.epk },
    ip,
  );
  expect(response.status).toBe(200);
  const body = await json(response);
  startedCodes.push(body.user_code as string);
  return body.device_code as string;
};

const allowPoll = (deviceCode: string) =>
  pool.query(
    "UPDATE device_authorizations SET last_polled_at = now() - interval '1 minute' WHERE device_code_hash = $1",
    [sha256hex(deviceCode)],
  );

const register = async () => {
  const response = await oauthPost(
    'register',
    { client_name: 'TokenLimitBot', redirect_uris: [REDIRECT] },
    nextIp(),
  );
  expect(response.status).toBe(201);
  const body = await json(response);
  clientIds.push(body.client_id as string);
  return body.client_id as string;
};

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  accountIds.push((await json(await consoleCall('/session'))).account.id);
});

afterAll(async () => {
  // Exact-key cleanup only: this file's probe rows carry the run suffix and
  // its token-endpoint rows are the sha256 keys of the synthetic IPs it used.
  // A namespace-wide delete would erase buckets other suites are exercising.
  const tokenKeys = [...usedIps].map((ip) => `oauth-token:${sha256hex(ip)}`);
  await pool.query(
    `DELETE FROM partner_rate_limits
      WHERE partner = ANY($1::text[])
         OR (partner LIKE 'oauth-token:%' AND position($2 in partner) > 0)`,
    [tokenKeys, suffix],
  );
  if (startedCodes.length)
    await pool.query('DELETE FROM device_authorizations WHERE user_code = ANY($1::text[])', [
      startedCodes,
    ]);
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  await pool.query('DELETE FROM oauth_clients WHERE id = ANY($1::uuid[])', [clientIds]);
  await pool.end();
});

// The suite runs off-Vercel, where x-forwarded-for is untrusted; the helpers
// send distinct addresses to exercise per-IP buckets, so stub the signal. The
// token limit is pinned too: integration files share one worker process, so an
// ambient or leaked OAUTH_TOKEN_REQUESTS_PER_MINUTE must never decide a test.
// Tests that exercise specific budgets override it inside the test body.
beforeEach(() => {
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('OAUTH_TOKEN_REQUESTS_PER_MINUTE', '600');
});

describe('oauth token endpoint rate limit', () => {
  it('limits every grant on the token endpoint by client IP before parsing the body', async () => {
    vi.stubEnv('OAUTH_TOKEN_REQUESTS_PER_MINUTE', '3');
    try {
      const ip = testIp(0xf0);
      const grant = {
        grant_type: deviceTokenGrant,
        device_code: 'bogus-device-code',
      };
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) statuses.push((await tokenPost(grant, ip)).status);
      expect(statuses).toEqual([400, 400, 400, 429, 429]);

      const limited = await tokenPost(grant, ip);
      expect(await json(limited)).toEqual({ error: 'slow_down' });
      // Limiter errors keep the OAuth CORS headers.
      expect(limited.headers.get('access-control-allow-origin')).toBe('*');

      // The authorization_code grant shares the same per-IP budget.
      const codeGrant = {
        grant_type: 'authorization_code',
        code: 'x',
        client_id: randomUUID(),
        redirect_uri: REDIRECT,
        code_verifier: 'v'.repeat(43),
      };
      expect((await tokenPost(codeGrant, ip)).status).toBe(429);

      // A different client IP is unaffected.
      expect((await tokenPost(grant, nextIp())).status).toBe(400);

      // The exhausted budget rejects before the body is parsed.
      const malformed = await handleOAuthRequest(
        new Request(`${origin}/api/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
          body: '{not json',
        }),
      );
      expect(malformed.status).toBe(429);
      expect(await json(malformed)).toEqual({ error: 'slow_down' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('covers a real authorization_code exchange and its replay under the same budget', async () => {
    vi.stubEnv('OAUTH_TOKEN_REQUESTS_PER_MINUTE', '2');
    try {
      const ip = testIp(0xf1);
      const client = await register();
      const { verifier, challenge } = pkce();
      const approved = await consoleCall('/oauth/approve', 'POST', {
        params: {
          client_id: client,
          redirect_uri: REDIRECT,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'st',
          resource: `${origin}/mcp`,
          scope: 'drive',
        },
        newDriveName: `limit-${suffix}`,
        driveKey: randomBytes(32).toString('base64url'),
      });
      expect(approved.status).toBe(200);
      const code = new URL((await json(approved)).redirectUrl).searchParams.get('code')!;
      const exchangeBody = {
        grant_type: 'authorization_code',
        code,
        client_id: client,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        resource: `${origin}/mcp`,
      };
      // Budget of 2: the real exchange passes, the replay consumes the last slot,
      // and the next attempt is refused before grant dispatch.
      expect((await tokenPost(exchangeBody, ip)).status).toBe(200);
      expect((await tokenPost(exchangeBody, ip)).status).toBe(400);
      expect((await tokenPost({ ...exchangeBody, code: 'other' }, ip)).status).toBe(429);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps ordinary shared-IP device polling usable, then recovers after the window', async () => {
    vi.stubEnv('OAUTH_TOKEN_REQUESTS_PER_MINUTE', '6');
    try {
      const ip = testIp(0xf2);
      const first = await startPending(ip);
      const second = await startPending(ip);
      const poll = (deviceCode: string) =>
        tokenPost({ grant_type: deviceTokenGrant, device_code: deviceCode }, ip);
      for (let round = 0; round < 3; round += 1) {
        for (const deviceCode of [first, second]) {
          await allowPoll(deviceCode);
          const response = await poll(deviceCode);
          expect(response.status).toBe(400);
          expect((await json(response)).error).toBe('authorization_pending');
        }
      }
      // The seventh poll exceeds the per-IP burst budget.
      await allowPoll(first);
      expect((await poll(first)).status).toBe(429);
      // Resetting the window restores service. Scope the reset to this test's
      // own synthetic-IP bucket: a namespace-wide update would rewrite every
      // oauth-token row other suites or runs may be exercising.
      await pool.query(
        `UPDATE partner_rate_limits SET window_start = now() - interval '2 minutes'
          WHERE partner = $1`,
        [`oauth-token:${sha256hex(ip)}`],
      );
      await allowPoll(first);
      const recovered = await poll(first);
      expect(recovered.status).toBe(400);
      expect((await json(recovered)).error).toBe('authorization_pending');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves stale limiter buckets to bounded maintenance, which spares live and billing rows', async () => {
    const partners = {
      staleToken: probe('oauth-token', 's'),
      liveToken: probe('oauth-token', 't'),
      staleWebhook: probe('webhook', 's'),
      billing: `claim:stale-${suffix}`,
    };
    try {
      await pool.query(
        `INSERT INTO partner_rate_limits (partner, window_start, requests) VALUES
           ($1, now() - interval '2 hours', 1),
           ($2, now(), 1),
           ($3, now() - interval '2 hours', 1),
           ($4, now() - interval '2 hours', 1)`,
        [partners.staleToken, partners.liveToken, partners.staleWebhook, partners.billing],
      );
      // The token endpoint must not scan partner_rate_limits on the hot path:
      // stale buckets survive the call and are reclaimed by cron cleanup.
      await tokenPost({ grant_type: 'authorization_code', code: 'x' }, nextIp());
      const afterCall = await pool.query<{ partner: string }>(
        'SELECT partner FROM partner_rate_limits WHERE partner = ANY($1::text[])',
        [[partners.staleToken, partners.liveToken, partners.staleWebhook, partners.billing]],
      );
      expect(afterCall.rows.map((row) => row.partner).sort()).toEqual(
        [partners.staleToken, partners.liveToken, partners.staleWebhook, partners.billing].sort(),
      );
      await cleanupPartnerRateLimits();
      const remaining = await pool.query<{ partner: string }>(
        'SELECT partner FROM partner_rate_limits WHERE partner = ANY($1::text[])',
        [[partners.staleToken, partners.liveToken, partners.staleWebhook, partners.billing]],
      );
      expect(remaining.rows.map((row) => row.partner).sort()).toEqual(
        [partners.liveToken, partners.billing].sort(),
      );
    } finally {
      await pool.query('DELETE FROM partner_rate_limits WHERE partner = ANY($1::text[])', [
        [partners.staleToken, partners.liveToken, partners.staleWebhook, partners.billing],
      ]);
    }
  });

  it('never erases a limiter bucket that is being renewed concurrently', async () => {
    const partner = probe('oauth-token', 'r');
    try {
      await pool.query(
        `INSERT INTO partner_rate_limits (partner, window_start, requests)
         VALUES ($1, now() - interval '2 hours', 1)`,
        [partner],
      );
      // A renewal holds the row lock while it refreshes the window: the
      // cleanup's SKIP LOCKED candidates must step around it, and its expiry
      // recheck must refuse the row even if the lock is released mid-batch.
      const renewer = await pool.connect();
      try {
        await renewer.query('BEGIN');
        await renewer.query(
          `UPDATE partner_rate_limits SET window_start = now(), requests = 1
            WHERE partner = $1`,
          [partner],
        );
        await cleanupPartnerRateLimits();
        await renewer.query('COMMIT');
      } finally {
        await renewer.query('ROLLBACK').catch(() => undefined);
        renewer.release();
      }
      const row = await pool.query<{ window_start: Date }>(
        'SELECT window_start FROM partner_rate_limits WHERE partner = $1',
        [partner],
      );
      expect(row.rows[0]?.window_start.getTime()).toBeGreaterThan(Date.now() - 60_000);
      // Once the renewed window itself goes stale the bucket is collected.
      await pool.query(
        `UPDATE partner_rate_limits SET window_start = now() - interval '2 hours'
          WHERE partner = $1`,
        [partner],
      );
      await cleanupPartnerRateLimits();
      expect(
        (await pool.query('SELECT 1 FROM partner_rate_limits WHERE partner = $1', [partner]))
          .rowCount,
      ).toBe(0);
    } finally {
      await pool.query('DELETE FROM partner_rate_limits WHERE partner = $1', [partner]);
    }
  });

  it('stops at the per-invocation cap and drains the rest on the next run', async () => {
    const keys = ['a', 'b', 'c', 'd', 'e'].map((mark) => probe('oauth-token', mark));
    const remaining = async () =>
      (
        await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM partner_rate_limits WHERE partner = ANY($1::text[])',
          [keys],
        )
      ).rows[0]!.n;
    try {
      await cleanupPartnerRateLimits();
      await pool.query(
        `INSERT INTO partner_rate_limits (partner, window_start, requests)
         SELECT unnest($1::text[]), now() - interval '2 hours', 1`,
        [keys],
      );
      expect(await cleanupPartnerRateLimits(2)).toBe(2);
      expect(await remaining()).toBe(3);
      await cleanupPartnerRateLimits();
      expect(await remaining()).toBe(0);
    } finally {
      await pool.query('DELETE FROM partner_rate_limits WHERE partner = ANY($1::text[])', [keys]);
    }
  });

  it('collects stale buckets behind any number of fresh ones', async () => {
    const fresh = ['a', 'b', 'c', 'd'].map((mark) => probe('oauth-token', mark));
    const stale = probe('oauth-token', 'e');
    try {
      await pool.query(
        `INSERT INTO partner_rate_limits (partner, window_start, requests) VALUES
           ($1, now(), 1), ($2, now(), 1), ($3, now(), 1), ($4, now(), 1),
           ($5, now() - interval '2 hours', 1)`,
        [...fresh, stale],
      );
      // Fresh buckets never take a slot from the one-row budget.
      expect(await cleanupPartnerRateLimits(1)).toBe(1);
      const left = await pool.query<{ partner: string }>(
        'SELECT partner FROM partner_rate_limits WHERE partner = ANY($1::text[])',
        [[...fresh, stale]],
      );
      expect(left.rows.map((row) => row.partner).sort()).toEqual([...fresh].sort());
    } finally {
      await pool.query('DELETE FROM partner_rate_limits WHERE partner = ANY($1::text[])', [
        [...fresh, stale],
      ]);
    }
  });

  it('scans only the intended limiter namespaces', async () => {
    const decoys = [`oauth-token;stale-${suffix}`, `claim:stale-${suffix}`, `webhooks:${suffix}`];
    const owned = [probe('webhook', 'n'), probe('oauth-token', 'n')];
    try {
      await pool.query(
        `INSERT INTO partner_rate_limits (partner, window_start, requests)
         SELECT unnest($1::text[]), now() - interval '2 hours', 1`,
        [[...decoys, ...owned]],
      );
      await cleanupPartnerRateLimits();
      const remaining = await pool.query<{ partner: string }>(
        'SELECT partner FROM partner_rate_limits WHERE partner = ANY($1::text[])',
        [[...decoys, ...owned]],
      );
      expect(remaining.rows.map((row) => row.partner).sort()).toEqual([...decoys].sort());
    } finally {
      await pool.query('DELETE FROM partner_rate_limits WHERE partner = ANY($1::text[])', [
        [...decoys, ...owned],
      ]);
    }
  });

  it('skips a stale bucket whose row is locked', async () => {
    const partner = probe('oauth-token', 'l');
    try {
      await pool.query(
        `INSERT INTO partner_rate_limits (partner, window_start, requests)
         VALUES ($1, now() - interval '2 hours', 1)`,
        [partner],
      );
      const renewer = await pool.connect();
      try {
        await renewer.query('BEGIN');
        await renewer.query(
          'SELECT partner FROM partner_rate_limits WHERE partner = $1 FOR UPDATE',
          [partner],
        );
        await cleanupPartnerRateLimits();
        await renewer.query('COMMIT');
      } finally {
        await renewer.query('ROLLBACK').catch(() => undefined);
        renewer.release();
      }
      expect(
        (await pool.query('SELECT 1 FROM partner_rate_limits WHERE partner = $1', [partner]))
          .rowCount,
      ).toBe(1);
    } finally {
      await pool.query('DELETE FROM partner_rate_limits WHERE partner = $1', [partner]);
    }
  });

  it('answers rejected token requests without writing the limiter row', async () => {
    vi.stubEnv('OAUTH_TOKEN_REQUESTS_PER_MINUTE', '1');
    try {
      const ip = testIp(0xf3);
      const key = `oauth-token:${sha256hex(ip)}`;
      const grant = { grant_type: deviceTokenGrant, device_code: 'bogus-device-code' };
      const version = async () =>
        (
          await pool.query<{ xmin: string; requests: number }>(
            'SELECT xmin::text AS xmin, requests FROM partner_rate_limits WHERE partner = $1',
            [key],
          )
        ).rows[0];
      expect((await tokenPost(grant, ip)).status).toBe(400);
      expect((await tokenPost(grant, ip)).status).toBe(429);
      const capped = await version();
      expect(capped?.requests).toBe(2);
      // Further rejections are answered from a read: the tuple is not rewritten.
      expect((await tokenPost(grant, ip)).status).toBe(429);
      expect((await tokenPost(grant, ip)).status).toBe(429);
      expect(await version()).toEqual(capped);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
