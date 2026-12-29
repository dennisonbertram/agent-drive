import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateDeviceKeyPair,
  sealDriveKey,
  unsealDriveKey,
} from '../../../../../packages/agent-drive/src/seal.ts';

const { runtime } = vi.hoisted(() => ({
  runtime: { provider: undefined as unknown, cipher: undefined as unknown },
}));
vi.mock('../../sandboxes/runtime', () => ({
  sandboxProvider: () => runtime.provider,
  sandboxSecretCipher: () => runtime.cipher,
  sandboxImageConfig: () => ({ image: 'test-image', apiOrigin: 'http://agent-drive.test' }),
  sandboxRouter: () => ({ url: 'wss://router.test/ws', secret: 'r'.repeat(32) }),
}));

import { verifyTicket } from '../../../../../infra/sandbox-router/server.mjs';
import { billingSummary, enforceWriteBudget } from '../../billing/ledger';
import { getPool, withTransaction } from '../../db/client';
import { InMemorySandboxCipher } from '../../sandboxes/kms';
import { InMemorySandboxProvider, sandboxAppName } from '../../sandboxes/provider';
import { runSandboxMaintenance } from '../../sandboxes/reconciler';
import { runDeletionMaintenance } from '../deletion';
import { handleApiRequest, handleConsoleApiRequest } from '../handler';
import { handleInternalSandboxRequest } from './internal';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const root = 'http://agent-drive.test';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const accounts: string[] = [];
const users: string[] = [];
let fly: InMemorySandboxProvider;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const read = async (response: Response) => (await response.json()) as Json;

/** Fails with the response body, which says more than a status mismatch. */
async function expectStatus(response: Response, status: number): Promise<Json> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return text ? (JSON.parse(text) as Json) : {};
}

function init(method: string, body: unknown, headers: Record<string, string>) {
  return {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}
const api = (key: string, method: string, path: string, body?: unknown, headers = {}) =>
  handleApiRequest(
    new Request(
      `${root}/api/v1/${path}`,
      init(method, body, { ...headers, authorization: `Bearer ${key}` }),
    ),
  );
const consoleApi = (userId: string, method: string, path: string, body?: unknown) =>
  handleConsoleApiRequest(
    new Request(`${root}/api/console/${path}`, init(method, body, { origin: root })),
    userId,
    true,
  );
const daemon = (id: string, method: string, operation: string, token: string, body?: unknown) =>
  handleInternalSandboxRequest(
    new Request(
      `${root}/api/internal/sandboxes/${id}/${operation}`,
      init(method, body, { authorization: `Bearer ${token}` }),
    ),
  );

async function insertKey(
  accountId: string,
  scopes: string[],
  driveIds: string[] = [],
  writePaths: string[] = [],
) {
  const agent = await pool.query<{ id: string }>(
    'INSERT INTO agents (account_id, name) VALUES ($1, $2) RETURNING id',
    [accountId, `agent-${randomUUID()}`],
  );
  const key = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  await pool.query(
    `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, write_paths)
     VALUES ($1, $2, 'sandbox-test', $3, $4::uuid[], $5::text[], $6::text[])`,
    [accountId, agent.rows[0]!.id, hash(key), driveIds, scopes, writePaths],
  );
  return key;
}

async function fixture(plan = 'developer', spendCapCents: number | null = null) {
  const userId = `e2e_${randomUUID()}`;
  const accountId = (
    await pool.query<{ id: string }>(
      'INSERT INTO accounts (name, external_clerk_user_id) VALUES ($1, $2) RETURNING id',
      [`sandboxes-${randomUUID()}`, userId],
    )
  ).rows[0]!.id;
  accounts.push(accountId);
  users.push(hash(userId));
  await pool.query(`INSERT INTO agents (account_id, name) VALUES ($1, '__console__')`, [accountId]);
  await pool.query(
    `INSERT INTO billing_accounts (account_id, plan, subscription_status, spend_cap_cents)
     VALUES ($1, $2, $3, $4)`,
    [accountId, plan, plan === 'free' ? null : 'active', spendCapCents],
  );
  const driveId = (
    await pool.query<{ id: string }>(
      `INSERT INTO drives (account_id, name) VALUES ($1, 'workspace') RETURNING id`,
      [accountId],
    )
  ).rows[0]!.id;
  const key = await insertKey(accountId, ['read', 'write', 'delete', 'manage'], [driveId]);
  return { userId, accountId, driveId, key };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const driveSecret = Buffer.alloc(32, 7).toString('base64url');
const machine = (id: string) => fly.machines.get(sandboxAppName(id));
const row = async (id: string) =>
  (await pool.query<Json>('SELECT * FROM sandboxes WHERE id = $1', [id])).rows[0];
const report = (pendingUploads = 0, conflicts: string[] = []) => ({
  mountHealth: 'mounted',
  pendingUploads,
  conflicts,
});

async function create(owner: Fixture, name: string, extra: Json = {}) {
  const body = extra.newDrive ? extra : { driveId: owner.driveId, ...extra };
  const { sandbox } = await expectStatus(
    await api(owner.key, 'POST', 'sandboxes', { name, ...body }),
    201,
  );
  return sandbox as Json;
}

/** Plays the daemon and the browser through one boot. Returns what the daemon was handed. */
async function boot(owner: Fixture, id: string, driveId = owner.driveId) {
  const bootToken = machine(id)!.spec.bootToken;
  const { privateKey, publicKey } = await generateDeviceKeyPair();
  await expectStatus(
    await daemon(id, 'POST', 'boot', bootToken, { bootPublicKey: publicKey }),
    204,
  );
  expect((await daemon(id, 'GET', 'seal', bootToken)).status).toBe(202);
  const seen = await expectStatus(await api(owner.key, 'GET', `sandboxes/${id}`), 200);
  expect(seen.sandbox).toMatchObject({ status: 'awaiting_seal', bootPublicKey: publicKey });
  await expectStatus(
    await api(
      owner.key,
      'POST',
      `sandboxes/${id}/seal`,
      await sealDriveKey(seen.sandbox.bootPublicKey, driveId, driveSecret),
    ),
    202,
  );
  const handed = await expectStatus(await daemon(id, 'GET', 'seal', bootToken), 200);
  expect(Object.keys(handed).sort()).toEqual([
    'apiKey',
    'daemonToken',
    'driveId',
    'sealedDriveKey',
  ]);
  expect(await unsealDriveKey(privateKey, driveId, handed.sealedDriveKey)).toBe(driveSecret);
  await expectStatus(await daemon(id, 'POST', 'heartbeat', handed.daemonToken, report()), 204);
  return { bootToken, ...handed } as {
    bootToken: string;
    apiKey: string;
    daemonToken: string;
    driveId: string;
  };
}

beforeAll(async () => {
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});
beforeEach(() => {
  fly = new InMemorySandboxProvider();
  runtime.provider = fly;
  runtime.cipher = new InMemorySandboxCipher();
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  try {
    for (const table of [
      'sandboxes',
      'deletion_jobs',
      'audit_events',
      'billing_meter_reports',
      'deletion_billing_receipts',
      'billing_accounts',
    ])
      await pool.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [accounts]);
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
    await pool.query('DELETE FROM console_user_tombstones WHERE external_user_hash = ANY($1)', [
      users,
    ]);
  } finally {
    await pool.end();
  }
});

describe('create', () => {
  it('scopes the sandbox key to one folder of a shared drive (TEST-002)', async () => {
    const owner = await fixture();
    const sandbox = await create(owner, 'pr-bot');
    expect(sandbox).toMatchObject({
      status: 'starting',
      drive: { id: owner.driveId, name: 'workspace' },
      writePaths: ['/sandboxes/pr-bot'],
      dedicatedDrive: false,
    });
    expect(JSON.stringify(sandbox)).not.toMatch(/token|hash/iu);
    const { apiKey, daemonToken, bootToken } = await boot(owner, sandbox.id);
    expect(await row(sandbox.id)).toMatchObject({ status: 'running', mount_health: 'mounted' });

    const me = await expectStatus(await api(apiKey, 'GET', 'whoami'), 200);
    expect(me).toMatchObject({
      agentId: sandbox.agentId,
      writePaths: ['/sandboxes/pr-bot'],
      driveIds: [owner.driveId],
    });
    expect([...me.scopes].sort()).toEqual(['delete', 'read', 'write']);
    const agent = await pool.query('SELECT name FROM agents WHERE id = $1', [me.agentId]);
    expect(agent.rows[0].name).toBe('sandbox:pr-bot');
    const mkdir = (key: string, path: string) =>
      api(key, 'POST', `drives/${owner.driveId}/mkdir`, { path });
    // Its folder is there already: its own key could not create `/sandboxes`.
    const folders = await pool.query(
      'SELECT path FROM drive_directories WHERE drive_id = $1 ORDER BY path',
      [owner.driveId],
    );
    expect(folders.rows).toEqual([{ path: '/sandboxes' }, { path: '/sandboxes/pr-bot' }]);
    await create(owner, 'second-bot');
    expect((await mkdir(apiKey, '/sandboxes/pr-bot/out')).ok).toBe(true);
    expect((await mkdir(apiKey, '/other')).status).toBe(403);

    // The boot token ended with the first heartbeat, and no secret is stored or given to the machine.
    expect((await daemon(sandbox.id, 'POST', 'heartbeat', bootToken, report())).status).toBe(401);
    expect((await daemon(sandbox.id, 'GET', 'seal', daemonToken)).status).toBe(401);
    const stored = JSON.stringify([await row(sandbox.id), machine(sandbox.id)]);
    for (const secret of [driveSecret, apiKey, daemonToken]) expect(stored).not.toContain(secret);
    expect(await row(sandbox.id)).toMatchObject({
      boot_token_hash: null,
      pending_seal_json: null,
      daemon_token_hash: hash(daemonToken),
    });
  });

  it('refuses a write folder where a file is', async () => {
    const owner = await fixture();
    await pool.query(`INSERT INTO files (drive_id, path) VALUES ($1, '/sandboxes')`, [
      owner.driveId,
    ]);
    const body = { name: 'blocked', driveId: owner.driveId };
    expect((await api(owner.key, 'POST', 'sandboxes', body)).status).toBe(409);
    expect(fly.machines.size).toBe(0);
  });

  it('leaves nothing running when the machine cannot be recorded', async () => {
    const owner = await fixture();
    const shared = getPool();
    const query = shared.query.bind(shared) as (...args: unknown[]) => unknown;
    let failures = 0;
    let failing = 3;
    const spy = vi.spyOn(shared, 'query').mockImplementation(((...args: unknown[]) => {
      if (failing > 0 && String(args[0]).includes('SET provider_app_name')) {
        failing -= 1;
        failures += 1;
        return Promise.reject(new Error('The connection was lost.'));
      }
      return query(...args);
    }) as never);
    try {
      const body = { name: 'unrecorded', driveId: owner.driveId };
      expect((await api(owner.key, 'POST', 'sandboxes', body)).status).toBe(503);
      expect(failures).toBe(3);
      expect(fly.machines.size).toBe(0);
      const left = await pool.query('SELECT 1 FROM sandboxes WHERE account_id = $1', [
        owner.accountId,
      ]);
      expect(left.rowCount).toBe(0);
      failing = 1; // One failure is only retried.
      expect((await create(owner, 'unrecorded')).status).toBe('starting');
    } finally {
      spy.mockRestore();
    }
  });

  it('gives a read-only sandbox a key that cannot write', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'reader', { readOnly: true });
    const { apiKey } = await boot(owner, id);
    expect((await expectStatus(await api(apiKey, 'GET', 'whoami'), 200)).scopes).toEqual(['read']);
    expect(
      (await api(apiKey, 'POST', `drives/${owner.driveId}/mkdir`, { path: '/x' })).status,
    ).toBe(403);
  });

  it('creates an isolated drive the owner can open (TEST-003)', async () => {
    const owner = await fixture();
    const account = await generateDeviceKeyPair();
    const [accountKeyId, newDriveId] = [randomUUID(), randomUUID()];
    await pool.query(
      `INSERT INTO account_keys (id, account_id, format, public_key, wrapped_private_key, kdf_name,
          kdf_iterations, kdf_salt) VALUES ($1, $2, 1, $3, 'wrapped', 'PBKDF2-SHA256', 600000, 'salt')`,
      [accountKeyId, owner.accountId, account.publicKey],
    );
    const context = { salt: 'agent-drive-account-v1', label: `${accountKeyId}:${newDriveId}` };
    const newDrive = {
      driveId: newDriveId,
      name: 'sandbox-audit',
      accountKeyId,
      sealedAccountSlot: await sealDriveKey(account.publicKey, newDriveId, driveSecret, context),
    };
    const stale = await api(owner.key, 'POST', 'sandboxes', {
      name: 'audit',
      newDrive: { ...newDrive, accountKeyId: randomUUID() },
    });
    expect(stale.status).toBe(409);

    // A failed create leaves nothing behind, so the same request works afterwards.
    fly.failNext('create');
    expect((await api(owner.key, 'POST', 'sandboxes', { name: 'audit', newDrive })).status).toBe(
      503,
    );
    expect((await pool.query('SELECT 1 FROM drives WHERE id = $1', [newDriveId])).rowCount).toBe(0);

    // Unless something is already in the new drive.
    const usedId = randomUUID();
    const used = {
      ...newDrive,
      driveId: usedId,
      name: 'sandbox-used',
      sealedAccountSlot: await sealDriveKey(account.publicKey, usedId, driveSecret, {
        ...context,
        label: `${accountKeyId}:${usedId}`,
      }),
    };
    vi.spyOn(fly, 'create').mockImplementationOnce(async () => {
      await pool.query(`INSERT INTO drive_directories (drive_id, path) VALUES ($1, '/kept')`, [
        usedId,
      ]);
      throw new Error('The provider refused.');
    });
    expect(
      (await api(owner.key, 'POST', 'sandboxes', { name: 'used', newDrive: used })).status,
    ).toBe(503);
    expect((await pool.query('SELECT 1 FROM drives WHERE id = $1', [usedId])).rowCount).toBe(1);

    const sandbox = await create(owner, 'audit', { newDrive });
    expect(sandbox).toMatchObject({ dedicatedDrive: true, writePaths: ['/'] });
    const slot = await pool.query('SELECT sealed FROM account_key_slots WHERE drive_id = $1', [
      newDriveId,
    ]);
    expect(await unsealDriveKey(account.privateKey, newDriveId, slot.rows[0].sealed, context)).toBe(
      driveSecret,
    );

    const { apiKey } = await boot(owner, sandbox.id, newDriveId);
    expect(await expectStatus(await api(apiKey, 'GET', 'whoami'), 200)).toMatchObject({
      driveIds: [newDriveId],
      writePaths: [],
    });
    expect((await api(apiKey, 'POST', `drives/${newDriveId}/mkdir`, { path: '/any' })).ok).toBe(
      true,
    );
    expect((await api(apiKey, 'GET', `drives/${owner.driveId}/list`)).ok).toBe(false);
  });

  it('enforces the plan, the spend cap and concurrency', async () => {
    const free = await fixture('free');
    const refused = await api(free.key, 'POST', 'sandboxes', {
      name: 'nope',
      driveId: free.driveId,
    });
    expect(refused.status).toBe(402);
    expect(JSON.stringify(await read(refused))).toContain('plan_required');

    const capped = await fixture('developer', 0);
    expect(
      (await api(capped.key, 'POST', 'sandboxes', { name: 'capped', driveId: capped.driveId }))
        .status,
    ).toBe(402);

    // At once: without the account lock, more than five would pass the count.
    const owner = await fixture();
    const responses = await Promise.all(
      Array.from({ length: 7 }, (_, index) =>
        api(owner.key, 'POST', 'sandboxes', { name: `box-${index}`, driveId: owner.driveId }),
      ),
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([
      201, 201, 201, 201, 201, 429, 429,
    ]);
    expect(fly.machines.size).toBe(5);
  });

  it('limits how many sandboxes an account keeps, stopped ones included', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'first');
    await pool.query(
      `INSERT INTO sandboxes (account_id, agent_id, machine_id, api_key_id, name, image, status)
       SELECT account_id, agent_id, machine_id, api_key_id, 'kept-' || n, image, 'stopped'
         FROM sandboxes, generate_series(1, 49) AS n WHERE id = $1`,
      [id],
    );
    const send = () =>
      api(owner.key, 'POST', 'sandboxes', { name: 'one-more', driveId: owner.driveId });
    const refused = await expectStatus(await send(), 429);
    expect(refused.error).toMatchObject({
      code: 'rate_limited',
      detail: 'sandbox_limit_exceeded',
    });
    await pool.query(
      `UPDATE sandboxes SET status = 'deleting' WHERE account_id = $1 AND name = 'kept-1'`,
      [owner.accountId],
    );
    await expectStatus(await send(), 201);
  });

  it('returns the first sandbox when a create is repeated', async () => {
    const owner = await fixture();
    const send = (name: string, extra: Json = {}) =>
      api(
        owner.key,
        'POST',
        'sandboxes',
        { name, driveId: owner.driveId, ...extra },
        { 'idempotency-key': 'k1' },
      );
    const first = await expectStatus(await send('once'), 201);
    const second = await expectStatus(await send('once'), 201);
    expect(second.sandbox.id).toBe(first.sandbox.id);
    expect(fly.machines.size).toBe(1);
    expect((await send('other')).status).toBe(409);
    for (const change of [{ readOnly: true }, { writePath: '/other' }, { idleTimeoutSec: 600 }])
      expect((await send('once', change)).status, JSON.stringify(change)).toBe(409);
  });

  it('limits a delegate key to its own drives and sandboxes', async () => {
    const owner = await fixture();
    const all = ['read', 'write', 'delete', 'delegate'];
    const delegate = await insertKey(owner.accountId, all, [owner.driveId]);
    const stranger = await insertKey(owner.accountId, all, []);
    const body = { name: 'ci-job', driveId: owner.driveId };
    expect((await api(delegate, 'POST', 'sandboxes', body)).status).toBe(400);
    const { sandbox } = await expectStatus(
      await api(delegate, 'POST', 'sandboxes', { ...body, ttlSec: 300 }),
      201,
    );
    const headless = {
      name: 'headless',
      driveId: owner.driveId,
      ttlSec: 300,
      keyMode: 'unattended_bundle',
      unattendedDriveKey: driveSecret,
    };
    expect((await api(delegate, 'POST', 'sandboxes', headless)).status).toBe(403);
    const owned = await create(owner, 'owned');
    expect((await api(stranger, 'GET', `sandboxes/${sandbox.id}`)).status).toBe(404);
    expect((await api(delegate, 'DELETE', `sandboxes/${owned.id}?force=true`)).status).toBe(403);
    await boot(owner, owned.id);
    for (const action of ['connect', 'stop', 'wake', 'seal'])
      expect((await api(delegate, 'POST', `sandboxes/${owned.id}/${action}`, {})).status).toBe(403);
    expect(await row(owned.id)).toMatchObject({ status: 'running' });
    const unattended = `sandboxes/${sandbox.id}/unattended`;
    expect((await api(delegate, 'POST', unattended, { driveKey: driveSecret })).status).toBe(403);
    expect((await api(delegate, 'DELETE', unattended)).status).toBe(403);
    await boot(owner, sandbox.id);
    await expectStatus(await api(delegate, 'POST', `sandboxes/${sandbox.id}/connect`), 200);
    await expectStatus(await api(delegate, 'DELETE', `sandboxes/${sandbox.id}?force=true`), 200);
  });
});

describe('running', () => {
  it('signs a ticket the router accepts, for that machine only (TEST-006)', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'shell');
    expect((await api(owner.key, 'POST', `sandboxes/${id}/connect`)).status).toBe(409);
    await boot(owner, id);
    const { url, token } = await expectStatus(
      await api(owner.key, 'POST', `sandboxes/${id}/connect`, { mode: 'exec' }),
      200,
    );
    expect(url).toBe('wss://router.test/ws');
    expect(verifyTicket(token, 'r'.repeat(32))).toMatchObject({
      sandboxId: id,
      machineId: machine(id)!.ref.machineId,
      mode: 'exec',
    });
  });

  it('hands the seal over again after a lost reply, until the first heartbeat', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'retry');
    const { bootToken } = machine(id)!.spec;
    const { privateKey, publicKey } = await generateDeviceKeyPair();
    const body = { bootPublicKey: publicKey };
    await expectStatus(await daemon(id, 'POST', 'boot', bootToken, body), 204);
    await expectStatus(
      await api(
        owner.key,
        'POST',
        `sandboxes/${id}/seal`,
        await sealDriveKey(publicKey, owner.driveId, driveSecret),
      ),
      202,
    );
    const lost = await expectStatus(await daemon(id, 'GET', 'seal', bootToken), 200);
    const handed = await expectStatus(await daemon(id, 'GET', 'seal', bootToken), 200);
    expect(handed.sealedDriveKey).toEqual(lost.sealedDriveKey);
    expect(await unsealDriveKey(privateKey, owner.driveId, handed.sealedDriveKey)).toBe(
      driveSecret,
    );
    // Only the newest credentials work, and the boot can no longer change its key pair.
    expect((await api(lost.apiKey, 'GET', 'whoami')).status).toBe(401);
    expect((await api(handed.apiKey, 'GET', 'whoami')).status).toBe(200);
    expect((await daemon(id, 'POST', 'heartbeat', lost.daemonToken, report())).status).toBe(401);
    expect((await daemon(id, 'POST', 'boot', bootToken, body)).status).toBe(409);
    // The boot token cannot report the drive as ready.
    await expectStatus(await daemon(id, 'POST', 'heartbeat', bootToken, report()), 204);
    expect(await row(id)).toMatchObject({ status: 'starting', boot_token_hash: hash(bootToken) });

    await expectStatus(await daemon(id, 'POST', 'heartbeat', handed.daemonToken, report()), 204);
    expect(await row(id)).toMatchObject({
      status: 'running',
      boot_token_hash: null,
      pending_seal_json: null,
      daemon_token_hash: hash(handed.daemonToken),
    });
    expect((await daemon(id, 'GET', 'seal', bootToken)).status).toBe(401);
    await expectStatus(await daemon(id, 'POST', 'heartbeat', handed.daemonToken, report()), 204);
  });

  it('keeps a wake whose start reply was lost after the seal was fetched', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'late-reply');
    const { daemonToken } = await boot(owner, id);
    const stopped = { pendingUploads: 0, conflicts: [] };
    await expectStatus(await daemon(id, 'POST', 'idle-stopped', daemonToken, stopped), 204);
    vi.spyOn(fly, 'start').mockImplementationOnce(async (_ref, options) => {
      const bootToken = options!.bootToken!;
      const { publicKey } = await generateDeviceKeyPair();
      const body = { bootPublicKey: publicKey };
      await expectStatus(await daemon(id, 'POST', 'boot', bootToken, body), 204);
      const seal = await sealDriveKey(publicKey, owner.driveId, driveSecret);
      await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/seal`, seal), 202);
      await expectStatus(await daemon(id, 'GET', 'seal', bootToken), 200);
      throw new Error('The reply was lost.');
    });
    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/wake`), 202);
    expect(await row(id)).toMatchObject({ status: 'starting' });
  });

  it('keeps the hours paid for this month after a downgrade', async () => {
    const owner = await fixture('team');
    const seen = async () =>
      (await expectStatus(await api(owner.key, 'GET', 'sandboxes'), 200)).usage;
    // Before anything has written this month's snapshot, the current plan counts.
    expect(await seen()).toMatchObject({ hoursLimit: 1000, maxConcurrent: 25 });
    await billingSummary(owner.accountId);
    await pool.query(`UPDATE billing_accounts SET plan = 'developer' WHERE account_id = $1`, [
      owner.accountId,
    ]);
    expect(await seen()).toMatchObject({ hoursLimit: 1000, maxConcurrent: 5 });
  });

  it('flushes before it stops, and wakes with new keys (TEST-007)', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'sleeper');
    const first = await boot(owner, id);
    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/stop`), 202);
    // Its key still works until the daemon says the last upload is done.
    expect((await api(first.apiKey, 'GET', 'whoami')).status).toBe(200);
    await expectStatus(await daemon(id, 'POST', 'heartbeat', first.daemonToken, report(1)), 204);
    expect(await row(id)).toMatchObject({ status: 'stopping', pending_uploads: 1 });
    const stopped = { pendingUploads: 0, conflicts: [] };
    await expectStatus(await daemon(id, 'POST', 'idle-stopped', first.daemonToken, stopped), 204);
    expect(await row(id)).toMatchObject({
      status: 'stopped',
      boot_token_hash: null,
      daemon_token_hash: null,
    });
    expect(
      (await pool.query('SELECT ended_at FROM sandbox_usage_events WHERE sandbox_id = $1', [id]))
        .rows,
    ).toEqual([{ ended_at: expect.any(Date) }]);
    expect((await daemon(id, 'POST', 'heartbeat', first.daemonToken, report())).status).toBe(401);

    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/wake`), 202);
    const second = await boot(owner, id);
    expect(second.bootToken).not.toBe(first.bootToken);
    expect((await api(first.apiKey, 'GET', 'whoami')).status).toBe(401);
    expect((await api(second.apiKey, 'GET', 'whoami')).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: 'running' });
  });

  it('reports pending uploads and conflicts, and no poll is an operation (TEST-009)', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'busy');
    const { daemonToken } = await boot(owner, id);
    const count = async () =>
      (
        await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM audit_events WHERE account_id = $1',
          [owner.accountId],
        )
      ).rows[0]!.n;
    const before = await count();
    await expectStatus(
      await daemon(id, 'POST', 'heartbeat', daemonToken, {
        ...report(2, ['/a (conflict).md']),
        mountHealth: 'degraded',
      }),
      204,
    );
    const seen = await expectStatus(await consoleApi(owner.userId, 'GET', `sandboxes/${id}`), 200);
    expect(seen).toMatchObject({
      sandbox: {
        status: 'running',
        mountHealth: 'degraded',
        pendingUploads: 2,
        conflicts: ['/a (conflict).md'],
      },
      usage: { concurrent: 1, maxConcurrent: 5, hoursLimit: 100 },
    });
    const list = await expectStatus(await consoleApi(owner.userId, 'GET', 'sandboxes'), 200);
    expect(list.items).toHaveLength(1);
    expect(await count()).toBe(before);
  });
});

describe('unattended wake (TEST-008)', () => {
  const secrets = async (id: string) =>
    (await pool.query<Json>('SELECT * FROM sandbox_secrets WHERE sandbox_id = $1', [id])).rows;

  /** Boots with no client: the daemon alone gets a sealed key. */
  async function bootAlone(owner: Fixture, id: string) {
    const bootToken = machine(id)!.spec.bootToken;
    const { privateKey, publicKey } = await generateDeviceKeyPair();
    const start = () => daemon(id, 'POST', 'boot', bootToken, { bootPublicKey: publicKey });
    await expectStatus(await start(), 204);
    await expectStatus(await start(), 204); // A repeat after a lost reply keeps the seal.
    const handed = await expectStatus(await daemon(id, 'GET', 'seal', bootToken), 200);
    expect(await unsealDriveKey(privateKey, owner.driveId, handed.sealedDriveKey)).toBe(
      driveSecret,
    );
    await expectStatus(await daemon(id, 'POST', 'heartbeat', handed.daemonToken, report()), 204);
    return handed.daemonToken as string;
  }
  const stopped = { pendingUploads: 0, conflicts: [] };
  const alone = { unattended: true };

  it('wakes with no client online only while it is turned on', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'headless');
    const first = await boot(owner, id);
    await expectStatus(await daemon(id, 'POST', 'idle-stopped', first.daemonToken, stopped), 204);

    const refused = await api(owner.key, 'POST', `sandboxes/${id}/wake`, alone);
    expect(refused.status).toBe(409);
    expect((await read(refused)).error.detail).toBe('client_seal_required');
    expect(await row(id)).toMatchObject({ status: 'stopped' });

    const path = `sandboxes/${id}/unattended`;
    for (const driveKey of [undefined, 'short', `${driveSecret}=`, `${driveSecret.slice(0, 42)}d`])
      expect((await api(owner.key, 'POST', path, { driveKey })).status).toBe(400);
    expect(await secrets(id)).toEqual([]);
    const on = await expectStatus(
      await consoleApi(owner.userId, 'POST', path, { driveKey: driveSecret }),
      200,
    );
    expect(on.sandbox.keyMode).toBe('unattended_bundle');
    expect(JSON.stringify(on)).not.toContain(driveSecret);

    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/wake`, alone), 202);
    const daemonToken = await bootAlone(owner, id);
    expect(await row(id)).toMatchObject({ status: 'running', pending_seal_json: null });
    // Neither the database nor the machine ever holds the plaintext key.
    const [secret] = await secrets(id);
    const raw = Buffer.from(driveSecret, 'base64url');
    expect((secret!.ciphertext as Buffer).includes(raw)).toBe(false);
    expect(JSON.stringify([await row(id), machine(id)])).not.toContain(driveSecret);

    await expectStatus(await daemon(id, 'POST', 'idle-stopped', daemonToken, stopped), 204);
    const off = await expectStatus(await api(owner.key, 'DELETE', path), 200);
    expect(off.sandbox.keyMode).toBe('ephemeral_seal');
    expect(await secrets(id)).toEqual([]);
    expect((await api(owner.key, 'POST', `sandboxes/${id}/wake`, alone)).status).toBe(409);
  });

  it('can be chosen at create, and revoke deletes the stored key', async () => {
    const owner = await fixture();
    const { id, keyMode } = await create(owner, 'headless', {
      keyMode: 'unattended_bundle',
      unattendedDriveKey: driveSecret,
    });
    expect(keyMode).toBe('unattended_bundle');
    await bootAlone(owner, id);
    expect(await secrets(id)).toHaveLength(1);
    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/revoke`), 200);
    expect(await secrets(id)).toEqual([]);
    const again = await api(owner.key, 'POST', `sandboxes/${id}/unattended`, {
      driveKey: driveSecret,
    });
    expect(again.status).toBe(409);
    expect(await secrets(id)).toEqual([]);
  });

  it('does not hand over a key stored for another sandbox', async () => {
    const owner = await fixture();
    const unattended = { keyMode: 'unattended_bundle', unattendedDriveKey: driveSecret };
    const a = await create(owner, 'first', unattended);
    const b = await create(owner, 'second', unattended);
    await pool.query(
      `UPDATE sandbox_secrets SET ciphertext =
          (SELECT ciphertext FROM sandbox_secrets WHERE sandbox_id = $1) WHERE sandbox_id = $2`,
      [a.id, b.id],
    );
    const { publicKey } = await generateDeviceKeyPair();
    const body = { bootPublicKey: publicKey };
    const { bootToken } = machine(b.id)!.spec;
    expect((await daemon(b.id, 'POST', 'boot', bootToken, body)).status).toBe(503);
    expect(await row(b.id)).toMatchObject({ status: 'starting', pending_seal_json: null });
  });
});

describe('overage (TEST-014)', () => {
  it('queues exact cents once, counts them toward the cap, and keeps them after an upgrade', async () => {
    const owner = await fixture('developer', 2010);
    const customer = `cus_synthetic_${randomUUID().replaceAll('-', '')}`;
    await pool.query('UPDATE billing_accounts SET stripe_customer_id = $2 WHERE account_id = $1', [
      owner.accountId,
      customer,
    ]);
    const use = (hours: number) =>
      pool.query(
        `INSERT INTO sandbox_usage_events (account_id, sandbox_id, period_month, started_at,
            checkpointed_at, ended_at, billable_seconds)
         VALUES ($1, gen_random_uuid(), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), now(), now(), now(), $2)`,
        [owner.accountId, hours * 3600],
      );
    const queued = async () =>
      (
        await pool.query<{ cents: number }>(
          'SELECT cents::int AS cents FROM billing_meter_reports WHERE account_id = $1 ORDER BY created_at',
          [owner.accountId],
        )
      ).rows.map(({ cents }) => cents);

    await use(100);
    expect((await billingSummary(owner.accountId)).overageCents).toBe('0');
    await use(2);
    expect((await billingSummary(owner.accountId)).overageCents).toBe('10');
    await billingSummary(owner.accountId);
    expect(await queued()).toEqual([10]);
    const billed = await pool.query(
      `SELECT sum(billed_cents)::int AS cents, count(stripe_reported_at)::int AS n
         FROM sandbox_usage_events WHERE account_id = $1`,
      [owner.accountId],
    );
    expect(billed.rows[0]).toEqual({ cents: 10, n: 1 });

    const body = { name: 'capped', driveId: owner.driveId };
    expect((await api(owner.key, 'POST', 'sandboxes', body)).status).toBe(402);

    await use(1);
    expect((await billingSummary(owner.accountId)).overageCents).toBe('15');
    await pool.query(`UPDATE billing_accounts SET plan = 'team' WHERE account_id = $1`, [
      owner.accountId,
    ]);
    expect((await billingSummary(owner.accountId)).overageCents).toBe('15');
    expect(await queued()).toEqual([10, 5]);
  });
});

describe('spend cap', () => {
  it('counts running time, but lets a stopping sandbox save its last files', async () => {
    const owner = await fixture('developer', 2010);
    const { id } = await create(owner, 'flusher');
    // 100 hours recorded and 2 more since the last checkpoint: 10 cents that no report shows yet.
    await pool.query(
      `INSERT INTO sandbox_usage_events (account_id, sandbox_id, period_month, started_at,
          checkpointed_at, billable_seconds)
       VALUES ($1, gen_random_uuid(), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'),
          now() - interval '102 hours', now() - interval '2 hours', 360000)`,
      [owner.accountId],
    );
    const intent = async (key: Json) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO upload_intents (api_key_id, account_id, agent_id, drive_id, path, staging_key,
              ciphertext_size, wrapped_key, conditional_mode, expires_at)
           VALUES ($1, $2, $3, $4, '/f', $5, 1, 'wrapped', 'unconditional', now() + interval '1 hour')
           RETURNING id`,
          [key.id, owner.accountId, key.agent_id, owner.driveId, randomUUID()],
        )
      ).rows[0]!.id;
    const keyOf = async (where: string, value: string) =>
      (await pool.query<Json>(`SELECT id, agent_id FROM api_keys WHERE ${where} = $1`, [value]))
        .rows[0]!;
    const flush = await intent(await keyOf('id', (await row(id))!.api_key_id));
    const other = await intent(await keyOf('token_hash', hash(owner.key)));
    const commit = (excludeIntentId?: string) =>
      withTransaction((client) =>
        enforceWriteBudget(client, owner.accountId, {
          bytes: 1n,
          ...(excludeIntentId ? { excludeIntentId } : {}),
        }),
      );
    const refused = { code: 'payment_required' };
    await expect(commit(flush)).rejects.toMatchObject(refused);

    await pool.query(
      `UPDATE sandboxes SET status = 'stopping', last_active_at = now() WHERE id = $1`,
      [id],
    );
    await expect(commit(flush)).resolves.toBeDefined();
    await expect(commit(other)).rejects.toMatchObject(refused);
    await expect(commit()).rejects.toMatchObject(refused);

    await pool.query(
      `UPDATE sandboxes SET last_active_at = now() - interval '4 minutes' WHERE id = $1`,
      [id],
    );
    await expect(commit(flush)).rejects.toMatchObject(refused);
  });
});

describe('ending access', () => {
  it('revokes at once when the provider fails, and stops the machine later (TEST-010)', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'suspect');
    const { apiKey, daemonToken } = await boot(owner, id);
    fly.failNext('stop');
    const { sandbox } = await expectStatus(
      await api(owner.key, 'POST', `sandboxes/${id}/revoke`),
      200,
    );
    expect(sandbox.status).toBe('revoked');
    expect((await api(apiKey, 'GET', 'whoami')).status).toBe(401);
    expect((await daemon(id, 'POST', 'heartbeat', daemonToken, report())).status).toBe(401);
    expect(machine(id)!.state).toBe('started');
    await runSandboxMaintenance();
    expect(machine(id)!.state).toBe('stopped');
    expect(await row(id)).toMatchObject({ status: 'revoked', error_code: null });
  });

  it('revokes with the agent or the key it runs as', async () => {
    const owner = await fixture();
    const byAgent = await create(owner, 'by-agent');
    const byKey = await create(owner, 'by-key');
    await boot(owner, byAgent.id);
    await expectStatus(
      await consoleApi(owner.userId, 'POST', `agents/${byAgent.agentId}/revoke`, {}),
      200,
    );
    expect((await row(byKey.id))!.status).toBe('starting');
    await expectStatus(
      await api(owner.key, 'DELETE', `keys/${(await row(byKey.id))!.api_key_id}`),
      200,
    );
    for (const { id } of [byAgent, byKey]) {
      expect(await row(id)).toMatchObject({ status: 'revoked', error_code: null });
      expect(machine(id)!.state).toBe('stopped');
    }
  });

  it('revokes what a delegate created with its agent or its key', async () => {
    const owner = await fixture();
    const scopes = ['read', 'write', 'delete', 'delegate'];
    const kept = await create(owner, 'kept');
    for (const how of ['agent', 'key']) {
      const delegate = await insertKey(owner.accountId, scopes, [owner.driveId]);
      const { rows } = await pool.query<{ id: string; agent_id: string }>(
        'SELECT id, agent_id FROM api_keys WHERE token_hash = $1',
        [hash(delegate)],
      );
      const { id: keyId, agent_id: agentId } = rows[0]!;
      const { sandbox } = await expectStatus(
        await api(delegate, 'POST', 'sandboxes', {
          name: `by-${how}`,
          driveId: owner.driveId,
          ttlSec: 300,
        }),
        201,
      );
      const { apiKey } = await boot(owner, sandbox.id);
      await expectStatus(
        how === 'agent'
          ? await consoleApi(owner.userId, 'POST', `agents/${agentId}/revoke`, {})
          : await api(owner.key, 'DELETE', `keys/${keyId}`),
        200,
      );
      expect(await row(sandbox.id)).toMatchObject({ status: 'revoked', error_code: null });
      expect(machine(sandbox.id)!.state).toBe('stopped');
      expect((await api(apiKey, 'GET', 'whoami')).status).toBe(401);
    }
    expect((await row(kept.id))!.status).toBe('starting');
  });

  it('starts nothing for a key that was revoked while the request was running', async () => {
    const owner = await fixture();
    const { rows } = await pool.query<{ id: string }>(
      'SELECT id FROM api_keys WHERE token_hash = $1',
      [hash(owner.key)],
    );
    // The key is authenticated by now; encrypting the drive key is the last step before the insert.
    const cipher = new InMemorySandboxCipher();
    runtime.cipher = {
      encrypt: async (...args: Parameters<typeof cipher.encrypt>) => {
        await expectStatus(await consoleApi(owner.userId, 'DELETE', `keys/${rows[0]!.id}`), 200);
        return cipher.encrypt(...args);
      },
    };
    const response = await api(owner.key, 'POST', 'sandboxes', {
      name: 'too-late',
      driveId: owner.driveId,
      keyMode: 'unattended_bundle',
      unattendedDriveKey: driveSecret,
    });
    expect(response.status).toBe(401);
    expect(fly.machines.size).toBe(0);
    const left = await pool.query('SELECT 1 FROM sandboxes WHERE account_id = $1', [
      owner.accountId,
    ]);
    expect(left.rowCount).toBe(0);
  });

  it('will not delete unsaved files unless forced, and keeps the drive (TEST-011)', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'unsaved');
    const { apiKey, daemonToken } = await boot(owner, id);
    await expectStatus(await daemon(id, 'POST', 'heartbeat', daemonToken, report(2)), 204);
    const blocked = await api(owner.key, 'DELETE', `sandboxes/${id}`);
    expect(blocked.status).toBe(409);
    expect(JSON.stringify(await read(blocked))).toMatch(/unsaved_uploads.*"pendingUploads":2/u);
    expect(await row(id)).toMatchObject({ status: 'running' });

    fly.failNext('destroy');
    const accepted = await expectStatus(
      await api(owner.key, 'DELETE', `sandboxes/${id}?force=true`),
      202,
    );
    expect(accepted).toEqual({ id, deleted: false, status: 'deleting' });
    expect((await api(apiKey, 'GET', 'whoami')).status).toBe(401);
    await runSandboxMaintenance();
    expect(machine(id)).toBeUndefined();
    expect(await row(id)).toBeUndefined();
    const drive = await pool.query('SELECT deleting_at FROM drives WHERE id = $1', [owner.driveId]);
    expect(drive.rows).toEqual([{ deleting_at: null }]);
  });

  it('stops a clean running sandbox before deleting it', async () => {
    const owner = await fixture();
    const ids: string[] = [];
    // The second one turns out to have an unsaved file, so it stays.
    for (const pendingUploads of [0, 1]) {
      const { id } = await create(owner, `clean-${pendingUploads}`);
      const { daemonToken } = await boot(owner, id);
      await expectStatus(await api(owner.key, 'DELETE', `sandboxes/${id}`), 202);
      const last = { pendingUploads, conflicts: [] };
      await expectStatus(await daemon(id, 'POST', 'idle-stopped', daemonToken, last), 204);
      ids.push(id);
    }
    expect(await row(ids[0]!)).toBeUndefined();
    expect(await row(ids[1]!)).toMatchObject({ status: 'stopped', error_code: 'unsaved_uploads' });
  });

  it('keeps a sandbox that stopped without a last report until it is forced', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'no-report');
    await boot(owner, id);
    await expectStatus(await api(owner.key, 'DELETE', `sandboxes/${id}`), 202);
    await pool.query(
      `UPDATE sandboxes SET last_active_at = now() - interval '4 minutes' WHERE id = $1`,
      [id],
    );
    await runSandboxMaintenance();
    expect(await row(id)).toMatchObject({ status: 'stopped', error_code: 'unsaved_uploads' });
    expect((await api(owner.key, 'DELETE', `sandboxes/${id}`)).status).toBe(409);
    expect(machine(id)).toBeDefined();
    await expectStatus(await api(owner.key, 'DELETE', `sandboxes/${id}?force=true`), 200);
    expect(machine(id)).toBeUndefined();
  });

  it('remembers an unconfirmed stop through a failed wake, until it is mounted again', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'crashed');
    await boot(owner, id);
    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/stop`), 202);
    await pool.query(
      `UPDATE sandboxes SET last_active_at = now() - interval '4 minutes' WHERE id = $1`,
      [id],
    );
    await runSandboxMaintenance();
    const unsaved = { status: 'stopped', error_code: 'unsaved_uploads' };
    expect(await row(id)).toMatchObject(unsaved);

    fly.failNext('start');
    expect((await api(owner.key, 'POST', `sandboxes/${id}/wake`)).status).toBe(503);
    expect(await row(id)).toMatchObject(unsaved);
    expect((await api(owner.key, 'DELETE', `sandboxes/${id}`)).status).toBe(409);

    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/wake`), 202);
    expect(await row(id)).toMatchObject({ status: 'starting', error_code: 'unsaved_uploads' });
    await boot(owner, id);
    expect(await row(id)).toMatchObject({
      status: 'running',
      error_code: null,
      error_message: null,
    });
  });

  it('stops running sandboxes when the plan ends', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'lapsed');
    await boot(owner, id);
    await pool.query(
      `UPDATE billing_accounts SET subscription_status = 'canceled' WHERE account_id = $1`,
      [owner.accountId],
    );
    await runSandboxMaintenance();
    expect((await row(id))!.status).toBe('stopping');
    expect(machine(id)!.state).toBe('stopped');
  });

  it('removes an expired sandbox once it has flushed', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'expiring', { ttlSec: 300 });
    const { daemonToken } = await boot(owner, id);
    await pool.query(
      `UPDATE sandboxes SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    await runSandboxMaintenance();
    expect((await row(id))!.status).toBe('stopping');
    await expectStatus(
      await daemon(id, 'POST', 'idle-stopped', daemonToken, { pendingUploads: 0, conflicts: [] }),
      204,
    );
    expect(await row(id)).toBeUndefined();
    expect(machine(id)).toBeUndefined();
  });

  it('gives up on a sandbox nobody unlocked', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'forgotten');
    const { publicKey } = await generateDeviceKeyPair();
    const { bootToken } = machine(id)!.spec;
    await expectStatus(
      await daemon(id, 'POST', 'boot', bootToken, { bootPublicKey: publicKey }),
      204,
    );
    await pool.query(
      `UPDATE sandboxes SET last_active_at = now() - interval '16 minutes' WHERE id = $1`,
      [id],
    );
    await runSandboxMaintenance();
    expect(await row(id)).toMatchObject({ status: 'error', error_code: 'boot_timeout' });
    expect(machine(id)!.state).toBe('stopped');
    expect((await daemon(id, 'GET', 'seal', bootToken)).status).toBe(401);
  });
});

describe('deletion of what a sandbox depends on', () => {
  it('keeps a drive while a sandbox uses it', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'attached');
    const remove = () =>
      consoleApi(owner.userId, 'DELETE', `drives/${owner.driveId}`, { confirmation: 'workspace' });
    const blocked = await remove();
    expect(blocked.status).toBe(409);
    expect(JSON.stringify(await read(blocked))).toMatch(/sandboxes_attached.*attached/u);
    await expectStatus(await api(owner.key, 'POST', `sandboxes/${id}/revoke`), 200);
    await expectStatus(await remove(), 202);
  });

  it('destroys every machine before the account goes', async () => {
    const owner = await fixture();
    const { id } = await create(owner, 'orphan');
    const { apiKey } = await boot(owner, id);
    const queued = await expectStatus(
      await consoleApi(owner.userId, 'DELETE', 'account', { confirmation: 'DELETE MY ACCOUNT' }),
      202,
    );
    const jobId = queued.deletion.id as string;
    expect((await api(apiKey, 'GET', 'whoami')).status).toBe(401);
    expect((await row(id))!.status).toBe('deleting');
    const purge = async () => {
      await pool.query(
        'UPDATE deletion_jobs SET not_before = now(), lease_until = NULL WHERE id = $1',
        [jobId],
      );
      await runDeletionMaintenance({
        jobIds: [jobId],
        objectStore: { send: vi.fn(async () => ({})) } as unknown as S3Client,
        closeBilling: vi.fn(async () => true),
        deleteIdentity: vi.fn(async () => undefined),
        drainBilling: vi.fn(async () => {
          await pool.query(
            'UPDATE billing_meter_reports SET reported_at = now() WHERE account_id = $1',
            [owner.accountId],
          );
        }),
      });
      return (await pool.query('SELECT 1 FROM accounts WHERE id = $1', [owner.accountId])).rowCount;
    };
    fly.failNext('destroy');
    expect(await purge()).toBe(1);
    expect(machine(id)).toBeDefined();
    expect(await purge()).toBe(0);
    expect(machine(id)).toBeUndefined();
  });
});
