import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db/client', () => ({
  getPool: () => ({ query }),
  withTransaction: (work: (client: unknown) => unknown) => work({ query }),
}));

import { sandboxKeyGrant } from '../../sandboxes/policy';
import { sandboxesConfigured, sandboxRouter } from '../../sandboxes/runtime';
import { handleInternalSandboxRequest, sandboxTokenMatches } from './internal';
import { sandboxEndpoint } from './routes';

const id = '11111111-1111-4111-8111-111111111111';
const driveId = '33333333-3333-4333-8333-333333333333';
const root = 'http://agent-drive.test';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [], rowCount: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('sandboxKeyGrant', () => {
  it('spells the root of a dedicated drive as an unrestricted key', () => {
    expect(sandboxKeyGrant({ writePaths: ['/'], readOnly: false })).toEqual({
      scopes: ['read', 'write', 'delete'],
      writePaths: [],
    });
  });
  it('keeps a shared drive scoped to its folder', () => {
    expect(sandboxKeyGrant({ writePaths: ['/sandboxes/a'], readOnly: false }).writePaths).toEqual([
      '/sandboxes/a',
    ]);
  });
  it('gives a read-only sandbox no scope that writes', () => {
    expect(sandboxKeyGrant({ writePaths: [], readOnly: true }).scopes).toEqual(['read']);
  });
  it('never turns a missing write path into an unrestricted key', () => {
    expect(() => sandboxKeyGrant({ writePaths: [], readOnly: false })).toThrow();
  });
});

describe('sandboxEndpoint', () => {
  // Every request here is refused before any data is touched.
  afterEach(() => expect(query).not.toHaveBeenCalled());

  const call = (
    auth: { scopes: string[]; writePaths?: string[]; driveIds?: string[] },
    body: unknown,
  ) => {
    const request = new Request(`${root}/api/v1/sandboxes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return sandboxEndpoint(
      request,
      { keyId: null, accountId: 'a', agentId: 'g', writePaths: [], driveIds: [driveId], ...auth },
      ['sandboxes'],
      new URL(request.url),
    );
  };
  const delegate = { scopes: ['read', 'write', 'delete', 'delegate'] };
  const body = { name: 'pr-bot', driveId, ttlSec: 300 };

  it('refuses a key that can neither delegate nor manage', async () => {
    await expect(call({ scopes: ['read', 'write', 'delete'] }, body)).rejects.toMatchObject({
      status: 403,
    });
  });
  it('requires a TTL from a delegate key', async () => {
    await expect(call(delegate, { name: 'pr-bot', driveId })).rejects.toMatchObject({
      status: 400,
    });
  });
  it('never gives a sandbox more than the delegate key holds', async () => {
    for (const auth of [
      { ...delegate, driveIds: [] },
      { scopes: ['read', 'delegate'] },
      { ...delegate, writePaths: ['/reports'] },
    ])
      await expect(call(auth, body)).rejects.toMatchObject({ code: 'permission_denied' });
  });
  it('refuses to store a drive key for a delegate key', async () => {
    const unattended = {
      ...body,
      keyMode: 'unattended_bundle',
      unattendedDriveKey: Buffer.alloc(32, 7).toString('base64url'),
    };
    await expect(call(delegate, unattended)).rejects.toMatchObject({
      code: 'permission_denied',
      message: expect.stringContaining('manage scope'),
    });
  });
  it('refuses unknown fields, both drive options, and unattended mode without a key', async () => {
    const manage = { scopes: ['manage'] };
    for (const change of [{ extra: 1 }, { newDrive: {} }, { keyMode: 'unattended_bundle' }])
      await expect(call(manage, { ...body, ...change })).rejects.toMatchObject({ status: 400 });
  });
});

describe('a delegate key on a sandbox of its drive', () => {
  const act = (issuedBy: string, method: string, action: string) => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id,
          drive_id: driveId,
          key_scopes: ['read'],
          key_write_paths: [],
          issued_by_agent_id: issuedBy,
        },
      ],
    });
    const request = new Request(`${root}/api/v1/sandboxes/${id}/${action}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    return sandboxEndpoint(
      request,
      {
        keyId: null,
        accountId: 'a',
        agentId: 'delegate',
        scopes: ['read', 'write', 'delete', 'delegate'],
        writePaths: [],
        driveIds: [driveId],
      },
      ['sandboxes', id, action],
      new URL(request.url),
    );
  };

  it.each(['connect', 'seal', 'wake', 'stop'])(
    'cannot %s one it did not create',
    async (action) => {
      await expect(act('owner', 'POST', action)).rejects.toMatchObject({
        code: 'permission_denied',
      });
      expect(query).toHaveBeenCalledOnce(); // Only the lookup.
    },
  );
  it('cannot change unattended wake, even on its own', async () => {
    for (const method of ['POST', 'DELETE'])
      await expect(act('delegate', method, 'unattended')).rejects.toMatchObject({
        code: 'permission_denied',
      });
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('daemon callbacks', () => {
  const callback = (path: string, token?: string, method = 'POST') =>
    handleInternalSandboxRequest(
      new Request(`${root}/api/internal/sandboxes/${path}`, {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(method === 'POST' ? { body: '{}' } : {}),
      }),
    );

  it('matches only the exact token, and nothing when no hash is stored', () => {
    expect(sandboxTokenMatches('token', hash('token'))).toBe(true);
    expect(sandboxTokenMatches('Token', hash('token'))).toBe(false);
    for (const stored of [null, '', 'abc']) expect(sandboxTokenMatches('', stored)).toBe(false);
  });
  it('answers 401 without a token, for a wrong one, and for an ended sandbox', async () => {
    expect((await callback(`${id}/boot`)).status).toBe(401);
    expect((await callback(`${id}/boot`, 'token')).status).toBe(401);
    for (const stored of [hash('other'), null]) {
      query.mockResolvedValueOnce({ rows: [{ account_id: 'a', boot_token_hash: stored }] });
      expect((await callback(`${id}/heartbeat`, 'token')).status).toBe(401);
    }
  });
  it('never lets the daemon token boot or fetch a seal', async () => {
    const row = { account_id: 'a', boot_token_hash: hash('boot'), daemon_token_hash: hash('d') };
    for (const [operation, method] of [
      ['boot', 'POST'],
      ['seal', 'GET'],
    ] as const) {
      query.mockResolvedValueOnce({ rows: [row] });
      expect((await callback(`${id}/${operation}`, 'd', method)).status).toBe(401);
    }
    expect(query).toHaveBeenCalledTimes(2); // Only the lookups.
  });
  it('knows only its four routes', async () => {
    for (const [path, method] of [
      [`${id}/seal`, 'POST'],
      [`${id}/boot`, 'GET'],
      [`${id}/other`, 'POST'],
      ['not-a-uuid/boot', 'POST'],
    ] as const)
      expect((await callback(path, 'token', method)).status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('sandboxesConfigured', () => {
  it('is on only when every required setting is present', () => {
    const names = [
      'FLY_API_TOKEN',
      'FLY_ORG_SLUG',
      'FLY_SANDBOX_IMAGE',
      'FLY_ROUTER_BASE_URL',
      'FLY_ROUTER_SIGNING_SECRET',
    ];
    for (const name of names) vi.stubEnv(name, 'set');
    expect(sandboxesConfigured()).toBe(true);
    for (const name of names) {
      vi.stubEnv(name, '');
      expect(sandboxesConfigured(), name).toBe(false);
      vi.stubEnv(name, 'set');
    }
  });
});

describe('sandboxRouter', () => {
  it('accepts a bare host or a URL and always uses wss in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('FLY_ROUTER_SIGNING_SECRET', 's'.repeat(32));
    for (const base of ['router.fly.dev', 'https://router.fly.dev/', 'http://router.fly.dev']) {
      vi.stubEnv('FLY_ROUTER_BASE_URL', base);
      expect(sandboxRouter().url).toBe('wss://router.fly.dev/ws');
    }
  });
  it('fails closed on a missing or weak secret', () => {
    vi.stubEnv('FLY_ROUTER_BASE_URL', 'router.fly.dev');
    for (const secret of ['', 'short']) {
      vi.stubEnv('FLY_ROUTER_SIGNING_SECRET', secret);
      expect(() => sandboxRouter()).toThrow();
    }
  });
});
