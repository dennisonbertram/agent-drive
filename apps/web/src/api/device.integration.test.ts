import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateDeviceKeyPair,
  sealDriveKey,
  unsealDriveKey,
} from '../../../../packages/agent-drive/src/seal.ts';
import { handleApiRequest, handleConsoleApiRequest } from './handler';
import { cleanupDeviceAuthorizations } from './upload-cleanup';
import { generateUserCode, handleOAuthRequest, startDeviceAuthorization } from './device';
import { SLOT_VECTOR } from '../console/account-key.vectors';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const origin = 'http://localhost:3100';
process.env.AGENT_DRIVE_PUBLIC_URL = origin;
const suffix = randomUUID().replaceAll('-', '_');
const ownerUser = `device_owner_${suffix}`;
const otherUser = `device_other_${suffix}`;
const accountIds: string[] = [];
// A valid-shaped ECDH P-256 public key: 0x04 followed by 64 bytes, base64url without padding.
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');
const deviceTokenGrant = 'urn:ietf:params:oauth:grant-type:device_code';
let ownerAccountId = '';
let otherAccountId = '';
let driveId = '';
let otherDriveId = '';
let ipCounter = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (response: Response) => (await response.json()) as Record<string, any>;
const nextIp = () => `203.0.113.${(ipCounter += 1)}`;

function oauth(
  path: string,
  body: Record<string, unknown>,
  ip = nextIp(),
  form = false,
  bearer?: string,
) {
  return handleOAuthRequest(
    new Request(`${origin}/api/oauth/${path}`, {
      method: 'POST',
      headers: {
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'x-forwarded-for': ip,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: form
        ? new URLSearchParams(body as Record<string, string>).toString()
        : JSON.stringify(body),
    }),
  );
}

// The verification code for a public key: SHA-256(raw), first 8 bytes, four hex groups — the
// value a person would have typed on /connect. Sync reference for verificationCode().
const verify = (key = publicKey) =>
  createHash('sha256')
    .update(Buffer.from(key, 'base64url'))
    .digest('hex')
    .slice(0, 16)
    .replace(/(.{4})(?=.)/gu, '$1 ');

function consoleCall(userId: string, path: string, method = 'GET', body?: unknown) {
  const headers = new Headers();
  if (method !== 'GET') headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  // Every approve body must carry deviceVerification (docs/agent-login.md §15). Tests that care
  // about the field set it explicitly (including null for "missing"); the rest get the code the
  // test's public key would have produced.
  if (
    path.endsWith('/approve') &&
    body !== null &&
    typeof body === 'object' &&
    !('deviceVerification' in body)
  )
    body = { ...(body as Record<string, unknown>), deviceVerification: verify() };
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleConsoleApiRequest(new Request(`${origin}/api/console${path}`, init), userId);
}

async function start(extra: Record<string, unknown> = {}, ip = nextIp(), bearer?: string) {
  const response = await oauth(
    'device_authorization',
    { client_name: 'claude-code', machine: 'laptop', public_key: publicKey, ...extra },
    ip,
    false,
    bearer,
  );
  expect(response.status).toBe(200);
  return json(response);
}

const poll = (deviceCode: string) =>
  oauth('token', { grant_type: deviceTokenGrant, device_code: deviceCode });
const allowPoll = (deviceCode: string) =>
  pool.query(
    "UPDATE device_authorizations SET last_polled_at = now() - interval '1 minute' WHERE device_code_hash = $1",
    [createHash('sha256').update(deviceCode).digest('hex')],
  );

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  ownerAccountId = (await json(await consoleCall(ownerUser, '/session'))).account.id;
  otherAccountId = (await json(await consoleCall(otherUser, '/session'))).account.id;
  accountIds.push(ownerAccountId, otherAccountId);
  driveId = (
    await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
      ownerAccountId,
      'owner-drive',
    ])
  ).rows[0].id;
  otherDriveId = (
    await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
      otherAccountId,
      'other-drive',
    ])
  ).rows[0].id;
});

afterAll(async () => {
  await pool.query('DELETE FROM device_authorizations WHERE account_id = ANY($1::uuid[])', [
    accountIds,
  ]);
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  await pool.end();
});

// The suite runs off-Vercel, where x-forwarded-for is untrusted; the tests
// exercise the Vercel-ingress contract, so the runtime signal is stubbed.
beforeEach(() => {
  vi.stubEnv('VERCEL', '1');
});

describe('device authorization', () => {
  it('runs the full approve flow and issues the key exactly once', async () => {
    const started = await start();
    expect(started).toMatchObject({
      expires_in: 600,
      interval: 5,
      verification_uri: `${origin}/connect`,
    });
    expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(started.verification_uri_complete).toBe(`${origin}/connect?code=${started.user_code}`);
    const stored = await pool.query(
      'SELECT device_code_hash FROM device_authorizations WHERE user_code = $1 ORDER BY created_at DESC',
      [started.user_code],
    );
    expect(stored.rows[0].device_code_hash).toBe(
      createHash('sha256').update(started.device_code).digest('hex'),
    );

    const pending = await poll(started.device_code);
    expect(pending.status).toBe(400);
    expect((await json(pending)).error).toBe('authorization_pending');
    const fast = await poll(started.device_code);
    expect(fast.status).toBe(400);
    expect((await json(fast)).error).toBe('slow_down');
    expect(
      (
        await pool.query(
          'SELECT interval_seconds FROM device_authorizations WHERE user_code = $1',
          [started.user_code],
        )
      ).rows[0].interval_seconds,
    ).toBe(10);

    const info = await json(await consoleCall(ownerUser, `/device/${started.user_code}`));
    expect(info).toMatchObject({
      user_code: started.user_code,
      client_name: 'claude-code',
      machine: 'laptop',
      public_key: publicKey,
    });

    const sealed = { [driveId]: { ...SLOT_VECTOR.sealed } };
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read', 'write'],
      sealedDriveKeys: sealed,
    });
    expect(approve.status).toBe(200);
    expect(await json(approve)).toMatchObject({ status: 'approved' });

    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(200);
    const token = await json(issued);
    expect(token).toMatchObject({
      token_type: 'Bearer',
      scope: 'read write',
      api_url: `${origin}/api`,
      account_id: ownerAccountId,
      agent_name: 'claude-code',
      drive_ids: [driveId],
      new_drive_id: null,
      sealed_drive_keys: sealed,
    });
    expect(token.access_token).toMatch(/^adk_/);
    const keyRow = await pool.query(
      'SELECT label, scopes, drive_ids FROM api_keys WHERE id = (SELECT api_key_id FROM device_authorizations WHERE user_code = $1)',
      [started.user_code],
    );
    expect(keyRow.rows[0]).toMatchObject({
      label: 'claude-code on laptop',
      scopes: ['read', 'write'],
      drive_ids: [driveId],
    });

    const whoami = await handleApiRequest(
      new Request(`${origin}/api/v1/whoami`, {
        headers: { authorization: `Bearer ${token.access_token}` },
      }),
    );
    expect(whoami.status).toBe(200);
    expect(await json(whoami)).toMatchObject({
      accountId: ownerAccountId,
      agentId: token.agent_id,
      scopes: ['read', 'write'],
      driveIds: [driveId],
    });

    await allowPoll(started.device_code);
    const again = await poll(started.device_code);
    expect(again.status).toBe(400);
    expect((await json(again)).error).toBe('invalid_grant');
    const info2 = await consoleCall(ownerUser, `/device/${started.user_code}`);
    expect(info2.status).toBe(404);
  });

  it('issues one key when two polls race', async () => {
    const started = await start({ client_name: `race-${suffix}` });
    await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
    });
    await allowPoll(started.device_code);
    const results = await Promise.all([poll(started.device_code), poll(started.device_code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const count = await pool.query(
      'SELECT count(*)::int AS n FROM api_keys WHERE agent_id = (SELECT agent_id FROM device_authorizations WHERE user_code = $1)',
      [started.user_code],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('accepts form-encoded bodies and rejects bad input and grant types', async () => {
    const form = await oauth(
      'device_authorization',
      { client_name: 'form-agent', public_key: publicKey },
      nextIp(),
      true,
    );
    expect(form.status).toBe(200);
    expect(form.headers.get('cache-control')).toBe('no-store');
    for (const body of [
      { client_name: '', public_key: publicKey },
      { client_name: 'x'.repeat(65), public_key: publicKey },
      { client_name: 'ok', public_key: 'not-a-key' },
      { client_name: 'ok' },
      { client_name: 'ok', public_key: publicKey, machine: 'm'.repeat(129) },
    ]) {
      const bad = await oauth('device_authorization', body);
      expect(bad.status).toBe(400);
      expect((await json(bad)).error).toBe('invalid_request');
    }
    const grant = await oauth('token', { grant_type: 'password', device_code: 'x' });
    expect((await json(grant)).error).toBe('unsupported_grant_type');
    const unknown = await poll('does-not-exist');
    expect((await json(unknown)).error).toBe('invalid_grant');
  });

  it('rejects reserved and disguised client names but accepts a normal one', async () => {
    for (const client_name of ['__console__', ' __x', 'a\u202eb', 'a\u200bb', '   ']) {
      const bad = await oauth('device_authorization', { client_name, public_key: publicKey });
      expect(bad.status).toBe(400);
      const body = await json(bad);
      expect(body.error).toBe('invalid_request');
      // RFC 6749 section 5.2 excludes double quotes and backslashes.
      expect(body.error_description).toMatch(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/);
    }
    for (const client_name of ['a__b agent', 'Build \u{1F469}\u200D\u{1F4BB}'])
      expect(
        (await oauth('device_authorization', { client_name, public_key: publicKey })).status,
      ).toBe(200);
  });

  it('refuses to approve an old pending request with a reserved name', async () => {
    for (const name of ['__console__', ' __other']) {
      const started = await start({ client_name: `legacy-${suffix}` });
      await pool.query('UPDATE device_authorizations SET client_name = $1 WHERE user_code = $2', [
        name,
        started.user_code,
      ]);
      const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
        driveIds: [driveId],
        scopes: ['read', 'write'],
      });
      expect(approve.status).toBe(400);
      expect((await json(approve)).error.message).toContain('reserved');
      const row = await pool.query(
        'SELECT status FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      );
      expect(row.rows[0].status).toBe('pending');
    }
  });

  it('never issues a key for the console agent, by id or from an earlier approval', async () => {
    const started = await start({ client_name: `console-key-${suffix}` });
    const consoleAgent = (
      await pool.query(
        `INSERT INTO agents (account_id, name)
         SELECT account_id, '__console__' FROM drives WHERE id = $1
         ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [driveId],
      )
    ).rows[0].id as string;
    const keys = async () =>
      (
        await pool.query('SELECT count(*)::int AS n FROM api_keys WHERE agent_id = $1', [
          consoleAgent,
        ])
      ).rows[0].n as number;
    const before = await keys();
    const grant = { driveIds: [driveId], scopes: ['read'] };
    const path = `/device/${started.user_code}/approve`;
    const byId = await consoleCall(ownerUser, path, 'POST', { ...grant, agentId: consoleAgent });
    expect(byId.status).toBe(400);
    expect((await json(byId)).error.message).toContain('reserved');
    // The state an approval made before this rule would have left behind.
    expect((await consoleCall(ownerUser, path, 'POST', grant)).status).toBe(200);
    await pool.query('UPDATE device_authorizations SET agent_id = $1 WHERE user_code = $2', [
      consoleAgent,
      started.user_code,
    ]);
    await allowPoll(started.device_code);
    const exchanged = await poll(started.device_code);
    expect((await json(exchanged)).error).toBe('access_denied');
    expect(await keys()).toBe(before);
    // Later tests share this account's budget of device calls.
    await pool.query('DELETE FROM device_console_limits WHERE account_id = $1', [ownerAccountId]);
  });

  it('reports access_denied after a deny', async () => {
    const started = await start();
    const denied = await consoleCall(ownerUser, `/device/${started.user_code}/deny`, 'POST', {});
    expect(denied.status).toBe(200);
    expect(await json(denied)).toEqual({ status: 'denied' });
    await allowPoll(started.device_code);
    expect((await json(await poll(started.device_code))).error).toBe('access_denied');
  });

  it('reports existing_agent_name and account_has_drives for the approval warnings', async () => {
    const freshUser = `device_fresh_${randomUUID()}`;
    const freshAccount = (await json(await consoleCall(freshUser, '/session'))).account.id;
    accountIds.push(freshAccount);
    const name = `flag-${suffix}`;
    // No drives, no agent under the name: both flags false.
    const first = await start({ client_name: name });
    const bare = await json(await consoleCall(freshUser, `/device/${first.user_code}`));
    expect(bare).toMatchObject({
      creates_drive: true,
      existing_agent_name: false,
      account_has_drives: false,
    });
    // A drive and a same-named agent: both flags true.
    await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2)', [
      freshAccount,
      'flag-drive',
    ]);
    await pool.query('INSERT INTO agents (account_id,name) VALUES ($1,$2)', [freshAccount, name]);
    const second = await start({ client_name: name });
    const flagged = await json(await consoleCall(freshUser, `/device/${second.user_code}`));
    expect(flagged).toMatchObject({
      creates_drive: true,
      existing_agent_name: true,
      account_has_drives: true,
    });
  });

  it('reports expired_token and refuses to approve expired requests', async () => {
    const started = await start();
    await pool.query(
      "UPDATE device_authorizations SET expires_at = now() - interval '1 second' WHERE user_code = $1",
      [started.user_code],
    );
    expect((await consoleCall(ownerUser, `/device/${started.user_code}`)).status).toBe(404);
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
    });
    expect(approve.status).toBe(404);
    expect((await json(await poll(started.device_code))).error).toBe('expired_token');

    const approved = await start();
    await consoleCall(ownerUser, `/device/${approved.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
    });
    await pool.query(
      "UPDATE device_authorizations SET expires_at = now() - interval '1 second', last_polled_at = NULL WHERE user_code = $1",
      [approved.user_code],
    );
    expect((await json(await poll(approved.device_code))).error).toBe('expired_token');
  });

  it('validates approval input', async () => {
    const started = await start();
    const path = `/device/${started.user_code}/approve`;
    const manage = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: ['read', 'manage'],
    });
    expect(manage.status).toBe(400);
    const noScopes = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: [],
    });
    expect(noScopes.status).toBe(400);
    const foreign = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [otherDriveId],
      scopes: ['read'],
    });
    expect(foreign.status).toBe(404);
    const strayKeys = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      sealedDriveKeys: { [randomUUID()]: { epk: 'a', iv: 'b', ct: 'c' } },
    });
    expect(strayKeys.status).toBe(400);
    for (const writePaths of [
      ['/'],
      ['inbox'],
      ['/a/'],
      'x',
      Array.from({ length: 17 }, (_, i) => `/p${i}`),
    ]) {
      const bad = await consoleCall(ownerUser, path, 'POST', {
        driveIds: [driveId],
        scopes: ['read'],
        writePaths,
      });
      expect(bad.status).toBe(400);
    }
    const row = await pool.query('SELECT status FROM device_authorizations WHERE user_code = $1', [
      started.user_code,
    ]);
    expect(row.rows[0].status).toBe('pending');
  });

  it('carries writePaths from approval to the issued key', async () => {
    const started = await start({ client_name: `paths-agent-${suffix}` });
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read', 'write'],
      writePaths: ['/inbox/x', '/inbox/x'],
    });
    expect(approve.status).toBe(200);
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token.write_paths).toEqual(['/inbox/x']);
    const stored = await pool.query('SELECT write_paths FROM api_keys WHERE token_hash = $1', [
      createHash('sha256').update(token.access_token).digest('hex'),
    ]);
    expect(stored.rows[0].write_paths).toEqual(['/inbox/x']);
  });

  it('creates a new drive and returns new_drive_id', async () => {
    const started = await start({ client_name: `new-drive-agent-${suffix}` });
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      newDriveName: `agent-drive-${suffix}`,
      scopes: ['read', 'write', 'delete', 'share'],
    });
    expect(approve.status).toBe(200);
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token.new_drive_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(token.drive_ids).toEqual([token.new_drive_id]);
    const drive = await pool.query('SELECT account_id, name FROM drives WHERE id = $1', [
      token.new_drive_id,
    ]);
    expect(drive.rows[0]).toEqual({ account_id: ownerAccountId, name: `agent-drive-${suffix}` });
  });

  it('keeps one console account from deciding on another, and audits without an actor', async () => {
    const started = await start();
    const unauth = await handleConsoleApiRequest(
      new Request(`${origin}/api/console/device/${started.user_code}`),
      null,
    );
    expect(unauth.status).toBe(401);
    const approve = await consoleCall(otherUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
    });
    expect(approve.status).toBe(404);
    await consoleCall(otherUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [otherDriveId],
      scopes: ['read'],
    });
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token.account_id).toBe(otherAccountId);

    const audit = await pool.query(
      `SELECT action, api_key_id, user_id FROM audit_events
        WHERE action IN ('device.authorize','device.token') AND api_key_id IS NULL AND user_id IS NULL`,
    );
    expect(audit.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['device.authorize', 'device.token']),
    );
    const consoleAudit = await pool.query(
      "SELECT DISTINCT action FROM audit_events WHERE account_id = $1 AND action LIKE 'console.device.%'",
      [ownerAccountId],
    );
    expect(consoleAudit.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'console.device.read',
        'console.device.approve',
        'console.device.deny',
      ]),
    );
  });

  async function approveFor(user: string, drive: string) {
    const started = await start({ client_name: `agent-${randomUUID()}` });
    const approve = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [drive],
      scopes: ['read'],
    });
    expect(approve.status).toBe(200);
    const agentId = (
      await pool.query('SELECT agent_id FROM device_authorizations WHERE user_code = $1', [
        started.user_code,
      ])
    ).rows[0].agent_id as string;
    return { started, agentId };
  }
  const liveKeys = async (agentId: string) =>
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM api_keys WHERE agent_id = $1 AND revoked_at IS NULL',
        [agentId],
      )
    ).rows[0].n as number;

  it('denies an approved request when the agent is revoked before redemption', async () => {
    const { started, agentId } = await approveFor(ownerUser, driveId);
    const revoked = await consoleCall(ownerUser, `/agents/${agentId}/revoke`, 'POST');
    expect(revoked.status).toBe(200);
    await allowPoll(started.device_code);
    const result = await poll(started.device_code);
    expect(result.status).toBe(400);
    expect((await json(result)).error).toBe('access_denied');
    expect(await liveKeys(agentId)).toBe(0);
    const total = await pool.query('SELECT count(*)::int AS n FROM api_keys WHERE agent_id = $1', [
      agentId,
    ]);
    expect(total.rows[0].n).toBe(0);
  });

  it('never yields a working key when revoke and redeem race', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { started, agentId } = await approveFor(ownerUser, driveId);
      await allowPoll(started.device_code);
      const [revoked, redeemed] = await Promise.all([
        consoleCall(ownerUser, `/agents/${agentId}/revoke`, 'POST'),
        poll(started.device_code),
      ]);
      expect(revoked.status).toBe(200);
      expect([200, 400]).toContain(redeemed.status);
      expect(await liveKeys(agentId)).toBe(0);
    }
  });

  it('limits failed console lookups per account and bounds total attempts', async () => {
    const user = `device_limit_${suffix}`;
    const session = await json(await consoleCall(user, '/session'));
    accountIds.push(session.account.id);
    for (let i = 0; i < 10; i += 1) {
      const miss = await consoleCall(user, '/device/BBBB-CCCC');
      expect(miss.status).toBe(404);
    }
    const limited = await consoleCall(user, '/device/BBBB-CCCC');
    expect(limited.status).toBe(429);
    expect((await json(limited)).error.code).toBe('rate_limited');
    // A real pending code is also refused while the window is exhausted.
    const started = await start();
    const real = await consoleCall(user, `/device/${started.user_code}`);
    expect(real.status).toBe(429);
    const approve = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
    });
    expect(approve.status).toBe(429);
    // Other accounts are unaffected, and the window passing restores access.
    expect((await consoleCall(ownerUser, `/device/${started.user_code}`)).status).toBe(200);
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '11 minutes' WHERE account_id = $1",
      [session.account.id],
    );
    expect((await consoleCall(user, `/device/${started.user_code}`)).status).toBe(200);
    // Successful lookups still count toward the 30 per window total.
    for (let i = 0; i < 29; i += 1)
      expect((await consoleCall(user, `/device/${started.user_code}`)).status).toBe(200);
    expect((await consoleCall(user, `/device/${started.user_code}`)).status).toBe(429);
  });

  it('commits the key and its audit row together, so a failed audit can be retried', async () => {
    const { started } = await approveFor(ownerUser, driveId);
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_fail_token_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit unavailable'; END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_fail_token_audit BEFORE INSERT ON audit_events
      FOR EACH ROW WHEN (NEW.action = 'device.token' AND NEW.outcome = 'success')
      EXECUTE FUNCTION test_fail_token_audit()`);
    try {
      await allowPoll(started.device_code);
      const failed = await poll(started.device_code);
      expect(failed.status).toBe(500);
    } finally {
      await pool.query('DROP TRIGGER test_fail_token_audit ON audit_events');
      await pool.query('DROP FUNCTION test_fail_token_audit()');
    }
    const row = await pool.query(
      'SELECT status, api_key_id FROM device_authorizations WHERE user_code = $1',
      [started.user_code],
    );
    expect(row.rows[0]).toMatchObject({ status: 'approved', api_key_id: null });
    await allowPoll(started.device_code);
    const retry = await poll(started.device_code);
    expect(retry.status).toBe(200);
    expect((await json(retry)).access_token).toMatch(/^adk_/);
  });

  it('rate limits starts per IP', async () => {
    const ip = '198.51.100.77';
    await pool.query('DELETE FROM device_authorizations WHERE ip_hash = $1', [
      createHash('sha256').update(ip).digest('hex'),
    ]);
    for (let i = 0; i < 20; i += 1) await start({}, ip);
    const limited = await oauth(
      'device_authorization',
      { client_name: 'x', public_key: publicKey },
      ip,
    );
    expect(limited.status).toBe(429);
    expect(await json(limited)).toEqual({ error: 'slow_down' });
  });

  it('retries user code generation on collision', async () => {
    await pool.query("DELETE FROM device_authorizations WHERE user_code = 'BCDF-GHJK'");
    const first = await start();
    const codes = [first.user_code as string, first.user_code as string, 'BCDF-GHJK'];
    const created = await startDeviceAuthorization(
      { clientName: 'collide', machine: null, publicKey },
      { ip: nextIp(), origin },
      () => codes.shift()!,
    );
    expect(created.user_code).toBe('BCDF-GHJK');
    expect(codes).toEqual([]);
    await pool.query("DELETE FROM device_authorizations WHERE user_code = 'BCDF-GHJK'");
  });

  it('cleanup deletes rows older than 24 hours only', async () => {
    const old = await start();
    const recent = await start();
    await pool.query(
      "UPDATE device_authorizations SET created_at = now() - interval '25 hours' WHERE user_code = $1",
      [old.user_code],
    );
    await cleanupDeviceAuthorizations();
    const rows = await pool.query(
      'SELECT user_code FROM device_authorizations WHERE user_code = ANY($1::text[])',
      [[old.user_code, recent.user_code]],
    );
    expect(rows.rows.map((r) => r.user_code)).toEqual([recent.user_code]);
  });
});

describe('one-click connect (contract v2)', () => {
  // Each test gets its own account: the free plan allows only 3 drives.
  let user = ownerUser;
  let account = ownerAccountId;
  let drive = driveId;
  beforeEach(async () => {
    user = `device_v2_${randomUUID()}`;
    account = (await json(await consoleCall(user, '/session'))).account.id;
    accountIds.push(account);
    drive = (
      await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
        account,
        'owner-drive',
      ])
    ).rows[0].id;
  });
  const approveEmpty = (code: string) => consoleCall(user, `/device/${code}/approve`, 'POST', {});
  async function login(extra: Record<string, unknown>, bearer?: string) {
    const started = await start(extra, nextIp(), bearer);
    expect((await approveEmpty(started.user_code)).status).toBe(200);
    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(200);
    return { started, token: await json(issued) };
  }

  const whoami = (key: string) =>
    handleApiRequest(
      new Request(`${origin}/api/v1/whoami`, { headers: { authorization: `Bearer ${key}` } }),
    );

  it('reconnects only drives the previous key holds, and GET lists them', async () => {
    const name = `known-${suffix}`;
    const first = (await login({ client_name: name })).token;
    const held = first.drive_ids[0];
    const started = await start(
      { client_name: name, known_drive_ids: [held, held, drive] },
      nextIp(),
      first.access_token,
    );
    const info = await json(await consoleCall(user, `/device/${started.user_code}`));
    expect(info.drives).toEqual([{ id: held, name }]);
    expect(info.creates_drive).toBe(false);
    expect((await approveEmpty(started.user_code)).status).toBe(200);
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token).toMatchObject({ drive_ids: [held], new_drive_id: null });
    expect(token.scope).toBe('read write delete share');
    expect((await whoami(first.access_token)).status).toBe(401);
    expect((await whoami(token.access_token)).status).toBe(200);
  });

  it("an empty-body reconnect keeps the previous key's scopes and write paths", async () => {
    const name = `limited-${suffix}`;
    const first = await start({ client_name: name }, nextIp());
    const explicit = await consoleCall(user, `/device/${first.user_code}/approve`, 'POST', {
      newDriveName: `limited-drive-${suffix}`,
      scopes: ['read'],
      writePaths: ['/inbox/x'],
    });
    expect(explicit.status).toBe(200);
    await allowPoll(first.device_code);
    const original = await json(await poll(first.device_code));
    expect(original.write_paths).toEqual(['/inbox/x']);
    const held = original.drive_ids[0];
    const again = await start(
      { client_name: name, known_drive_ids: [held] },
      nextIp(),
      original.access_token,
    );
    const info = await json(await consoleCall(user, `/device/${again.user_code}`));
    expect(info).toMatchObject({ scopes: ['read'], write_paths: ['/inbox/x'] });
    expect((await approveEmpty(again.user_code)).status).toBe(200);
    await allowPoll(again.device_code);
    const token = await json(await poll(again.device_code));
    expect(token).toMatchObject({ drive_ids: [held], scope: 'read', write_paths: ['/inbox/x'] });
    expect((await whoami(original.access_token)).status).toBe(401);
    const me = await json(await whoami(token.access_token));
    expect(me).toMatchObject({ scopes: ['read'], writePaths: ['/inbox/x'] });
  });

  it('never carries manage from the previous key into a reconnect', async () => {
    const name = `mgr-${suffix}`;
    const { token: first } = await login({ client_name: name });
    const held = first.drive_ids[0];
    // The console can mint a manage-scoped key for this agent (docs/agent-login.md section 2:
    // device-issued scopes are a subset of read, write, delete, share — never manage).
    const manageToken = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
       VALUES ($1, $2, 'console manage', $3, $4::uuid[], ARRAY['manage', 'read']::text[])`,
      [account, first.agent_id, createHash('sha256').update(manageToken).digest('hex'), [held]],
    );
    const again = await start(
      { client_name: name, known_drive_ids: [held] },
      nextIp(),
      manageToken,
    );
    const info = await json(await consoleCall(user, `/device/${again.user_code}`));
    expect(info.scopes).toEqual(['read']);
    expect((await approveEmpty(again.user_code)).status).toBe(200);
    await allowPoll(again.device_code);
    const token = await json(await poll(again.device_code));
    expect(token.scope).toBe('read');
    const stored = await pool.query(
      'SELECT scopes FROM api_keys WHERE id = (SELECT api_key_id FROM device_authorizations WHERE user_code = $1)',
      [again.user_code],
    );
    expect(stored.rows[0].scopes).toEqual(['read']);
    expect((await json(await whoami(token.access_token))).scopes).toEqual(['read']);
  });

  it('a restricted key that reconnects with no known drives keeps its scopes and write paths', async () => {
    const name = `lost-${suffix}`;
    const first = await start({ client_name: name }, nextIp());
    expect(
      (
        await consoleCall(user, `/device/${first.user_code}/approve`, 'POST', {
          newDriveName: `lost-drive-${suffix}`,
          scopes: ['read'],
          writePaths: ['/inbox/x'],
        })
      ).status,
    ).toBe(200);
    await allowPoll(first.device_code);
    const original = await json(await poll(first.device_code));
    const again = await start(
      { client_name: name, known_drive_ids: [] },
      nextIp(),
      original.access_token,
    );
    const info = await json(await consoleCall(user, `/device/${again.user_code}`));
    expect(info).toMatchObject({
      creates_drive: true,
      scopes: ['read'],
      write_paths: ['/inbox/x'],
    });
    expect((await approveEmpty(again.user_code)).status).toBe(200);
    await allowPoll(again.device_code);
    const token = await json(await poll(again.device_code));
    expect(token.new_drive_id).toBeTruthy();
    expect(token).toMatchObject({ scope: 'read', write_paths: ['/inbox/x'] });
  });

  it('ignores known_drive_ids without proof, so a known id grants nothing', async () => {
    const started = await start({ client_name: `attack-${suffix}`, known_drive_ids: [drive] });
    const info = await json(await consoleCall(user, `/device/${started.user_code}`));
    expect(info).toMatchObject({ drives: [], creates_drive: true });
    expect((await approveEmpty(started.user_code)).status).toBe(200);
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token.drive_ids).not.toContain(drive);
    expect(token.new_drive_id).toBeTruthy();
    const stored = await pool.query(
      'SELECT previous_api_key_id FROM device_authorizations WHERE user_code = $1',
      [started.user_code],
    );
    expect(stored.rows[0].previous_api_key_id).toBeNull();
  });

  it('lists held drives for an agent with no previous key, and approves them without sealing', async () => {
    const held = (await login({ client_name: `holder-${suffix}` })).token.drive_ids[0];
    const unknown = randomUUID();
    // A recovery-file agent: it names the drive keys it holds but has no API key to prove them.
    const started = await start({
      client_name: `restored-${suffix}`,
      known_drive_ids: [held, unknown],
    });
    const info = await json(await consoleCall(user, `/device/${started.user_code}`));
    expect(info).toMatchObject({
      drives: [],
      creates_drive: true,
      held_drives: [{ id: held, name: `holder-${suffix}` }],
    });
    const approved = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [held],
      scopes: ['read', 'write', 'delete', 'share'],
      writePaths: [],
      offerRevision: 0,
    });
    expect(approved.status).toBe(200);
    // The receipt describes what was committed.
    expect(await json(approved)).toEqual({
      status: 'approved',
      drives: [{ id: held, name: `holder-${suffix}` }],
      scopes: ['read', 'write', 'delete', 'share'],
      write_paths: [],
      created_drive: null,
    });
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token).toMatchObject({ drive_ids: [held], new_drive_id: null, sealed_drive_keys: {} });
    const count = await pool.query('SELECT count(*)::int AS n FROM drives WHERE account_id = $1', [
      account,
    ]);
    expect(count.rows[0].n).toBe(2);
  });

  it('reports no held drives when the previous key reconnects them, and names a created drive in the receipt', async () => {
    const name = `receipt-${suffix}`;
    const first = (await login({ client_name: name })).token;
    const again = await start(
      { client_name: name, known_drive_ids: [first.drive_ids[0]] },
      nextIp(),
      first.access_token,
    );
    const info = await json(await consoleCall(user, `/device/${again.user_code}`));
    expect(info.held_drives).toEqual([]);
    const fresh = await start({ client_name: `fresh-${suffix}` });
    const receipt = await json(await approveEmpty(fresh.user_code));
    expect(receipt.created_drive).toBe(`fresh-${suffix}`);
    expect(receipt.drives).toHaveLength(1);
  });

  it('ignores invalid and revoked bearers, and keys of another agent or account', async () => {
    await pool.query('DELETE FROM drives WHERE id = $1', [drive]); // free-plan drive quota
    const victim = (await login({ client_name: `victim-${suffix}` })).token;
    const held = victim.drive_ids[0];
    // Another agent in the same account.
    const sameAccountOtherAgent = victim.access_token;
    // Another account's key.
    const otherUserId = `device_v2_${randomUUID()}`;
    const otherAcct = (await json(await consoleCall(otherUserId, '/session'))).account.id;
    accountIds.push(otherAcct);
    const outsiderKey = `adk_${randomUUID().replaceAll('-', '')}`;
    const outsiderDrive = (
      await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
        otherAcct,
        'outsider',
      ])
    ).rows[0].id;
    const outsiderAgent = (
      await pool.query('INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id', [
        otherAcct,
        `attacker-${suffix}`,
      ])
    ).rows[0].id;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
       VALUES ($1,$2,'x',$3,$4::uuid[],ARRAY['read'])`,
      [
        otherAcct,
        outsiderAgent,
        createHash('sha256').update(outsiderKey).digest('hex'),
        [outsiderDrive],
      ],
    );
    const revokedKey = (await login({ client_name: `gone-${suffix}` })).token;
    await pool.query('DELETE FROM drives WHERE id = $1', [revokedKey.drive_ids[0]]);
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE token_hash = $1', [
      createHash('sha256').update(revokedKey.access_token).digest('hex'),
    ]);
    for (const [bearer, ids] of [
      [sameAccountOtherAgent, [held]], // key belongs to agent "victim", request is "attacker"
      [outsiderKey, [held, outsiderDrive]],
      [revokedKey.access_token, revokedKey.drive_ids],
      ['adk_not_a_real_key', [held]],
    ] as const) {
      const started = await start(
        { client_name: `attacker-${suffix}`, known_drive_ids: [...ids] },
        nextIp(),
        bearer,
      );
      const info = await json(await consoleCall(user, `/device/${started.user_code}`));
      expect(info).toMatchObject({ drives: [], creates_drive: true });
      expect((await approveEmpty(started.user_code)).status).toBe(200);
      await allowPoll(started.device_code);
      const token = await json(await poll(started.device_code));
      expect(token.drive_ids).toEqual([token.new_drive_id]);
      await pool.query('DELETE FROM drives WHERE id = $1', [token.new_drive_id]);
    }
    expect((await whoami(victim.access_token)).status).toBe(200);
    expect((await whoami(revokedKey.access_token)).status).toBe(401);
  });

  it('filters unknown, foreign, and deleting known ids, then creates a named drive', async () => {
    const deleting = (
      await pool.query(
        'INSERT INTO drives (account_id,name,deleting_at) VALUES ($1,$2,now()) RETURNING id',
        [account, `deleting-${suffix}`],
      )
    ).rows[0].id;
    const name = `fresh-${suffix}`;
    const started = await start({
      client_name: name,
      known_drive_ids: [randomUUID(), otherDriveId, deleting],
    });
    const info = await json(await consoleCall(user, `/device/${started.user_code}`));
    expect(info).toMatchObject({ drives: [], creates_drive: true });
    expect((await approveEmpty(started.user_code)).status).toBe(200);
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token.new_drive_id).toBeTruthy();
    expect(token.drive_ids).toEqual([token.new_drive_id]);
    const drive = await pool.query('SELECT name FROM drives WHERE id = $1', [token.new_drive_id]);
    expect(drive.rows[0].name).toBe(name);
  });

  it('resolves drive name collisions with (machine), then a counter', async () => {
    const name = `collide-${suffix}`;
    const names: string[] = [];
    await pool.query('DELETE FROM drives WHERE id = $1', [drive]);
    for (let i = 0; i < 3; i += 1) {
      const { token } = await login({ client_name: name, machine: 'box' });
      names.push(
        (await pool.query('SELECT name FROM drives WHERE id = $1', [token.new_drive_id])).rows[0]
          .name,
      );
    }
    expect(names).toEqual([name, `${name} (box)`, `${name} 2`]);
  });

  it('applies the four default scopes and an empty body is accepted', async () => {
    const { token } = await login({ client_name: `defaults-${suffix}` });
    expect(token.scope).toBe('read write delete share');
  });

  it('grants delegate only on explicit choice and keeps it out of the defaults', async () => {
    const chosen = await start({ client_name: `del-${suffix}` }, nextIp());
    expect(
      (await consoleCall(user, `/device/${chosen.user_code}/approve`, 'POST', { delegate: true }))
        .status,
    ).toBe(200);
    await allowPoll(chosen.device_code);
    const first = await json(await poll(chosen.device_code));
    expect(first.scope).toBe('read write delete share delegate');
    expect((await json(await whoami(first.access_token))).scopes).toContain('delegate');
    // delegate is never inherited: every approval needs an explicit tick.
    const held = first.drive_ids[0];
    const reconnect = async (key: string, body: Record<string, unknown>) => {
      const again = await start(
        { client_name: `del-${suffix}`, known_drive_ids: [held] },
        nextIp(),
        key,
      );
      expect(
        (await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', body)).status,
      ).toBe(200);
      await allowPoll(again.device_code);
      return json(await poll(again.device_code));
    };
    const unticked = await reconnect(first.access_token, {});
    expect(unticked.scope).toBe('read write delete share');
    const ticked = await reconnect(unticked.access_token, { delegate: true });
    expect(ticked.scope).toBe('read write delete share delegate');
    const falsy = await reconnect(ticked.access_token, { delegate: false });
    expect(falsy.scope).toBe('read write delete share');
    // Reconnect of a read-only key with delegate ticked: previous scopes plus delegate.
    const ro = await start({ client_name: `ro-${suffix}` }, nextIp());
    await consoleCall(user, `/device/${ro.user_code}/approve`, 'POST', {
      newDriveName: `ro-drive-${suffix}`,
      scopes: ['read'],
    });
    await allowPoll(ro.device_code);
    const roKey = await json(await poll(ro.device_code));
    const back = await start(
      { client_name: `ro-${suffix}`, known_drive_ids: roKey.drive_ids },
      nextIp(),
      roKey.access_token,
    );
    expect(
      (await consoleCall(user, `/device/${back.user_code}/approve`, 'POST', { delegate: true }))
        .status,
    ).toBe(200);
    await allowPoll(back.device_code);
    const backKey = await json(await poll(back.device_code));
    expect(backKey.scope).toBe('read delegate');
    // delegate next to explicit fields is an explicit body and still needs scopes.
    const explicit = await start({ client_name: `ex-${suffix}` }, nextIp());
    const rejected = await consoleCall(user, `/device/${explicit.user_code}/approve`, 'POST', {
      delegate: true,
      driveIds: [drive],
    });
    expect(rejected.status).toBe(400);
    // Wrong types and unknown keys are not defaults.
    const bad = await consoleCall(user, `/device/${explicit.user_code}/approve`, 'POST', {
      delegate: 'yes',
    });
    expect(bad.status).toBe(400);
  });

  it('revokes exactly the proven previous key, not same-label or same-name keys', async () => {
    const name = `repeat-${suffix}`;
    await pool.query('DELETE FROM drives WHERE id = $1', [drive]); // free-plan drive quota
    const first = (await login({ client_name: name, machine: 'a' })).token;
    // Same name and hostname on a second machine, and a manual key with the same label.
    const twin = (await login({ client_name: name, machine: 'a' })).token;
    expect((await whoami(first.access_token)).status).toBe(200);
    const manual = `adk_${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
       VALUES ($1,$2,$3,$4,$5::uuid[],ARRAY['read'])`,
      [
        account,
        first.agent_id,
        `${name} on a`,
        createHash('sha256').update(manual).digest('hex'),
        [],
      ],
    );
    const second = (await login({ client_name: name, machine: 'a' }, first.access_token)).token;
    expect((await whoami(first.access_token)).status).toBe(401);
    expect((await whoami(twin.access_token)).status).toBe(200);
    expect((await whoami(manual)).status).toBe(200);
    expect((await whoami(second.access_token)).status).toBe(200);
  });

  it('denies a reconnect whose previous key was revoked after approval', async () => {
    const name = `revoked-${suffix}`;
    const first = (await login({ client_name: name })).token;
    const started = await start(
      { client_name: name, known_drive_ids: first.drive_ids },
      nextIp(),
      first.access_token,
    );
    expect((await approveEmpty(started.user_code)).status).toBe(200);
    const previousId = (
      await pool.query(
        'SELECT previous_api_key_id AS id FROM device_authorizations WHERE user_code=$1',
        [started.user_code],
      )
    ).rows[0].id;
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [previousId]);
    const before = (
      await pool.query('SELECT count(*)::int AS n FROM api_keys WHERE account_id=$1', [account])
    ).rows[0].n;
    await allowPoll(started.device_code);
    const result = await poll(started.device_code);
    expect(result.status).toBe(400);
    expect(await json(result)).toMatchObject({
      error: 'access_denied',
      error_description: 'The previous key was revoked; run agent-drive login again.',
    });
    const after = (
      await pool.query('SELECT count(*)::int AS n FROM api_keys WHERE account_id=$1', [account])
    ).rows[0].n;
    expect(after).toBe(before);
  });

  // The page showed a read-only reconnect; revoking the previous key before the approval must
  // not turn it into a new drive with the default scopes.
  async function staleReconnect() {
    const name = `stale-${suffix}`;
    const first = await start({ client_name: name }, nextIp());
    expect(
      (
        await consoleCall(user, `/device/${first.user_code}/approve`, 'POST', {
          newDriveName: `stale-drive-${suffix}`,
          scopes: ['read'],
          writePaths: ['/inbox/x'],
        })
      ).status,
    ).toBe(200);
    await allowPoll(first.device_code);
    const original = await json(await poll(first.device_code));
    const held = original.drive_ids[0];
    const again = await start(
      { client_name: name, known_drive_ids: [held] },
      nextIp(),
      original.access_token,
    );
    const info = await json(await consoleCall(user, `/device/${again.user_code}`));
    expect(info).toMatchObject({
      drives: [{ id: held, name: `stale-drive-${suffix}` }],
      creates_drive: false,
      scopes: ['read'],
      write_paths: ['/inbox/x'],
    });
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [
      (
        await pool.query(
          'SELECT previous_api_key_id AS id FROM device_authorizations WHERE user_code = $1',
          [again.user_code],
        )
      ).rows[0].id,
    ]);
    return { again, held };
  }

  const driveCount = async () =>
    (await pool.query('SELECT count(*)::int AS n FROM drives WHERE account_id = $1', [account]))
      .rows[0].n;

  // A pending reconnect whose page has loaded: the previous key's scopes and write paths are
  // what the GET (and so the page) showed.
  async function reconnectWith(scopes: string[], writePaths: string[]) {
    const name = `cmp-${randomUUID().slice(0, 8)}`;
    const first = await start({ client_name: name }, nextIp());
    expect(
      (
        await consoleCall(user, `/device/${first.user_code}/approve`, 'POST', {
          newDriveName: `cmp-drive-${randomUUID().slice(0, 8)}`,
          scopes,
          writePaths,
        })
      ).status,
    ).toBe(200);
    await allowPoll(first.device_code);
    const original = await json(await poll(first.device_code));
    const held = original.drive_ids[0];
    const again = await start(
      { client_name: name, known_drive_ids: [held] },
      nextIp(),
      original.access_token,
    );
    const previousId = (
      await pool.query(
        'SELECT previous_api_key_id AS id FROM device_authorizations WHERE user_code = $1',
        [again.user_code],
      )
    ).rows[0].id as string;
    return { again, held, previousId };
  }

  it('refuses a reconnect whose previous scopes changed after the page loaded', async () => {
    for (const [before, after, shown] of [
      [['read'], ['read', 'write'], ['read']],
      [['read', 'write'], ['read'], ['read', 'write']],
    ] as const) {
      const { again, held, previousId } = await reconnectWith([...before], ['/inbox/x']);
      await pool.query('UPDATE api_keys SET scopes = $2::text[] WHERE id = $1', [
        previousId,
        after,
      ]);
      // Only the scopes differ from what the page showed. With the drive and write-path
      // comparisons matching, only the scopes comparison can refuse this.
      const refused = await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', {
        offerRevision: 0,
        shownDrives: [held],
        shownScopes: [...shown],
        shownWritePaths: ['/inbox/x'],
      });
      expect(refused.status).toBe(409);
      expect((await json(refused)).error.message).toBe('The request changed; reload the page.');
    }
  });

  it('refuses a reconnect whose previous write paths changed after the page loaded', async () => {
    for (const [before, after, shown] of [
      [['/inbox/x'], [], ['/inbox/x']],
      [[], ['/inbox/x'], []],
    ] as const) {
      const { again, held, previousId } = await reconnectWith(['read', 'write'], [...before]);
      await pool.query('UPDATE api_keys SET write_paths = $2::text[] WHERE id = $1', [
        previousId,
        after,
      ]);
      const refused = await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', {
        offerRevision: 0,
        shownDrives: [held],
        shownScopes: ['read', 'write'],
        shownWritePaths: [...shown],
      });
      expect(refused.status).toBe(409);
      expect((await json(refused)).error.message).toBe('The request changed; reload the page.');
    }
  });

  it('does not offer or accept a held drive when the reconnect key was revoked', async () => {
    const { again, held } = await staleReconnect();
    const before = await driveCount();
    // The page refetches after the 409: the reconnect proof is gone, so it must not list the
    // drive as one the agent already holds, and must say to start the login again.
    const info = await json(await consoleCall(user, `/device/${again.user_code}`));
    expect(info.previous_key_revoked).toBe(true);
    expect(info.held_drives).toEqual([]);
    const refused = await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', {
      driveIds: [held],
      scopes: ['read', 'write', 'delete', 'share'],
      writePaths: [],
      offerRevision: 0,
    });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error).toMatchObject({
      code: 'conflict',
      message: 'The previous key was revoked; start the login again from the agent.',
    });
    expect(await driveCount()).toBe(before);
    expect(
      (
        await pool.query('SELECT status FROM device_authorizations WHERE user_code = $1', [
          again.user_code,
        ])
      ).rows[0].status,
    ).toBe('pending');
  });

  it('refuses a defaults approval that would grant more than the page showed', async () => {
    const { again, held } = await staleReconnect();
    const before = await driveCount();
    // The page sends what it displayed, taken from the GET response.
    const refused = await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', {
      offerRevision: 0,
      shownDrives: [held],
      shownScopes: ['read'],
      shownWritePaths: ['/inbox/x'],
    });
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({
      error: { code: 'conflict', message: 'The request changed; reload the page.' },
    });
    expect(await driveCount()).toBe(before);
    expect(
      (
        await pool.query('SELECT status FROM device_authorizations WHERE user_code = $1', [
          again.user_code,
        ])
      ).rows[0].status,
    ).toBe('pending');
  });

  it('fails closed when an old page omits the shown values past a revoked previous key', async () => {
    const { again } = await staleReconnect();
    const before = await driveCount();
    const refused = await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', {});
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({
      error: { code: 'conflict', message: 'The request changed; reload the page.' },
    });
    expect(await driveCount()).toBe(before);
  });

  it('still reconnects and ticks delegate when the shown values match the grant', async () => {
    const name = `shown-${suffix}`;
    const first = await start({ client_name: name }, nextIp());
    expect(
      (
        await consoleCall(user, `/device/${first.user_code}/approve`, 'POST', {
          newDriveName: `shown-drive-${suffix}`,
          scopes: ['read'],
          writePaths: ['/inbox/x'],
        })
      ).status,
    ).toBe(200);
    await allowPoll(first.device_code);
    const original = await json(await poll(first.device_code));
    const held = original.drive_ids[0];
    const again = await start(
      { client_name: name, known_drive_ids: [held] },
      nextIp(),
      original.access_token,
    );
    const approved = await consoleCall(user, `/device/${again.user_code}/approve`, 'POST', {
      delegate: true,
      offerRevision: 0,
      shownDrives: [held],
      shownScopes: ['read', 'delegate'],
      shownWritePaths: ['/inbox/x'],
    });
    expect(approved.status).toBe(200);
    expect(await json(approved)).toMatchObject({
      drives: [{ id: held, name: `shown-drive-${suffix}` }],
      scopes: ['read', 'delegate'],
      write_paths: ['/inbox/x'],
      created_drive: null,
    });
  });

  it('still creates a fresh default drive when the shown values match', async () => {
    const started = await start({ client_name: `freshshown-${suffix}` });
    const approved = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      offerRevision: 0,
      shownDrives: [],
      shownScopes: ['read', 'write', 'delete', 'share'],
      shownWritePaths: [],
    });
    expect(approved.status).toBe(200);
    const receipt = await json(approved);
    expect(receipt.created_drive).toBe(`freshshown-${suffix}`);
    expect(receipt.scopes).toEqual(['read', 'write', 'delete', 'share']);
  });

  it('issues only one key when two approved requests cite the same previous key', async () => {
    const name = `twice-${suffix}`;
    await pool.query('DELETE FROM drives WHERE id = $1', [drive]); // free-plan drive quota
    const first = (await login({ client_name: name })).token;
    const extra = { client_name: name, known_drive_ids: first.drive_ids };
    const a = await start(extra, nextIp(), first.access_token);
    const b = await start(extra, nextIp(), first.access_token);
    expect((await approveEmpty(a.user_code)).status).toBe(200);
    expect((await approveEmpty(b.user_code)).status).toBe(200);
    await allowPoll(a.device_code);
    await allowPoll(b.device_code);
    const one = await poll(a.device_code);
    const two = await poll(b.device_code);
    expect(one.status).toBe(200);
    expect(two.status).toBe(400);
    expect((await json(two)).error).toBe('access_denied');
  });

  it('allocates names around drives that are pending deletion', async () => {
    const name = `pending-${suffix}`;
    await pool.query('INSERT INTO drives (account_id,name,deleting_at) VALUES ($1,$2,now())', [
      account,
      name,
    ]);
    const { token } = await login({ client_name: name, machine: 'box' });
    expect(
      (await pool.query('SELECT name FROM drives WHERE id = $1', [token.new_drive_id])).rows[0]
        .name,
    ).toBe(`${name} (box)`);
  });

  it('requires scopes in any non-empty approve body', async () => {
    const started = await start({ client_name: `legacy-${suffix}` });
    const response = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [drive],
    });
    expect(response.status).toBe(400);
  });

  it('requires deviceVerification on every approve shape and rejects a wrong code with 409', async () => {
    const user = `device_verify_${suffix}`;
    accountIds.push((await json(await consoleCall(user, '/session'))).account.id);
    // Missing or malformed: 400. A well-formed but wrong code: 409 — the request was not the
    // one the person verified, so nothing is granted and the request stays pending.
    const started = await start();
    const missing = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      deviceVerification: null,
    });
    expect(missing.status).toBe(400);
    const malformed = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      deviceVerification: 'nope',
    });
    expect(malformed.status).toBe(400);
    const wrong = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      deviceVerification: '0000 0000 0000 0000',
    });
    expect(wrong.status).toBe(409);
    expect((await json(wrong)).error.message).toContain('verification code');
    expect((await consoleCall(user, `/device/${started.user_code}`)).status).toBe(200);
    // The right code approves — the value the page would have typed from the terminal.
    const ok = await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      deviceVerification: verify().toUpperCase(),
    });
    expect(ok.status).toBe(200);
  });

  it('validates known_drive_ids', async () => {
    const tooMany = Array.from({ length: 21 }, () => randomUUID());
    for (const bad of [tooMany, ['not-a-uuid'], 'x', [5]]) {
      const response = await oauth('device_authorization', {
        client_name: 'v',
        public_key: publicKey,
        known_drive_ids: bad,
      });
      expect(response.status).toBe(400);
      expect((await json(response)).error).toBe('invalid_request');
    }
    const form = await oauth(
      'device_authorization',
      { client_name: 'v', public_key: publicKey, known_drive_ids: `${drive},${randomUUID()}` },
      nextIp(),
      true,
    );
    expect(form.status).toBe(200);
    expect(
      (
        await pool.query(
          'SELECT requested_drive_ids FROM device_authorizations WHERE user_code=$1',
          [(await json(form)).user_code],
        )
      ).rows[0].requested_drive_ids,
    ).toHaveLength(2);
  });

  it('names the missing scope', async () => {
    const started = await start({ client_name: `ro-${suffix}` });
    await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [drive],
      scopes: ['read'],
    });
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    const response = await handleApiRequest(
      new Request(`${origin}/api/v1/drives/${drive}/put`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token.access_token}`,
          'content-type': 'application/json',
        },
        body: '{}',
      }),
    );
    expect(response.status).toBe(403);
    expect((await json(response)).error).toMatchObject({
      code: 'permission_denied',
      message: 'The API key lacks the "write" scope.',
    });
  });
});

describe('grant by an existing agent (handoff a)', () => {
  const blob = { ...SLOT_VECTOR.sealed };
  type Granter = { user: string; account: string; token: string; keyId: string; drive: string };

  // An approved agent holding all scopes plus delegate on its own new drive.
  async function makeGranter(): Promise<Granter> {
    const user = `device_grant_${randomUUID()}`;
    const account = (await json(await consoleCall(user, '/session'))).account.id as string;
    accountIds.push(account);
    const started = await start({ client_name: `granter-${randomUUID().slice(0, 8)}` });
    expect(
      (await consoleCall(user, `/device/${started.user_code}/approve`, 'POST', { delegate: true }))
        .status,
    ).toBe(200);
    await allowPoll(started.device_code);
    const issued = await json(await poll(started.device_code));
    const who = await json(await agentCall(issued.access_token, '/whoami'));
    return {
      user,
      account,
      token: issued.access_token,
      keyId: who.keyId,
      drive: issued.drive_ids[0],
    };
  }

  function agentCall(token: string, path: string, method = 'GET', body?: unknown) {
    return handleApiRequest(
      new Request(`${origin}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  const offer = (g: Granter, code: string, over: Record<string, unknown> = {}) =>
    agentCall(g.token, `/device/${code}/grant`, 'POST', {
      driveId: g.drive,
      scopes: ['read', 'write'],
      writePaths: ['/inbox/b'],
      sealedDriveKey: blob,
      ...over,
    });
  const page = async (g: Granter, code: string) =>
    json(await consoleCall(g.user, `/device/${code}`));
  const approveWith = (g: Granter, code: string, body: Record<string, unknown>) =>
    consoleCall(g.user, `/device/${code}/approve`, 'POST', body);

  it('shows the request to a delegate key, and refuses others', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'newbot', machine: 'box' });
    const read = await agentCall(g.token, `/device/${started.user_code}`);
    expect(read.status).toBe(200);
    expect(await json(read)).toMatchObject({
      user_code: started.user_code,
      client_name: 'newbot',
      machine: 'box',
      public_key: publicKey,
    });
    expect((await agentCall(g.token, '/device/BBBB-CCCC')).status).toBe(404);
    // A key without delegate is refused before it touches the budget.
    const plain = await start({ client_name: `plain-${suffix}` });
    await consoleCall(g.user, `/device/${plain.user_code}/approve`, 'POST', {});
    await allowPoll(plain.device_code);
    const plainKey = (await json(await poll(plain.device_code))).access_token;
    expect((await agentCall(plainKey, `/device/${started.user_code}`)).status).toBe(403);
    expect(
      (await agentCall(plainKey, `/device/${started.user_code}/grant`, 'POST', {})).status,
    ).toBe(403);
    // Expired requests are not found.
    await pool.query('UPDATE device_authorizations SET expires_at = now() WHERE user_code = $1', [
      started.user_code,
    ]);
    expect((await agentCall(g.token, `/device/${started.user_code}`)).status).toBe(404);
  });

  it('records an offer within the granter, replaces it, and applies it on a defaults approval', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'newbot', machine: 'box' });
    const first = await offer(g, started.user_code);
    expect(first.status).toBe(200);
    expect(await json(first)).toEqual({ status: 'offered', revision: 1 });
    expect(await json(await offer(g, started.user_code))).toEqual({
      status: 'offered',
      revision: 2,
    });
    const shown = await page(g, started.user_code);
    expect(shown.offerRevision).toBe(2);
    expect(shown.offer).toMatchObject({
      drive: { id: g.drive },
      scopes: ['read', 'write'],
      writePaths: ['/inbox/b'],
      revision: 2,
    });
    expect(shown.offer.agentName).toMatch(/^granter-/);
    const stored = await pool.query(
      'SELECT sealed_key, api_key_id FROM device_offers WHERE account_id = $1',
      [g.account],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].api_key_id).toBe(g.keyId);

    expect((await approveWith(g, started.user_code, { offerRevision: 2 })).status).toBe(200);
    await allowPoll(started.device_code);
    const token = await json(await poll(started.device_code));
    expect(token).toMatchObject({
      scope: 'read write',
      write_paths: ['/inbox/b'],
      drive_ids: [g.drive],
      new_drive_id: null,
      sealed_drive_keys: { [g.drive]: blob },
    });
  });

  it('refuses offers wider than the granting key and never takes delegate from an offer', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'newbot' });
    for (const over of [
      { scopes: ['read', 'delegate'] },
      { scopes: ['manage'] },
      { driveId: otherDriveId },
      { sealedDriveKey: { epk: 'no spaces', iv: 'BBBB', ct: 'CCCC' } },
    ])
      expect((await offer(g, started.user_code, over)).status).toBeGreaterThanOrEqual(400);
    // A key limited to /inbox cannot offer writes elsewhere or without a path.
    const narrow = await start({ client_name: 'narrow' });
    await consoleCall(g.user, `/device/${narrow.user_code}/approve`, 'POST', {
      driveIds: [g.drive],
      scopes: ['read', 'write', 'delegate'],
      writePaths: ['/inbox'],
    });
    await allowPoll(narrow.device_code);
    const narrowKey = (await json(await poll(narrow.device_code))).access_token;
    const target = await start({ client_name: 'target' });
    const withNarrow = (over: Record<string, unknown>) =>
      agentCall(narrowKey, `/device/${target.user_code}/grant`, 'POST', {
        driveId: g.drive,
        scopes: ['read', 'write'],
        writePaths: ['/inbox/x'],
        sealedDriveKey: blob,
        ...over,
      });
    expect((await withNarrow({ writePaths: ['/other'] })).status).toBe(403);
    expect((await withNarrow({ writePaths: [] })).status).toBe(403);
    expect((await withNarrow({})).status).toBe(200);
    // The human's tick adds delegate; the offer alone never does.
    const plain = await start({ client_name: 'plain' });
    await offer(g, plain.user_code);
    expect(
      (await approveWith(g, plain.user_code, { offerRevision: 1, delegate: true })).status,
    ).toBe(200);
    await allowPoll(plain.device_code);
    expect((await json(await poll(plain.device_code))).scope).toBe('read write delegate');
    const noTick = await start({ client_name: 'notick' });
    await offer(g, noTick.user_code);
    await approveWith(g, noTick.user_code, { offerRevision: 1 });
    await allowPoll(noTick.device_code);
    expect((await json(await poll(noTick.device_code))).scope).toBe('read write');
  });

  it('answers 409 when the page was loaded before the offer or an earlier offer', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'newbot' });
    // Page loaded with no offer (revision 0), then the grant lands.
    expect((await page(g, started.user_code)).offerRevision).toBe(0);
    await offer(g, started.user_code);
    const stale = await approveWith(g, started.user_code, { offerRevision: 0 });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error.message).toBe('The request changed; reload the page.');
    // An approve that sends no revision is also 0. The explicit form is checked the same way.
    expect((await approveWith(g, started.user_code, {})).status).toBe(409);
    expect(
      (
        await approveWith(g, started.user_code, {
          offerRevision: 0,
          driveIds: [g.drive],
          scopes: ['read'],
        })
      ).status,
    ).toBe(409);
    await offer(g, started.user_code, { writePaths: ['/inbox/c'] });
    expect((await approveWith(g, started.user_code, { offerRevision: 1 })).status).toBe(409);
    expect((await approveWith(g, started.user_code, { offerRevision: 2 })).status).toBe(200);
  });

  it('keeps a foreign account offer out of the slot and out of sight', async () => {
    const a = await makeGranter();
    const b = await makeGranter();
    const started = await start({ client_name: 'newbot' });
    expect(await json(await offer(b, started.user_code))).toEqual({
      status: 'offered',
      revision: 1,
    });
    expect((await page(a, started.user_code)).offer).toBeNull();
    expect((await page(a, started.user_code)).offerRevision).toBe(0);
    // A's page, loaded before its own offer, still approves defaults: B's offer does not count.
    expect(await json(await offer(a, started.user_code))).toEqual({
      status: 'offered',
      revision: 1,
    });
    expect((await page(a, started.user_code)).offer).toMatchObject({ drive: { id: a.drive } });
    expect((await approveWith(a, started.user_code, { offerRevision: 1 })).status).toBe(200);
    await allowPoll(started.device_code);
    expect((await json(await poll(started.device_code))).drive_ids).toEqual([a.drive]);
  });

  it('refuses an offer approval whose shown values are not the offer it would grant', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'shown-offer' });
    await offer(g, started.user_code);
    const shown = await page(g, started.user_code);
    expect(shown.offer).toMatchObject({
      drive: { id: g.drive },
      scopes: ['read', 'write'],
      writePaths: ['/inbox/b'],
    });
    // The page sends what it displayed for the offer. A different drive (or scopes or
    // write paths) means the offer it reviewed is not the one this approval would grant.
    for (const body of [
      {
        offerRevision: 1,
        shownDrives: [otherDriveId],
        shownScopes: ['read', 'write'],
        shownWritePaths: ['/inbox/b'],
      },
      {
        offerRevision: 1,
        shownDrives: [g.drive],
        shownScopes: ['read'],
        shownWritePaths: ['/inbox/b'],
      },
      {
        offerRevision: 1,
        shownDrives: [g.drive],
        shownScopes: ['read', 'write'],
        shownWritePaths: ['/inbox/z'],
      },
    ]) {
      const refused = await approveWith(g, started.user_code, body);
      expect(refused.status).toBe(409);
      expect((await json(refused)).error.message).toBe('The request changed; reload the page.');
    }
    // Exactly what the page showed still approves the offer, including a ticked delegate.
    const approved = await approveWith(g, started.user_code, {
      delegate: true,
      offerRevision: 1,
      shownDrives: [g.drive],
      shownScopes: ['read', 'write', 'delegate'],
      shownWritePaths: ['/inbox/b'],
    });
    expect(approved.status).toBe(200);
    await allowPoll(started.device_code);
    expect((await json(await poll(started.device_code))).scope).toBe('read write delegate');
  });

  it('binds an offer approval to the offer the page showed, not another account at the same revision', async () => {
    const a = await makeGranter();
    const b = await makeGranter();
    const started = await start({ client_name: 'cross-account' });
    // Offers are stored per (request, account): both rows can be revision 1.
    expect(await json(await offer(a, started.user_code))).toEqual({
      status: 'offered',
      revision: 1,
    });
    expect(await json(await offer(b, started.user_code))).toEqual({
      status: 'offered',
      revision: 1,
    });
    const aPage = await page(a, started.user_code);
    // The browser account changed to B while the page still shows A's offer. B's revision
    // matches, so only the displayed drive/scopes/paths can tell the two apart.
    const refused = await consoleCall(b.user, `/device/${started.user_code}/approve`, 'POST', {
      offerRevision: aPage.offerRevision,
      shownDrives: [aPage.offer!.drive.id],
      shownScopes: aPage.offer!.scopes,
      shownWritePaths: aPage.offer!.writePaths,
    });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.message).toBe('The request changed; reload the page.');
    const row = await pool.query('SELECT status FROM device_authorizations WHERE user_code = $1', [
      started.user_code,
    ]);
    expect(row.rows[0].status).toBe('pending');
    // Approving B's own offer with B's displayed values works.
    const bPage = await page(b, started.user_code);
    expect(
      (
        await consoleCall(b.user, `/device/${started.user_code}/approve`, 'POST', {
          offerRevision: bPage.offerRevision,
          shownDrives: [bPage.offer!.drive.id],
          shownScopes: bPage.offer!.scopes,
          shownWritePaths: bPage.offer!.writePaths,
        })
      ).status,
    ).toBe(200);
  });

  it('treats an offer whose drive is being deleted as absent, as GET does', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'deleting-offer' });
    await offer(g, started.user_code);
    await pool.query('UPDATE drives SET deleting_at = now() WHERE id = $1', [g.drive]);
    const info = await page(g, started.user_code);
    expect(info.offer).toBeNull();
    expect(info.offerRevision).toBe(0);
    // A page that reviewed the offer (revision 1) before the drive was deleted is refused once.
    const stale = await approveWith(g, started.user_code, {
      offerRevision: 1,
      shownDrives: [g.drive],
      shownScopes: ['read', 'write'],
      shownWritePaths: ['/inbox/b'],
    });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error.message).toBe('The request changed; reload the page.');
    // After the refetch the page shows no offer (revision 0) and approves the defaults.
    const fresh = await approveWith(g, started.user_code, {
      offerRevision: 0,
      shownDrives: [],
      shownScopes: ['read', 'write', 'delete', 'share'],
      shownWritePaths: [],
    });
    expect(fresh.status).toBe(200);
    expect((await json(fresh)).created_drive).toBe('deleting-offer');
  });

  it('rejects an offer whose key was revoked, at approval and at token exchange', async () => {
    const g = await makeGranter();
    const early = await start({ client_name: 'early' });
    await offer(g, early.user_code);
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [g.keyId]);
    const refused = await approveWith(g, early.user_code, { offerRevision: 1 });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.message).toBe(
      "The offering agent's key no longer allows this; ask it to grant again, or deny.",
    );
    const h = await makeGranter();
    const late = await start({ client_name: 'late' });
    await offer(h, late.user_code);
    expect((await approveWith(h, late.user_code, { offerRevision: 1 })).status).toBe(200);
    await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [h.keyId]);
    await allowPoll(late.device_code);
    const denied = await poll(late.device_code);
    expect(denied.status).toBe(400);
    expect(await json(denied)).toEqual({
      error: 'access_denied',
      error_description: 'The offer was withdrawn; run agent-drive login again.',
    });
    const row = await pool.query(
      'SELECT status, api_key_id FROM device_authorizations WHERE user_code = $1',
      [late.user_code],
    );
    expect(row.rows[0]).toEqual({ status: 'denied', api_key_id: null });
    // Narrowed instead of revoked: the key no longer holds what it offered.
    const k = await makeGranter();
    const narrowed = await start({ client_name: 'narrowed' });
    await offer(k, narrowed.user_code);
    await pool.query("UPDATE api_keys SET scopes = ARRAY['read','write'] WHERE id = $1", [k.keyId]);
    expect((await approveWith(k, narrowed.user_code, { offerRevision: 1 })).status).toBe(409);
  });

  it('runs grant and approve in parallel without a deadlock or a 500', async () => {
    const g = await makeGranter();
    const seen: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const started = await start({ client_name: `race-${i}` });
      const [granted, approved] = await Promise.all([
        offer(g, started.user_code),
        approveWith(g, started.user_code, { offerRevision: 0 }),
      ]);
      seen.push(`${granted.status}/${approved.status}`);
      // Grant wins: approve sees a newer revision (409). Approve wins: the request is no longer pending (404).
      expect([200, 404]).toContain(granted.status);
      expect([200, 409]).toContain(approved.status);
    }
    expect(seen.some((pair) => pair.includes('500'))).toBe(false);
  });

  it('takes the account lock before the request lock, so an approving transaction cannot deadlock with grant', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'order' });
    const tx = await pool.connect();
    try {
      // What approve does: the account row first, then the request row.
      await tx.query('BEGIN');
      await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [g.account]);
      const pendingGrant = offer(g, started.user_code);
      await new Promise((wake) => setTimeout(wake, 300)); // let grant reach its first lock
      await tx.query('SELECT 1 FROM device_authorizations WHERE user_code = $1 FOR UPDATE', [
        started.user_code,
      ]);
      await tx.query('COMMIT');
      expect((await pendingGrant).status).toBe(200);
    } finally {
      tx.release();
    }
  });

  it('fails closed at exchange when the offer or its key row is gone', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'orphan' });
    await offer(g, started.user_code);
    expect((await approveWith(g, started.user_code, { offerRevision: 1 })).status).toBe(200);
    // Deleting the key cascades to the offer and nulls approved_offer_id.
    await pool.query('DELETE FROM api_keys WHERE id = $1', [g.keyId]);
    await allowPoll(started.device_code);
    const denied = await poll(started.device_code);
    expect(denied.status).toBe(400);
    expect((await json(denied)).error).toBe('access_denied');
    const row = await pool.query(
      'SELECT status, api_key_id FROM device_authorizations WHERE user_code = $1',
      [started.user_code],
    );
    expect(row.rows[0]).toEqual({ status: 'denied', api_key_id: null });
  });

  for (const route of ['GET', 'POST'] as const) {
    it(`shares the console attempt budget on ${route} (10 not_found, then 30 attempts)`, async () => {
      const call = (g: Granter, code: string) =>
        route === 'GET' ? agentCall(g.token, `/device/${code}`) : offer(g, code);
      const g = await makeGranter();
      const started = await start({ client_name: 'newbot' });
      for (let i = 0; i < 10; i += 1) expect((await call(g, 'BBBB-CCCC')).status).toBe(404);
      const limited = await call(g, started.user_code);
      expect(limited.status).toBe(429);
      expect((await json(limited)).error.code).toBe('rate_limited');
      // The other route is refused too: one budget per account.
      const other =
        route === 'GET'
          ? offer(g, started.user_code)
          : agentCall(g.token, `/device/${started.user_code}`);
      expect((await other).status).toBe(429);

      const h = await makeGranter();
      const second = await start({ client_name: 'newbot' });
      // makeGranter's console approve already used one of the 30 attempts.
      for (let i = 0; i < 29; i += 1) expect((await call(h, second.user_code)).status).toBe(200);
      expect((await call(h, second.user_code)).status).toBe(429);
    });
  }

  it('rejects a malformed sealedDriveKey before granting', async () => {
    const g = await makeGranter();
    const started = await start({ client_name: 'sealed-target' });
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(32), Buffer.alloc(32)]).toString(
      'base64url',
    );
    for (const sealedDriveKey of [
      { ...blob, extra: 'x' },
      { ...blob, iv: Buffer.alloc(11).toString('base64url') },
      { ...blob, epk: offCurve },
      { epk: blob.epk, iv: blob.iv },
    ]) {
      expect((await offer(g, started.user_code, { sealedDriveKey })).status).toBe(400);
    }
    // The request stays pending and a well-formed offer still works.
    const ok = await offer(g, started.user_code);
    expect([200, 201]).toContain(ok.status);
  });

  it('rejects insecure HTTP in production and oversized form bodies on /api/oauth/*', async () => {
    const previousEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    try {
      const httpReq = new Request('http://agentdrive.xyz/api/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=abc',
      });
      const httpRes = await handleOAuthRequest(httpReq);
      expect(httpRes.status).toBe(403);
    } finally {
      if (previousEnv === undefined)
        delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else (process.env as Record<string, string | undefined>).NODE_ENV = previousEnv;
    }

    const oversized = new Request('https://agentdrive.xyz/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `device_code=${'a'.repeat(300 * 1024)}`,
    });
    const tooLarge = await handleOAuthRequest(oversized);
    expect(tooLarge.status).toBe(400);
    expect((await json(tooLarge)).error).toBe('invalid_request');
  });
});

describe('sealed drive key validation', () => {
  const sealedFor = (drive: string, over: Record<string, unknown> = {}) => ({
    [drive]: { ...SLOT_VECTOR.sealed, ...over },
  });
  // The approve attempts below share the console device budget with the rest of
  // this file; reopen the window so counts stay deterministic.
  const reopenConsoleBudget = () =>
    pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );

  it('rejects malformed sealedDriveKeys on approval and keeps the request pending', async () => {
    await reopenConsoleBudget();
    const started = await start();
    const path = `/device/${started.user_code}/approve`;
    const wrongPrefix = Buffer.concat([Buffer.from([2]), Buffer.alloc(64, 1)]).toString(
      'base64url',
    );
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(32), Buffer.alloc(32)]).toString(
      'base64url',
    );
    const cases: Record<string, unknown>[] = [
      { extra: 'x' },
      { iv: Buffer.alloc(11).toString('base64url') },
      { ct: Buffer.alloc(60).toString('base64url') },
      { epk: wrongPrefix },
      { epk: offCurve },
      { ct: `${SLOT_VECTOR.sealed.ct}=` },
    ];
    for (const over of cases) {
      const response = await consoleCall(ownerUser, path, 'POST', {
        driveIds: [driveId],
        scopes: ['read'],
        sealedDriveKeys: sealedFor(driveId, over),
      });
      expect(response.status).toBe(400);
    }
    const missing = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      sealedDriveKeys: {
        [driveId]: { epk: SLOT_VECTOR.sealed.epk, iv: SLOT_VECTOR.sealed.iv },
      },
    });
    expect(missing.status).toBe(400);
    // The request is still pending and the real fixture is accepted and stored verbatim.
    const approved = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      sealedDriveKeys: sealedFor(driveId),
    });
    expect(approved.status).toBe(200);
    const stored = await pool.query(
      'SELECT sealed_drive_keys FROM device_authorizations WHERE user_code = $1',
      [started.user_code],
    );
    expect(stored.rows[0].sealed_drive_keys).toEqual(sealedFor(driveId));
  });

  it('returns sealed keys only for the live approved drives at exchange', async () => {
    await reopenConsoleBudget();
    const second = (
      await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
        ownerAccountId,
        `sealed-second-${suffix}`,
      ])
    ).rows[0].id as string;
    const started = await start({ client_name: `sealed-filter-${suffix}` });
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId, second],
      scopes: ['read'],
      sealedDriveKeys: { ...sealedFor(driveId), ...sealedFor(second) },
    });
    expect(approve.status).toBe(200);
    // The second drive starts deleting after approval but before the agent polls.
    await pool.query('UPDATE drives SET deleting_at = now() WHERE id = $1', [second]);
    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(200);
    const token = await json(issued);
    // drive_ids is already filtered to live drives; sealed_drive_keys must be a
    // strict subset of it or the CLI's subset validation rejects the token.
    expect(token.drive_ids).toEqual([driveId]);
    expect(token.new_drive_id).toBeNull();
    expect(token.sealed_drive_keys).toEqual(sealedFor(driveId));
  });

  it('returns null new_drive_id when the approved new drive is deleting at exchange', async () => {
    await reopenConsoleBudget();
    // Approving newDriveName adds a drive row; lift the shared account off the
    // free plan's drive cap so prior tests' drives cannot make this flaky.
    await pool.query(
      "UPDATE billing_accounts SET plan='developer', subscription_status='active' WHERE account_id=$1",
      [ownerAccountId],
    );
    try {
      const started = await start({ client_name: `sealed-newdrive-${suffix}` });
      const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
        driveIds: [driveId],
        newDriveName: `sealed-new-${suffix}`,
        scopes: ['read'],
        sealedDriveKeys: sealedFor(driveId),
      });
      expect(approve.status).toBe(200);
      const created = (
        await pool.query<{ new_drive_id: string | null }>(
          'SELECT new_drive_id FROM device_authorizations WHERE user_code=$1',
          [started.user_code],
        )
      ).rows[0]!.new_drive_id;
      expect(created).toBeTruthy();
      // The drive the approval just created starts deleting before the agent polls.
      await pool.query('UPDATE drives SET deleting_at=now() WHERE id=$1', [created]);
      await allowPoll(started.device_code);
      const issued = await poll(started.device_code);
      expect(issued.status).toBe(200);
      const token = await json(issued);
      expect(token.drive_ids).toEqual([driveId]);
      expect(token.new_drive_id).toBeNull();
      expect(token.sealed_drive_keys).toEqual(sealedFor(driveId));
    } finally {
      await pool.query(
        "UPDATE billing_accounts SET plan='free', subscription_status=NULL WHERE account_id=$1",
        [ownerAccountId],
      );
    }
  });

  it('denies a stored sealed key whose casing differs from the canonical drive id', async () => {
    await reopenConsoleBudget();
    const pair = await generateDeviceKeyPair();
    const driveKey = randomBytes(32).toString('base64url');
    const started = await start({
      client_name: `sealed-case-${suffix}`,
      public_key: pair.publicKey,
    });
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      deviceVerification: verify(pair.publicKey),
      sealedDriveKeys: sealedFor(driveId),
    });
    expect(approve.status).toBe(200);
    // A row persisted before key canonicalization can hold a seal made under a
    // noncanonical AAD: the drive id is the AES-GCM additional data, so the
    // ciphertext can never unseal under the canonical lowercase id the token
    // would emit. Exchange must refuse rather than rebind it.
    const upper = driveId.toUpperCase();
    const upperSealed = await sealDriveKey(pair.publicKey, upper, driveKey);
    await expect(unsealDriveKey(pair.privateKey, driveId, upperSealed)).rejects.toThrow();
    await pool.query(
      `UPDATE device_authorizations SET sealed_drive_keys = $2::jsonb WHERE user_code = $1`,
      [started.user_code, JSON.stringify({ [upper]: upperSealed })],
    );
    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(400);
    expect((await json(issued)).error).toBe('access_denied');
    const auth = await pool.query<{ status: string; agent_id: string }>(
      'SELECT status, agent_id FROM device_authorizations WHERE user_code = $1',
      [started.user_code],
    );
    expect(auth.rows[0]!.status).toBe('denied');
    expect(
      (await pool.query('SELECT 1 FROM api_keys WHERE agent_id = $1', [auth.rows[0]!.agent_id]))
        .rowCount,
    ).toBe(0);
  });

  it('fails closed on a noncanonical sealed-key id and unseals a canonical one end to end', async () => {
    await reopenConsoleBudget();
    const pair = await generateDeviceKeyPair();
    const driveKey = randomBytes(32).toString('base64url');
    const started = await start({
      client_name: `seal-real-${suffix}`,
      public_key: pair.publicKey,
    });
    const path = `/device/${started.user_code}/approve`;
    const verification = verify(pair.publicKey);
    // The seal binds the exact drive id as AES-GCM AAD: a key sealed under an
    // uppercase id can never unseal under the canonical lowercase id the token
    // emits, so approval must refuse the noncanonical map key outright.
    const upperSealed = await sealDriveKey(pair.publicKey, driveId.toUpperCase(), driveKey);
    const rejected = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      deviceVerification: verification,
      sealedDriveKeys: { [driveId.toUpperCase()]: upperSealed },
    });
    expect(rejected.status).toBe(400);
    // The request stays pending; the canonical submission then works end to end.
    const lowerSealed = await sealDriveKey(pair.publicKey, driveId, driveKey);
    const approved = await consoleCall(ownerUser, path, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      deviceVerification: verification,
      sealedDriveKeys: { [driveId]: lowerSealed },
    });
    expect(approved.status).toBe(200);
    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(200);
    const token = await json(issued);
    await expect(
      unsealDriveKey(pair.privateKey, driveId, token.sealed_drive_keys[driveId]),
    ).resolves.toBe(driveKey);
  });

  it('fails closed when persisted sealed_drive_keys are malformed', async () => {
    await reopenConsoleBudget();
    const started = await start({ client_name: `sealed-bad-${suffix}` });
    const approve = await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
      driveIds: [driveId],
      scopes: ['read'],
      sealedDriveKeys: sealedFor(driveId),
    });
    expect(approve.status).toBe(200);
    // Corrupt the stored entry directly, as a row written before the strict
    // validator could hold it; exchange must refuse rather than issue a token
    // the CLI cannot unwrap.
    await pool.query(
      `UPDATE device_authorizations
          SET sealed_drive_keys = jsonb_set(sealed_drive_keys, ARRAY[$2]::text[], $3::jsonb)
        WHERE user_code = $1`,
      [
        started.user_code,
        driveId,
        JSON.stringify({
          epk: SLOT_VECTOR.sealed.epk,
          iv: SLOT_VECTOR.sealed.iv,
          ct: 'AAAA',
        }),
      ],
    );
    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(400);
    expect((await json(issued)).error).toBe('access_denied');
    const auth = await pool.query<{ status: string; agent_id: string }>(
      'SELECT status, agent_id FROM device_authorizations WHERE user_code = $1',
      [started.user_code],
    );
    expect(auth.rows[0]!.status).toBe('denied');
    expect(
      (await pool.query('SELECT 1 FROM api_keys WHERE agent_id = $1', [auth.rows[0]!.agent_id]))
        .rowCount,
    ).toBe(0);
  });
});

describe('client address trust', () => {
  it('hashes only a single trusted address and shares one fallback bucket', async () => {
    // These requests are anonymous (account_id stays NULL), so the suite's
    // account-scoped afterAll cleanup can never reach them; track the exact
    // rows and delete them itself.
    const createdCodes: string[] = [];
    const startFrom = async (xff?: string) => {
      const response = await handleOAuthRequest(
        new Request(`${origin}/api/oauth/device_authorization`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(xff === undefined ? {} : { 'x-forwarded-for': xff }),
          },
          body: JSON.stringify({
            client_name: `xff-${randomUUID()}`,
            public_key: publicKey,
          }),
        }),
      );
      const body = await json(response);
      createdCodes.push(body.user_code as string);
      return { status: response.status, body };
    };
    try {
      const ipHashOf = async (started: {
        status: number;
        body: Awaited<ReturnType<typeof json>>;
      }) => {
        expect(started.status).toBe(200);
        const row = await pool.query(
          'SELECT ip_hash FROM device_authorizations WHERE user_code = $1',
          [started.body.user_code],
        );
        return row.rows[0].ip_hash as string;
      };
      expect(await ipHashOf(await startFrom('203.0.113.50'))).toBe(
        createHash('sha256').update('203.0.113.50').digest('hex'),
      );
      expect(await ipHashOf(await startFrom('198.51.100.9, 10.0.0.1'))).toBe(
        createHash('sha256').update('unknown').digest('hex'),
      );
      expect(await ipHashOf(await startFrom())).toBe(
        createHash('sha256').update('unknown').digest('hex'),
      );
      // Off Vercel the header is caller-supplied and proves nothing: even a
      // single valid address shares the coarse bucket.
      vi.stubEnv('VERCEL', '0');
      expect(await ipHashOf(await startFrom('203.0.113.50'))).toBe(
        createHash('sha256').update('unknown').digest('hex'),
      );
    } finally {
      await pool.query('DELETE FROM device_authorizations WHERE user_code = ANY($1::text[])', [
        createdCodes,
      ]);
    }
  });
});

describe('shared unknown address budget', () => {
  it('lets more than one address worth of starts through off Vercel', async () => {
    vi.stubEnv('VERCEL', '0');
    const codes: string[] = [];
    try {
      // Every caller shares the 'unknown' bucket here; its budget must not be one
      // address's 20 per hour, or one busy client would lock everyone out.
      for (let i = 0; i < 21; i += 1) codes.push((await start()).user_code as string);
    } finally {
      vi.stubEnv('VERCEL', '1');
      await pool.query('DELETE FROM device_authorizations WHERE user_code = ANY($1::text[])', [
        codes,
      ]);
    }
  });
});

describe('canonical lock order', () => {
  // Canonical order: billing account → agent → request/code row → key rows.
  // Each race below holds a real row lock on a dedicated connection, fires both
  // operations, and proves via pg_stat_activity that both are blocked on a lock
  // before the barrier is released — a forced interleaving, not a timing hope.
  //
  // Forced here: approval vs device exchange (request row), device exchange vs
  // agent revoke (agent row), drive deletion vs drive write (account row).
  // Covered in oauth.integration.test.ts: authorization-code exchange vs agent
  // revoke and vs per-key revoke (agent row).
  // Not forced: approval vs agent revoke on a pending request — pending rows
  // carry no agent_id, so revoke's deny pass cannot contend for that row; and
  // account deletion, which serializes on its advisory lock instead.
  const liveKeys = async (agentId: string) =>
    Number(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM api_keys WHERE agent_id = $1 AND revoked_at IS NULL',
          [agentId],
        )
      ).rows[0].n,
    );

  const holdLock = async (sql: string, params: unknown[]) => {
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query(sql, params);
    return client;
  };
  // Polls pg_stat_activity until `expected` backends are observed waiting on a lock.
  // This waits on the real blocked state rather than sleeping a fixed interval.
  const waitForLockWaiters = async (queryMarker: string, expected: number) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND state = 'active' AND query ILIKE $1`,
        [queryMarker],
      );
      if (Number(rows[0]!.n) >= expected) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    throw new Error(`timed out waiting for ${expected} lock waiter(s) matching ${queryMarker}`);
  };

  it('forces approval and device exchange to serialize on the request row lock', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    const started = await start({ client_name: `race-${randomUUID()}` });
    const locker = await holdLock(
      'SELECT id FROM device_authorizations WHERE user_code = $1 FOR UPDATE',
      [started.user_code],
    );
    try {
      const approveReq = consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
        driveIds: [driveId],
        scopes: ['read'],
      });
      await waitForLockWaiters('%device_authorizations%', 1);
      const pollReq = poll(started.device_code);
      await waitForLockWaiters('%device_authorizations%', 2);
      await locker.query('COMMIT');
      const [approved, firstPoll] = await Promise.all([approveReq, pollReq]);
      expect(approved.status).toBe(200);
      expect([200, 400]).toContain(firstPoll.status);
      // Whoever won the row lock, the auth is consumed by exactly one issuance.
      const auth = await pool.query<{ status: string }>(
        'SELECT status FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      );
      let issued = firstPoll;
      if (auth.rows[0]!.status === 'approved') {
        await allowPoll(started.device_code);
        issued = await poll(started.device_code);
      }
      expect(auth.rows[0]!.status).not.toBe('pending');
      expect(issued.status).toBe(200);
      const issuedBody = await json(issued);
      const key = await pool.query<{ agent_id: string }>(
        'SELECT agent_id FROM api_keys WHERE token_hash = $1',
        [createHash('sha256').update(issuedBody.access_token).digest('hex')],
      );
      expect(await liveKeys(key.rows[0]!.agent_id)).toBe(1);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }
  });

  it('refuses approval when the request expires while waiting on the row lock', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    const started = await start({ client_name: `expiry-${randomUUID()}` });
    // The peek sees the request pending; the locked re-read must judge expiry
    // by the wall clock after the lock wait, not the transaction's start time.
    await pool.query(
      `UPDATE device_authorizations
          SET expires_at = clock_timestamp() + interval '2 seconds'
        WHERE user_code = $1`,
      [started.user_code],
    );
    const locker = await holdLock(
      'SELECT id FROM device_authorizations WHERE user_code = $1 FOR UPDATE',
      [started.user_code],
    );
    try {
      const approveReq = consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
        driveIds: [driveId],
        scopes: ['read'],
      });
      // Only the locked re-read takes FOR UPDATE on the request row; observing
      // it waiting proves the approve is inside the lock wait, not merely slow.
      await waitForLockWaiters('%device_authorizations%FOR UPDATE%', 1);
      await new Promise((resolveWait) => setTimeout(resolveWait, 2500));
      await locker.query('COMMIT');
      const approved = await approveReq;
      expect(approved.status).toBe(404);
      const auth = await pool.query<{ status: string }>(
        'SELECT status FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      );
      expect(auth.rows[0]!.status).toBe('pending');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }
  });

  it('forces device exchange against agent revoke on the agent row lock', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    for (let round = 0; round < 4; round += 1) {
      // A fresh agent per round keeps live-key assertions scoped.
      const started = await start({ client_name: `rev-${randomUUID()}` });
      const approved = await consoleCall(
        ownerUser,
        `/device/${started.user_code}/approve`,
        'POST',
        { driveIds: [driveId], scopes: ['read'] },
      );
      expect(approved.status).toBe(200);
      const agentId = (
        await pool.query<{ agent_id: string }>(
          'SELECT agent_id FROM device_authorizations WHERE user_code = $1',
          [started.user_code],
        )
      ).rows[0]!.agent_id as string;
      await allowPoll(started.device_code);
      const locker = await holdLock('SELECT id FROM agents WHERE id = $1 FOR UPDATE', [agentId]);
      try {
        // Both take account → agent → request → keys: exchange holds the account and
        // waits on the agent row; revoke then waits on the account row.
        const pollReq = poll(started.device_code);
        await waitForLockWaiters('%agents%', 1);
        const revokeReq = consoleCall(ownerUser, `/agents/${agentId}/revoke`, 'POST');
        // The second party queues on the account row the first already holds.
        await waitForLockWaiters('%FROM accounts%', 1);
        await locker.query('COMMIT');
        const [polled, revoked] = await Promise.all([pollReq, revokeReq]);
        expect(revoked.status).toBe(200);
        expect([200, 400]).toContain(polled.status);
        if (polled.status === 200) {
          // Exchange won: it minted, then revoke's key pass took the key back.
          const issued = await json(polled);
          const key = await pool.query<{ revoked_at: Date | null }>(
            'SELECT revoked_at FROM api_keys WHERE token_hash = $1',
            [createHash('sha256').update(issued.access_token).digest('hex')],
          );
          expect(key.rows[0]!.revoked_at).not.toBeNull();
        } else {
          // Revoke won: it denied the approved request before the poll arrived.
          expect((await json(polled)).error).toBe('access_denied');
        }
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        locker.release();
      }
      const auth = await pool.query<{ status: string }>(
        'SELECT status FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      );
      expect(['denied', 'consumed']).toContain(auth.rows[0]!.status);
      expect(await liveKeys(agentId)).toBe(0);
    }
  });

  it('takes the account lock before the agent, requests and keys on agent revoke', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    const started = await start({ client_name: `acct-${randomUUID()}` });
    expect(
      (
        await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
          driveIds: [driveId],
          scopes: ['read'],
        })
      ).status,
    ).toBe(200);
    await allowPoll(started.device_code);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(200);
    const agentId = (
      await pool.query<{ agent_id: string }>(
        'SELECT agent_id FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      )
    ).rows[0]!.agent_id;
    const locker = await holdLock('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [
      ownerAccountId,
    ]);
    try {
      const revokeReq = consoleCall(ownerUser, `/agents/${agentId}/revoke`, 'POST');
      // Revoke must queue on the account row before touching agent, request or key rows.
      await waitForLockWaiters('%FROM accounts%', 1);
      expect(await liveKeys(agentId)).toBe(1);
      await locker.query('COMMIT');
      expect((await revokeReq).status).toBe(200);
      expect(await liveKeys(agentId)).toBe(0);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }
  });

  it('refuses a device exchange when the request expires while it waits on a lock', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    const started = await start({ client_name: `exp-${randomUUID()}` });
    expect(
      (
        await consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
          driveIds: [driveId],
          scopes: ['read'],
        })
      ).status,
    ).toBe(200);
    await pool.query(
      `UPDATE device_authorizations SET expires_at = clock_timestamp() + interval '2 seconds'
        WHERE user_code = $1`,
      [started.user_code],
    );
    await allowPoll(started.device_code);
    const locker = await holdLock(
      'SELECT id FROM device_authorizations WHERE user_code = $1 FOR UPDATE',
      [started.user_code],
    );
    try {
      const pollReq = poll(started.device_code);
      await waitForLockWaiters('%device_authorizations%FOR UPDATE%', 1);
      await new Promise((resolveWait) => setTimeout(resolveWait, 2500));
      await locker.query('COMMIT');
      const polled = await pollReq;
      expect(polled.status).toBe(400);
      expect((await json(polled)).error).toBe('expired_token');
      const auth = await pool.query<{ status: string }>(
        'SELECT status FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      );
      expect(auth.rows[0]!.status).toBe('approved');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }
  });

  it('forces drive deletion against a drive write on the account row lock', async () => {
    // A fresh drive keeps the shared 'owner-drive' fixture usable for other tests.
    const drive = await pool.query(
      'INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id',
      [ownerAccountId, `race-drive-${randomUUID()}`],
    );
    const targetId = drive.rows[0].id as string;
    const targetName = (await pool.query('SELECT name FROM drives WHERE id = $1', [targetId]))
      .rows[0].name as string;
    const agent = await pool.query(
      "INSERT INTO agents (account_id,name) VALUES ($1,'__console__') ON CONFLICT DO NOTHING RETURNING id",
      [ownerAccountId],
    );
    const agentId =
      agent.rows[0]?.id ??
      (
        await pool.query("SELECT id FROM agents WHERE account_id=$1 AND name='__console__'", [
          ownerAccountId,
        ])
      ).rows[0].id;
    const manageToken = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'lock-race',$3,$4::uuid[],ARRAY['manage','read','write']::text[])`,
      [ownerAccountId, agentId, createHash('sha256').update(manageToken).digest('hex'), [targetId]],
    );
    const apiCall = (path: string, method: string, body?: unknown) =>
      handleApiRequest(
        new Request(`${origin}/api/v1${path}`, {
          method,
          headers: {
            authorization: `Bearer ${manageToken}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const locker = await holdLock('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [
      ownerAccountId,
    ]);
    try {
      // Drive deletion is a console route; mkdir is the bearer file API. Both
      // take the billing-account lock first, so the account row is the barrier.
      const deleteReq = consoleCall(ownerUser, `/drives/${targetId}`, 'DELETE', {
        confirmation: targetName,
      });
      await waitForLockWaiters('%accounts%', 1);
      const mkdirReq = apiCall(`/drives/${targetId}/mkdir`, 'POST', { path: '/race-dir' });
      await waitForLockWaiters('%accounts%', 2);
      await locker.query('COMMIT');
      const [deleted, made] = await Promise.all([deleteReq, mkdirReq]);
      // Drive deletion always wins the job; the write either committed first
      // (both succeed, the purge collects it) or sees the deleted drive.
      expect(deleted.status).toBe(202);
      const driveRow = await pool.query<{ deleting_at: Date | null }>(
        'SELECT deleting_at FROM drives WHERE id = $1',
        [targetId],
      );
      expect(driveRow.rows[0]!.deleting_at).not.toBeNull();
      const job = await pool.query(
        "SELECT 1 FROM deletion_jobs WHERE kind='drive' AND target_id=$1",
        [targetId],
      );
      expect(job.rowCount).toBe(1);
      if (made.status === 404) {
        const dir = await pool.query(
          'SELECT 1 FROM drive_directories WHERE drive_id = $1 AND path = $2',
          [targetId, '/race-dir'],
        );
        expect(dir.rowCount).toBe(0);
      } else {
        expect([200, 201]).toContain(made.status);
      }
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
      await pool.query('DELETE FROM deletion_jobs WHERE target_id = $1', [targetId]);
      await pool.query('DELETE FROM drive_directories WHERE drive_id = $1', [targetId]);
      await pool.query('DELETE FROM drives WHERE id = $1', [targetId]);
    }
  });

  it('refuses approval when the pending candidate changes before the row lock', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    // Two pending rows share one user_code — reachable only by direct insert;
    // startDeviceAuthorization's advisory lock prevents it through the API.
    // The older row is a different identity (client_name and key) that a
    // newest-pending re-scan could silently approve in place of the verified one.
    const code = generateUserCode();
    const keyA = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)]).toString('base64url');
    const keyB = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 4)]).toString('base64url');
    const hashA = createHash('sha256').update(`dc-a-${randomUUID()}`).digest('hex');
    const hashB = createHash('sha256').update(`dc-b-${randomUUID()}`).digest('hex');
    await pool.query(
      `INSERT INTO device_authorizations
         (device_code_hash, user_code, client_name, machine, public_key, ip_hash, expires_at,
          created_at)
       VALUES ($1,$2,'Verified','laptop',$3,'ip-a', now() + interval '10 minutes', now()),
              ($4,$2,'Other','laptop',$5,'ip-a', now() + interval '10 minutes',
               now() - interval '1 second')`,
      [hashA, code, keyA, hashB, keyB],
    );
    // Hold the verified (newest) candidate so the approval's FOR UPDATE re-read
    // blocks; deciding it meanwhile must fail the approval, never fall through
    // to the older pending row.
    const locker = await holdLock(
      `SELECT id FROM device_authorizations WHERE user_code = $1 AND client_name = 'Verified'
        FOR UPDATE`,
      [code],
    );
    try {
      const approveReq = consoleCall(ownerUser, `/device/${code}/approve`, 'POST', {
        driveIds: [driveId],
        scopes: ['read'],
        deviceVerification: verify(keyA),
      });
      await waitForLockWaiters('%device_authorizations%', 1);
      await locker.query(
        `UPDATE device_authorizations SET status = 'denied', decided_at = now()
          WHERE user_code = $1 AND client_name = 'Verified'`,
        [code],
      );
      await locker.query('COMMIT');
      const approved = await approveReq;
      expect(approved.status).toBe(404);
      const rows = await pool.query<{ client_name: string; status: string }>(
        'SELECT client_name, status FROM device_authorizations WHERE user_code = $1 ORDER BY created_at',
        [code],
      );
      expect(rows.rows.map((row) => [row.client_name, row.status])).toEqual([
        ['Other', 'pending'],
        ['Verified', 'denied'],
      ]);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
      await pool.query('DELETE FROM device_authorizations WHERE user_code = $1', [code]);
    }
  });

  it('forces approval and denial to serialize on the account row lock', async () => {
    await pool.query(
      "UPDATE device_console_limits SET window_start = now() - interval '12 minutes' WHERE account_id = $1",
      [ownerAccountId],
    );
    const started = await start({ client_name: `deny-race-${randomUUID()}` });
    const locker = await holdLock('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [
      ownerAccountId,
    ]);
    try {
      // Both approve and deny take the billing-account lock before touching the
      // request row; denial's UPDATE also sets account_id, whose FK check needs
      // the same account row. Holding it proves both queue on the account lock.
      const approveReq = consoleCall(ownerUser, `/device/${started.user_code}/approve`, 'POST', {
        driveIds: [driveId],
        scopes: ['read'],
      });
      await waitForLockWaiters('%accounts%', 1);
      const denyReq = consoleCall(ownerUser, `/device/${started.user_code}/deny`, 'POST');
      await waitForLockWaiters('%accounts%', 2);
      await locker.query('COMMIT');
      const [approved, denied] = await Promise.all([approveReq, denyReq]);
      // Exactly one decision lands; the loser finds no pending request.
      expect([approved.status, denied.status].sort()).toEqual([200, 404]);
      const auth = await pool.query<{ status: string }>(
        'SELECT status FROM device_authorizations WHERE user_code = $1',
        [started.user_code],
      );
      expect(auth.rows[0]!.status).toBe(approved.status === 200 ? 'approved' : 'denied');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }
  });
});
