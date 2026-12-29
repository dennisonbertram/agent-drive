import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importCredentials } from './credentials.js';
import { deviceLogin, defaultAgentName, grantLogin } from './device.js';
import { AgentDriveApiError, AgentDriveClient } from './client.js';
import { readConfig, writeConfig } from './config.js';
import { unsealDriveKey } from './seal.js';
import { verificationCode } from './verification.js';
import { DriveCryptoError } from './crypto.js';
import {
  apiErrorLines,
  createdDriveNote,
  localKeyMap,
  pickCheckDrive,
  runCheck,
  SCOPE_HINT,
} from './check.js';

const { subtle } = webcrypto;
const text = new TextEncoder();
const b64 = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes as ArrayBuffer).toString('base64url');
const dirs: string[] = [];
const K1 = Buffer.alloc(32, 1).toString('base64url');
const K2 = Buffer.alloc(32, 2).toString('base64url');
const UID = '11111111-1111-4111-8111-111111111111';
const K9 = Buffer.alloc(32, 9).toString('base64url');
const DA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const D9 = '99999999-9999-4999-8999-999999999999';
// Deterministic valid v4-shaped UUIDs for boundary-count fixtures.
const uuid = (n: number) =>
  `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-device-'));
  dirs.push(dir);
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  return join(dir, 'config.json');
}

const start = {
  device_code: 'dev-code',
  user_code: 'BCDF-GHJK',
  verification_uri: 'https://x.test/connect',
  verification_uri_complete: 'https://x.test/connect?code=BCDF-GHJK',
  expires_in: 600,
  interval: 5,
};

type Handler = (n: number, publicKey: string) => Response | Promise<Response>;

function run(
  tokens: Handler,
  extra: {
    apiUrl?: string;
    started?: Record<string, unknown>;
    startedStatus?: number;
    now?: () => number;
    tick?: (ms: number) => void;
  } = {},
) {
  const calls: { url: string; body: Record<string, string> }[] = [];
  const out: string[] = [];
  const sleeps: number[] = [];
  let polls = 0;
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/oauth/device_authorization'))
      return json(extra.startedStatus ?? 200, extra.started ?? start);
    return tokens(polls++, calls[0]?.body.public_key ?? '');
  };
  const promise = deviceLogin({
    apiUrl: extra.apiUrl ?? 'https://x.test/api',
    name: 'bot',
    machine: 'box',
    fetch: fetcher as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      extra.tick?.(ms);
    },
    ...(extra.now ? { now: extra.now } : {}),
    log: (line) => out.push(line),
    openBrowser: false,
  });
  return { promise, calls, out, sleeps };
}

async function seal(publicKey: string, driveId: string, secret: string) {
  const agent = await subtle.importKey(
    'raw',
    Buffer.from(publicKey, 'base64url'),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: agent }, eph.privateKey, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: text.encode('agent-drive-device-v1'),
      info: text.encode(driveId),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: text.encode(driveId) },
    aes,
    text.encode(secret),
  );
  return { epk: b64(await subtle.exportKey('raw', eph.publicKey)), iv: b64(iv), ct: b64(ct) };
}

describe('device login start failures', () => {
  it('explains the login-start rate limit', async () => {
    await setup();
    const r = run(() => json(400, {}), { startedStatus: 429, started: { error: 'slow_down' } });
    await expect(r.promise).rejects.toThrow(/rate limit.*20 logins per hour.*later/u);
  });

  it('names the URL tried and the /api hint on a 404', async () => {
    await setup();
    const r = run(() => json(400, {}), {
      apiUrl: 'https://x.test',
      startedStatus: 404,
      started: { error: 'not_found' },
    });
    await expect(r.promise).rejects.toThrow(
      /https:\/\/x\.test\/oauth\/device_authorization.*normally ends in \/api/u,
    );
  });
});

describe('device login URL display', () => {
  it('strips the query from the 404 message', async () => {
    await setup();
    const r = run(() => json(400, {}), {
      apiUrl: 'https://x.test/api?token=SECRET',
      startedStatus: 404,
      started: { error: 'not_found' },
    });
    const error = await r.promise.then(
      () => '',
      (e: Error) => e.message,
    );
    expect(error).toContain('https://x.test/api/oauth/device_authorization');
    expect(error).not.toContain('SECRET');
  });
});

describe('deviceLogin', () => {
  it('polls through pending and slow_down, saves config, never prints secrets', async () => {
    const path = await setup();
    const r = run(async (n, publicKey) => {
      if (n === 0) return json(400, { error: 'authorization_pending' });
      if (n === 1) return json(400, { error: 'slow_down' });
      return json(200, {
        access_token: 'adk_SECRETTOKEN',
        token_type: 'Bearer',
        scope: 'read write',
        api_url: 'https://x.test/api',
        agent_name: 'bot',
        // The server lists the new drive in drive_ids too.
        drive_ids: [DA, DB, DC],
        new_drive_id: DC,
        sealed_drive_keys: {
          [DA]: await seal(publicKey, DA, K1),
          [DB]: { epk: 'bad', iv: 'bad', ct: 'bad' },
        },
      });
    });
    await r.promise;
    expect(r.sleeps).toEqual([5000, 5000, 10000]);
    expect(r.calls[0]?.body).toMatchObject({ client_name: 'bot', machine: 'box' });
    expect(r.calls[1]?.body).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'dev-code',
    });
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiUrl: string;
      apiKey: string;
      driveKeys: Record<string, string>;
      driveKeyOrigins: Record<string, string>;
      driveKeySources: Record<string, string>;
    };
    expect(saved.apiUrl).toBe('https://x.test/api');
    expect(saved.apiKey).toBe('adk_SECRETTOKEN');
    expect(saved.driveKeys[DA]).toBe(K1);
    expect(saved.driveKeys[DB]).toBeUndefined();
    expect(saved.driveKeys[DC]).toBeTruthy();
    expect(saved.driveKeyOrigins).toEqual({ [DA]: 'https://x.test', [DC]: 'https://x.test' });
    // The sealed key came from another agent; the new drive's key was generated here.
    expect(saved.driveKeySources).toEqual({ [DA]: 'grant', [DC]: 'generated' });
    const printed = r.out.join('\n');
    expect(printed).toContain('BCDF-GHJK');
    expect(printed).toContain('https://x.test/connect?code=BCDF-GHJK');
    // The verification code is the fingerprint of the public key this login generated — the
    // value the owner types on /connect or relays to `grant --verify`.
    const loginKey = r.calls[0]!.body.public_key as string;
    expect(printed).toContain(`Verification code: ${await verificationCode(loginKey)}`);
    expect(printed).toMatch(new RegExp(DB, 'u'));
    expect(printed).toMatch(new RegExp(`No usable key for: ${DB}\\.`, 'u'));
    for (const secret of ['adk_SECRETTOKEN', K1, saved.driveKeys[DC] ?? 'x'])
      expect(printed).not.toContain(secret);
  });

  it('constructs the approval URL from the configured origin, not the API response', async () => {
    await setup();
    const r = run(() => json(400, { error: 'access_denied' }), {
      started: {
        ...start,
        verification_uri: 'https://evil.example/\u001b[2J',
        verification_uri_complete: 'https://evil.example/\nVerification code: forged',
      },
    });
    await expect(r.promise).rejects.toThrow(/denied/u);
    expect(r.out).toContain('Open this link to approve: https://x.test/connect?code=BCDF-GHJK');
    expect(r.out.join('\n')).not.toContain('evil.example');
  });

  it('rejects a malformed server user code before printing any login details', async () => {
    await setup();
    const r = run(() => json(400, { error: 'access_denied' }), {
      started: { ...start, user_code: 'BCDF-GHJK\nVerification code: forged' },
    });
    await expect(r.promise).rejects.toThrow(/invalid.*user code/iu);
    expect(r.out).toEqual([]);
  });

  it('prints the write paths only when the key is limited', async () => {
    await setup();
    const token = (write_paths: string[]) => async () =>
      json(200, {
        access_token: 'adk_T',
        scope: 'read write',
        drive_ids: [DC],
        new_drive_id: DC,
        write_paths,
      });
    const limited = run(token(['/inbox/x', '/outputs']));
    await limited.promise;
    expect(limited.out).toContain('Writes limited to: /inbox/x, /outputs');
    // The second login sees the drive DC already has a saved key, so it is not "new" again.
    const open = run(async () =>
      json(200, {
        access_token: 'adk_T2',
        scope: 'read write',
        drive_ids: [DC],
        write_paths: [],
      }),
    );
    await open.promise;
    expect(open.out.join('\n')).not.toContain('Writes limited');
  });

  it('reports a denied request', async () => {
    await setup();
    const r = run(() => json(400, { error: 'access_denied' }));
    await expect(r.promise).rejects.toThrow(
      'The request was denied in the browser. No access was granted. ' +
        'Run the same login command again if that was a mistake.',
    );
  });

  it('reports the server denial reason when one is sent', async () => {
    await setup();
    const r = run(() =>
      json(400, {
        error: 'access_denied',
        error_description: 'The offer was withdrawn; run agent-drive login again.',
      }),
    );
    await expect(r.promise).rejects.toThrow(/offer was withdrawn/u);
  });

  it('escapes control characters in authorization error text', async () => {
    await setup();
    const r = run(() => json(400, {}), {
      startedStatus: 400,
      started: { error_description: 'Denied\nVerification code: forged\u001b[2J' },
    });
    await expect(r.promise).rejects.toThrow(/Denied\\nVerification code/u);
    expect(r.out).toEqual([]);
  });

  it('keeps polling through temporary server errors', async () => {
    await setup();
    const r = run((n) =>
      n === 0
        ? json(503, { error: { code: 'internal_error', message: 'Try again.' } })
        : n === 1
          ? new Response('<html>Bad gateway</html>', { status: 502 })
          : json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD }),
    );
    await expect(r.promise).resolves.toMatchObject({ newDriveId: DD });
    expect(r.sleeps).toEqual([5000, 5000, 5000]);
  });

  it('stops after five server errors in a row', async () => {
    await setup();
    const r = run(() => json(500, {}));
    await expect(r.promise).rejects.toThrow(/Lost contact with Agent Drive/u);
    expect(r.sleeps).toHaveLength(5);
  });

  it('reports a start response that is not a JSON object as an invalid grant', async () => {
    await setup();
    for (const [status, message] of [
      [200, /invalid login grant/u],
      [400, /refused the login request: 400/u],
    ] as const)
      await expect(
        deviceLogin({
          apiUrl: 'https://x.test/api',
          name: 'bot',
          machine: 'box',
          fetch: (async () => json(status, null)) as unknown as typeof fetch,
          log: () => undefined,
          openBrowser: false,
        }),
      ).rejects.toThrow(message);
  });

  it('reports an expired code from the server', async () => {
    await setup();
    const r = run(() => json(400, { error: 'expired_token' }));
    await expect(r.promise).rejects.toThrow(/expired/iu);
  });

  it('gives up after expires_in without server help', async () => {
    await setup();
    // A fake clock that the injected sleep advances makes the wall-clock deadline deterministic:
    // real time never passes, yet the grant still expires.
    let clock = 1_000_000;
    const r = run(() => json(400, { error: 'authorization_pending' }), {
      now: () => clock,
      tick: (ms) => {
        clock += ms;
      },
    });
    await expect(r.promise).rejects.toThrow(/expired/iu);
    expect(r.sleeps.length).toBeLessThanOrEqual(121);
  });

  it('rejects a non-loopback http API URL without sending a request', async () => {
    const fetcher = vi.fn();
    await expect(
      deviceLogin({
        apiUrl: 'http://example.com/api',
        name: 'bot',
        machine: 'box',
        fetch: fetcher as unknown as typeof fetch,
        log: () => undefined,
        openBrowser: false,
      }),
    ).rejects.toThrow(/HTTPS/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('allows loopback http and refuses redirects', async () => {
    const fetcher = vi.fn(async () => json(500, {}));
    await expect(
      deviceLogin({
        apiUrl: 'http://127.0.0.1:3100/api',
        name: 'bot',
        machine: 'box',
        fetch: fetcher as unknown as typeof fetch,
        log: () => undefined,
        openBrowser: false,
      }),
    ).rejects.toThrow(/refused/);
    expect((fetcher.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({
      redirect: 'error',
    });
  });

  it('saves the login URL, not a server-supplied api_url', async () => {
    const path = await setup();
    const r = run(() =>
      json(200, {
        access_token: 'adk_T',
        api_url: 'http://evil.example/api',
        drive_ids: [DD],
        new_drive_id: DD,
      }),
    );
    await r.promise;
    const saved = JSON.parse(await readFile(path, 'utf8')) as { apiUrl: string };
    expect(saved.apiUrl).toBe('https://x.test/api');
  });

  it('sends known_drive_ids from saved keys for the same origin only', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'k',
        driveKeys: { [DA]: K1, [DB]: K2 },
        driveKeyOrigins: { [DA]: 'https://x.test', [DB]: 'https://x.test' },
      }),
    );
    const same = run(() => json(200, { access_token: 't', drive_ids: [DA] }));
    await same.promise;
    expect(same.calls[0]?.body.known_drive_ids).toEqual([DA, DB]);
    const other = run(() => json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD }), {
      apiUrl: 'https://other.test/api',
    });
    await other.promise;
    expect(other.calls[0]?.body.known_drive_ids).toBeUndefined();
  });

  it('sends known_drive_ids for a key imported from a recovery file', async () => {
    const path = await setup();
    await writeFile(path, JSON.stringify({ apiUrl: 'https://x.test/api', apiKey: 'k' }));
    await importCredentials(
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: UID, key: K1 }),
      'file',
    );
    const r = run(() => json(200, { access_token: 't', drive_ids: [UID] }));
    await r.promise;
    expect(r.calls[0]?.body.known_drive_ids).toEqual([UID]);
  });

  it('sends known_drive_ids by per-key origin when no apiUrl or apiKey is saved', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({ driveKeys: { [DA]: K1 }, driveKeyOrigins: { [DA]: 'https://x.test' } }),
    );
    const r = run(() => json(200, { access_token: 't', drive_ids: [DA] }));
    await r.promise;
    expect(r.calls[0]?.body.known_drive_ids).toEqual([DA]);
  });

  it('migrates legacy keys without origins to the saved apiUrl origin', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({ apiUrl: 'https://x.test/api', apiKey: 'k', driveKeys: { [DA]: K1 } }),
    );
    const same = run(() => json(200, { access_token: 't', drive_ids: [DA] }));
    await same.promise;
    expect(same.calls[0]?.body.known_drive_ids).toEqual([DA]);
    expect(same.out.join('\n')).toContain(`Usable drives: ${DA}`);
    const saved = JSON.parse(await readFile(path, 'utf8')) as { driveKeyOrigins: unknown };
    expect(saved.driveKeyOrigins).toEqual({ [DA]: 'https://x.test' });
    await writeFile(
      path,
      JSON.stringify({ apiUrl: 'https://x.test/api', apiKey: 'k', driveKeys: { [DA]: K1 } }),
    );
    const other = run(() => json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD }), {
      apiUrl: 'https://other.test/api',
    });
    await other.promise;
    expect(other.calls[0]?.body.known_drive_ids).toBeUndefined();
  });

  it('fails with the contract message when no granted drive has a key, but keeps the config', async () => {
    const path = await setup();
    const r = run(() => json(200, { access_token: 'adk_T', drive_ids: [D9] }));
    await expect(r.promise).rejects.toThrow(
      "Login finished but this agent has no usable drive key. Run `agent-drive login` again; the owner's approval will create a drive for this agent.",
    );
    expect(JSON.parse(await readFile(path, 'utf8')).apiKey).toBe('adk_T');
  });

  it('counts a granted drive whose key is already saved as usable', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [D9]: K9 },
        driveKeyOrigins: { [D9]: 'https://x.test' },
      }),
    );
    const r = run(() => json(200, { access_token: 't', drive_ids: [D9] }));
    await r.promise;
    expect(r.out.join('\n')).toContain(`Usable drives: ${D9}`);
  });

  it('sends the saved key as a bearer header only to the saved origin', async () => {
    const path = await setup();
    await writeFile(path, JSON.stringify({ apiUrl: 'https://x.test/api', apiKey: 'adk_OLD' }));
    const headers: Record<string, string>[] = [];
    const go = (apiUrl: string) =>
      deviceLogin({
        apiUrl,
        name: 'bot',
        machine: 'box',
        fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
          headers.push(init?.headers as Record<string, string>);
          return String(url).endsWith('/oauth/device_authorization')
            ? json(200, start)
            : json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD });
        }) as typeof fetch,
        sleep: async () => undefined,
        log: () => undefined,
        openBrowser: false,
      });
    await go('https://x.test/api');
    expect(headers[0]?.authorization).toBe('Bearer adk_OLD');
    expect(headers[1]?.authorization).toBeUndefined();
    await writeFile(path, JSON.stringify({ apiUrl: 'https://x.test/api', apiKey: 'adk_OLD' }));
    headers.length = 0;
    await go('https://other.test/api');
    expect(headers[0]?.authorization).toBeUndefined();
  });

  describe('when the saved key no longer matches the approved agent', () => {
    const stale = () =>
      json(400, {
        error: 'access_denied',
        error_description: 'The previous key was revoked; run agent-drive login again.',
      });
    async function login(token: (attempt: number) => Response) {
      const path = await setup();
      await writeFile(
        path,
        JSON.stringify({
          apiUrl: 'https://x.test/api',
          apiKey: 'adk_OLD',
          driveKeys: { [D9]: K9 },
          driveKeyOrigins: { [D9]: 'https://x.test' },
        }),
      );
      const original = await readFile(path, 'utf8');
      const starts: (string | null)[] = [];
      const out: string[] = [];
      const promise = deviceLogin({
        apiUrl: 'https://x.test/api',
        name: 'bot',
        machine: 'box',
        fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
          if (String(url).endsWith('/oauth/device_authorization')) {
            starts.push(new Headers(init?.headers).get('authorization'));
            return json(200, start);
          }
          return token(starts.length);
        }) as typeof fetch,
        sleep: async () => undefined,
        log: (line) => out.push(line),
        openBrowser: false,
      });
      return { path, original, starts, out, promise };
    }

    it('starts one fresh login without the saved key and keeps the drive keys', async () => {
      const r = await login((attempt) =>
        attempt === 1 ? stale() : json(200, { access_token: 'adk_NEW', drive_ids: [D9] }),
      );
      await r.promise;
      expect(r.starts).toEqual(['Bearer adk_OLD', null]);
      expect(r.out).toContain(
        'Your saved key no longer matches this account, so signing in fresh.',
      );
      expect(r.out.filter((line) => line.startsWith('Open this link'))).toHaveLength(2);
      const saved = JSON.parse(await readFile(r.path, 'utf8'));
      expect(saved.apiKey).toBe('adk_NEW');
      expect(saved.driveKeys[D9]).toBe(K9);
      expect(r.out.join('\n')).not.toContain('adk_');
    });

    it('surfaces a second denial instead of looping, and leaves the config alone', async () => {
      const r = await login(() => stale());
      await expect(r.promise).rejects.toThrow(/previous key was revoked/u);
      expect(r.starts).toEqual(['Bearer adk_OLD', null]);
      expect(await readFile(r.path, 'utf8')).toBe(r.original);
    });
  });

  it('does not send or count keys from another origin, or malformed (a missing origin is migrated)', async () => {
    const path = await setup();
    const good = '11111111-2222-4333-8444-555555555555';
    const other = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const unknown = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const bad = 'dddddddd-eeee-4fff-8000-000000000000';
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'k',
        driveKeys: { [good]: K1, [other]: K2, [unknown]: K9, [bad]: 'K' },
        driveKeyOrigins: {
          [good]: 'https://x.test',
          [other]: 'https://other.test',
          [bad]: 'https://x.test',
        },
      }),
    );
    const r = run(() => json(200, { access_token: 't', drive_ids: [good, other, unknown, bad] }));
    await r.promise;
    expect(r.calls[0]?.body.known_drive_ids).toEqual([good, unknown]);
    expect(r.out.join('\n')).toContain(`Usable drives: ${good}, ${unknown}\n`);
  });

  it('caps the default name at 64 characters', () => {
    vi.stubEnv('AGENT_DRIVE_MACHINE', 'h'.repeat(200));
    expect(defaultAgentName()).toHaveLength(64);
    expect(defaultAgentName().endsWith(' agent')).toBe(true);
  });

  it('defaults the agent name to "<machine> agent"', () => {
    vi.stubEnv('AGENT_DRIVE_MACHINE', 'laptop');
    expect(defaultAgentName()).toBe('laptop agent');
  });

  it('rejects malformed drive records in the token response', async () => {
    await setup();
    const bad: Record<string, unknown>[] = [
      { drive_ids: ['not-a-uuid'] },
      { drive_ids: [DA, DA] },
      // Mixed-case aliases of one UUID must not bypass duplicate detection.
      { drive_ids: [DA, DA.toUpperCase()] },
      { drive_ids: 'not-an-array' },
      { drive_ids: [DA], new_drive_id: 'not-a-uuid' },
      { drive_ids: [DA], new_drive_id: DB },
      { drive_ids: [DA], sealed_drive_keys: { [DB]: {} } },
      { drive_ids: [DA], new_drive_id: DA, sealed_drive_keys: { [DA]: {} } },
      { sealed_drive_keys: { [DA]: {} } },
      { drive_ids: [DA], sealed_drive_keys: [] },
      // RFC 4122 versions 1-5 only, matching the API's uuid() contract.
      { drive_ids: ['aaaaaaaa-aaaa-0aaa-8aaa-aaaaaaaaaaaa'] },
      { drive_ids: ['aaaaaaaa-aaaa-6aaa-8aaa-aaaaaaaaaaaa'] },
      { drive_ids: ['aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'] },
      { drive_ids: ['aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa'] },
      { drive_ids: ['aaaaaaaa-aaaa-faaa-8aaa-aaaaaaaaaaaa'] },
      { drive_ids: ['aaaaaaaa-aaaa-4aaa-0aaa-aaaaaaaaaaaa'] },
      { drive_ids: ['aaaaaaaa-aaaa-4aaa-caaa-aaaaaaaaaaaa'] },
      // The API approves at most 100 drives plus the new one (101 ids): 102 is beyond it.
      { drive_ids: Array.from({ length: 102 }, (_, i) => uuid(i + 1)) },
    ];
    for (const fields of bad) {
      const r = run(() => json(200, { access_token: 't', ...fields }));
      await expect(r.promise).rejects.toThrow(/invalid login response/iu);
    }
    await expect(readConfig()).resolves.toEqual({});
  });

  it('refuses to replace a saved key with a different key from the login', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [DA]: K2 },
        driveKeyOrigins: { [DA]: 'https://x.test' },
      }),
    );
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_NEW',
        drive_ids: [DA],
        sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
      }),
    );
    await expect(r.promise).rejects.toThrow(/different key|refus/iu);
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey?: string;
      driveKeys: Record<string, string>;
    };
    expect(saved.apiKey).toBeUndefined();
    expect(saved.driveKeys[DA]).toBe(K2);
  });

  it('refuses a saved UUID that belongs to a different origin, even with the same key', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        driveKeys: { [DA]: K1 },
        driveKeyOrigins: { [DA]: 'https://other.test' },
      }),
    );
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_T',
        drive_ids: [DA],
        sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
      }),
    );
    await expect(r.promise).rejects.toThrow(/origin|refus/iu);
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey?: string;
      driveKeys: Record<string, string>;
      driveKeyOrigins: Record<string, string>;
    };
    expect(saved.apiKey).toBeUndefined();
    expect(saved.driveKeys[DA]).toBe(K1);
    expect(saved.driveKeyOrigins[DA]).toBe('https://other.test');
  });

  it('accepts a re-login that returns the same key for the same origin', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'adk_OLD',
        driveKeys: { [DA]: K1 },
        driveKeyOrigins: { [DA]: 'https://x.test' },
      }),
    );
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_NEW',
        drive_ids: [DA, DC],
        new_drive_id: DC,
        sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
      }),
    );
    await r.promise;
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey: string;
      driveKeys: Record<string, string>;
    };
    expect(saved.apiKey).toBe('adk_NEW');
    expect(saved.driveKeys[DA]).toBe(K1);
    expect(saved.driveKeys[DC]).toBeTruthy();
  });

  it('saves none of the result when one drive of several conflicts', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [DB]: K2 },
        driveKeyOrigins: { [DB]: 'https://x.test' },
      }),
    );
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_NEW',
        drive_ids: [DA, DB],
        sealed_drive_keys: {
          [DA]: await seal(publicKey, DA, K1),
          [DB]: await seal(publicKey, DB, K1),
        },
      }),
    );
    await expect(r.promise).rejects.toThrow(/different key|refus/iu);
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey?: string;
      driveKeys: Record<string, string>;
    };
    expect(saved.apiKey).toBeUndefined();
    expect(saved.driveKeys).toEqual({ [DB]: K2 });
  });

  it('detects a config write that lands after polling starts', async () => {
    const path = await setup();
    const r = run(async (n, publicKey) => {
      if (n === 0) {
        // A competing writer saves a different key for DA while our first poll is in flight.
        await writeConfig({
          driveKeys: { [DA]: K2 },
          driveKeyOrigins: { [DA]: 'https://x.test' },
        });
        return json(200, {
          access_token: 'adk_NEW',
          drive_ids: [DA],
          sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
        });
      }
      return json(400, { error: 'authorization_pending' });
    });
    await expect(r.promise).rejects.toThrow(/different key|refus|changed/iu);
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey?: string;
      driveKeys: Record<string, string>;
    };
    expect(saved.driveKeys[DA]).toBe(K2);
    expect(saved.apiKey).toBeUndefined();
  });

  it('canonicalizes mixed-case UUIDs before membership and key checks', async () => {
    const path = await setup();
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_T',
        // The API stores lowercase UUIDs, but a hostile or buggy response could send any case.
        drive_ids: [DA.toUpperCase(), DB],
        new_drive_id: DB.toUpperCase(),
        sealed_drive_keys: { [DA.toUpperCase()]: await seal(publicKey, DA, K1) },
      }),
    );
    await r.promise;
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      driveKeys: Record<string, string>;
      driveKeyOrigins: Record<string, string>;
    };
    expect(saved.driveKeys[DA]).toBe(K1);
    expect(Object.keys(saved.driveKeys).every((id) => id === id.toLowerCase())).toBe(true);
    expect(saved.driveKeyOrigins[DA]).toBe('https://x.test');
    expect(r.out.join('\n')).toContain(`Usable drives: ${DA}, ${DB}`);
  });

  it('unseals a legacy drive key whose AAD used the original uppercase spelling', async () => {
    const path = await setup();
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_T',
        drive_ids: [DA],
        // A legacy server sealed with the drive id's original uppercase bytes as HKDF info
        // and AES-GCM AAD: only that spelling authenticates. The saved record stays canonical.
        sealed_drive_keys: { [DA.toUpperCase()]: await seal(publicKey, DA.toUpperCase(), K1) },
      }),
    );
    await r.promise;
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      driveKeys: Record<string, string>;
    };
    expect(saved.driveKeys).toEqual({ [DA]: K1 });
  });

  it('fails closed when the config holds case variants of one drive id', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [DA]: K1, [DA.toUpperCase()]: K2 },
        driveKeyOrigins: { [DA]: 'https://x.test', [DA.toUpperCase()]: 'https://x.test' },
      }),
    );
    const r = run(() => json(200, { access_token: 't', drive_ids: [DA] }));
    await expect(r.promise).rejects.toThrow(/case variants/iu);
    // The collision is detected before any request is sent.
    expect(r.calls).toHaveLength(0);
    const saved = JSON.parse(await readFile(path, 'utf8')) as { apiKey?: string };
    expect(saved.apiKey).toBeUndefined();
  });

  it('normalizes a saved uppercase drive id on re-login instead of duplicating it', async () => {
    const path = await setup();
    // A config written before canonicalization (or by hand) can hold an uppercase UUID. The
    // lowercase seal in the login response is the same drive: the write must collapse them to
    // one canonical entry, not persist both spellings.
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'adk_OLD',
        driveKeys: { [DA.toUpperCase()]: K1 },
        driveKeyOrigins: { [DA.toUpperCase()]: 'https://x.test' },
        driveKeySources: { [DA.toUpperCase()]: 'generated' },
        keyBackup: { [DA.toUpperCase()]: { at: '2024-01-01T00:00:00.000Z', method: 'file' } },
      }),
    );
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_NEW',
        drive_ids: [DA],
        sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
      }),
    );
    await r.promise;
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey: string;
      driveKeys: Record<string, string>;
      driveKeyOrigins: Record<string, string>;
      driveKeySources: Record<string, string>;
      keyBackup: Record<string, unknown>;
    };
    expect(saved.apiKey).toBe('adk_NEW');
    expect(saved.driveKeys).toEqual({ [DA]: K1 });
    expect(saved.driveKeyOrigins).toEqual({ [DA]: 'https://x.test' });
    expect(Object.keys(saved.driveKeySources)).toEqual([DA]);
    expect(Object.keys(saved.keyBackup)).toEqual([DA]);
    // A subsequent login sees exactly one canonical record and does not trip the collision
    // guard that two persisted spellings would cause.
    const again = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_NEWER',
        drive_ids: [DA],
        sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
      }),
    );
    await again.promise;
    const resaved = JSON.parse(await readFile(path, 'utf8')) as {
      driveKeys: Record<string, string>;
    };
    expect(resaved.driveKeys).toEqual({ [DA]: K1 });
  });

  it('reconciles case-variant keyBackup metadata instead of failing the login write', async () => {
    const path = await setup();
    // Backup records are reconcilable metadata: two spellings of one drive id can carry
    // different {at, method} values written by different releases. The login's writeConfig
    // must collapse them to the newest valid record under the canonical id — not die on a
    // case-variant collision the way identity records do.
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'adk_OLD',
        driveKeys: { [DA]: K1 },
        driveKeyOrigins: { [DA]: 'https://x.test' },
        driveKeySources: { [DA]: 'generated' },
        keyBackup: {
          [DA]: { at: '2024-01-01T00:00:00.000Z', method: 'env' },
          [DA.toUpperCase()]: { at: '2024-06-01T00:00:00.000Z', method: 'file' },
        },
      }),
    );
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_NEW',
        drive_ids: [DA],
        sealed_drive_keys: { [DA]: await seal(publicKey, DA, K1) },
      }),
    );
    await r.promise;
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      keyBackup: Record<string, { at: string; method: string }>;
    };
    expect(saved.keyBackup).toEqual({
      [DA]: { at: '2024-06-01T00:00:00.000Z', method: 'file' },
    });
  });

  it('rejects a token response without a usable access token or with malformed fields', async () => {
    await setup();
    for (const fields of [
      {},
      { access_token: '' },
      { access_token: 42 },
      // Tokens that cannot travel in an Authorization header are rejected before they can
      // overwrite saved credentials.
      { access_token: '   ' },
      { access_token: 'has space' },
      { access_token: 'tok\nen' },
      { access_token: 'tok\té' },
      { access_token: 't', drive_ids: 'nope' },
      { access_token: 't', drive_ids: [DA], write_paths: 'x' },
      { access_token: 't', drive_ids: [DA], scope: 7 },
      { access_token: 't', drive_ids: [DA], api_url: 9 },
    ]) {
      const r = run(() => json(200, fields));
      await expect(r.promise).rejects.toThrow(/invalid login response/iu);
    }
    await expect(readConfig()).resolves.toEqual({});
  });

  it('rejects a token response that resolves after the deadline', async () => {
    await setup();
    let clock = 1_000_000;
    let markPollStarted!: () => void;
    const pollStarted = new Promise<void>((resolve) => {
      markPollStarted = resolve;
    });
    let resolveToken!: (response: Response) => void;
    const fetcher = async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/oauth/device_authorization'))
        return json(200, { ...start, expires_in: 10, interval: 5 });
      markPollStarted();
      return new Promise<Response>((resolve) => {
        resolveToken = resolve;
      });
    };
    const promise = deviceLogin({
      apiUrl: 'https://x.test/api',
      name: 'bot',
      machine: 'box',
      fetch: fetcher as typeof fetch,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      log: () => undefined,
      openBrowser: false,
    });
    await pollStarted;
    // The grant expires while the token request is still in flight; its late success must not
    // reach the config write.
    clock += 60_000;
    resolveToken(json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD }));
    await expect(promise).rejects.toThrow(/expired/iu);
    await expect(readConfig()).resolves.toEqual({});
  });

  it('fails fast when a device endpoint returns an oversized body', async () => {
    await setup();
    const r = run(() => new Response('x'.repeat(600 * 1024), { status: 200 }));
    await expect(r.promise).rejects.toThrow(/byte limit|exceeds/iu);
    expect(r.sleeps).toEqual([5000]);
  });

  it('accepts the maximum legitimate response: 101 drive ids, 100 seals, 16 write paths', async () => {
    await setup();
    const ids = Array.from({ length: 101 }, (_, i) => uuid(i + 1));
    const r = run(async (_n, publicKey) =>
      json(200, {
        access_token: 'adk_T',
        drive_ids: ids,
        new_drive_id: ids[100],
        // Sealed entries only cover non-new drives; unusable seals are skipped, not fatal.
        sealed_drive_keys: Object.fromEntries(
          ids.slice(0, 100).map((id) => [id, { epk: 'bad', iv: 'bad', ct: 'bad' }]),
        ),
        write_paths: Array.from({ length: 16 }, (_, i) => `/w${i}/${'p'.repeat(1019)}`),
      }),
    );
    await r.promise;
  });

  it.each<[string, Record<string, unknown>]>([
    [
      '101 sealed drive keys',
      {
        sealed_drive_keys: Object.fromEntries(
          Array.from({ length: 101 }, (_, i) => [uuid(i + 1), { epk: 'e', iv: 'i', ct: 'c' }]),
        ),
      },
    ],
    ['17 write paths', { write_paths: Array.from({ length: 17 }, (_, i) => `/p${i}`) }],
    ['a 1025-character write path', { write_paths: ['/' + 'p'.repeat(1024)] }],
    ['an empty write path', { write_paths: [''] }],
    ['a non-string write path', { write_paths: [42] }],
  ])('rejects %s beyond the API contract', async (_label, extra) => {
    await setup();
    const fields: Record<string, unknown> = {
      access_token: 't',
      drive_ids: [DA],
      new_drive_id: DA,
      ...extra,
    };
    if (extra.sealed_drive_keys !== undefined) {
      // Seal entries must name listed non-new drives; pad drive_ids so the count check is
      // what rejects, not membership.
      fields.drive_ids = Array.from({ length: 101 }, (_, i) => uuid(i + 1));
      delete fields.new_drive_id;
      fields.sealed_drive_keys = Object.fromEntries(
        (fields.drive_ids as string[]).map((id) => [id, { epk: 'e', iv: 'i', ct: 'c' }]),
      );
    }
    const r = run(() => json(200, fields));
    await expect(r.promise).rejects.toThrow(/invalid login response/iu);
  });

  it('rejects the whole write when a reused saved key changes during polling', async () => {
    const path = await setup();
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [DA]: K1 },
        driveKeyOrigins: { [DA]: 'https://x.test' },
      }),
    );
    const r = run(async (n) => {
      if (n === 0) {
        // The response carries no sealed entry for DA, so its saved key is reused — but a
        // competing writer replaces that key while approval is pending.
        await writeConfig({
          driveKeys: { [DA]: K2 },
          driveKeyOrigins: { [DA]: 'https://x.test' },
        });
        return json(200, { access_token: 'adk_NEW', drive_ids: [DA] });
      }
      return json(400, { error: 'authorization_pending' });
    });
    await expect(r.promise).rejects.toThrow(/changed while approval was pending/iu);
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      apiKey?: string;
      driveKeys: Record<string, string>;
    };
    expect(saved.apiKey).toBeUndefined();
    expect(saved.driveKeys).toEqual({ [DA]: K2 });
  });

  it('rejects non-finite or out-of-range expiry and interval values', async () => {
    await setup();
    for (const expires_in of [
      0,
      -5,
      600.5,
      601,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '600',
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const r = run(() => json(400, {}), { started: { ...start, expires_in } });
      await expect(r.promise).rejects.toThrow(/invalid/iu);
      expect(r.sleeps).toEqual([]);
    }
    // JSON cannot carry NaN or Infinity; non-number, non-positive, and non-safe-integer
    // interval values are what the API could send. Unsafe values are rejected, never clamped.
    for (const interval of ['fast', true, {}, [5], 0.5, 0, -5, Number.MAX_SAFE_INTEGER + 1]) {
      const r = run(() => json(400, {}), { started: { ...start, interval } });
      await expect(r.promise).rejects.toThrow(/invalid/iu);
      expect(r.sleeps).toEqual([]);
    }
  });

  it('honors server poll intervals above 60 seconds', async () => {
    const token = () => json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD });
    for (const [interval, expected] of [
      [5, 5000],
      [120, 120_000],
      [500, 500_000],
    ] as const) {
      await setup();
      const r = run(token, { started: { ...start, interval, expires_in: 600 } });
      await r.promise;
      expect(r.sleeps).toEqual([expected]);
    }
  });

  it('adds a full 5 seconds on slow_down even beyond the old 60-second cap', async () => {
    await setup();
    const r = run(
      async (n) => {
        if (n === 0) return json(400, { error: 'slow_down' });
        return json(200, { access_token: 't', drive_ids: [DD], new_drive_id: DD });
      },
      { started: { ...start, interval: 59, expires_in: 600 } },
    );
    await r.promise;
    // 59s initial interval, then slow_down raises it to 64s — never clamped back to 60.
    expect(r.sleeps).toEqual([59_000, 64_000]);
  });

  it('stops without sleeping when the next permitted poll would exceed the deadline', async () => {
    await setup();
    let clock = 1_000_000;
    const sleeps: number[] = [];
    let polls = 0;
    const fetcher = async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/oauth/device_authorization'))
        return json(200, { ...start, expires_in: 10, interval: 5 });
      polls += 1;
      // The poll response is slow: it consumes wall-clock budget without advancing the
      // grant's own interval schedule.
      clock += 3000;
      return json(400, { error: 'authorization_pending' });
    };
    await expect(
      deviceLogin({
        apiUrl: 'https://x.test/api',
        name: 'bot',
        machine: 'box',
        fetch: fetcher as typeof fetch,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        now: () => clock,
        log: () => undefined,
        openBrowser: false,
      }),
    ).rejects.toThrow(/expired/iu);
    // The grant schedule still permits a second poll at t=10s, but wall time ran out at
    // t=8s after the first slow poll: that poll could never complete, so no truncated
    // sleep toward the deadline happens — the loop stops immediately.
    expect(sleeps).toEqual([5000]);
    expect(polls).toBe(1);
  });

  it('aborts a stalled token fetch when the deadline expires', async () => {
    await setup();
    const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/oauth/device_authorization'))
        return json(200, { ...start, expires_in: 2, interval: 1 });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      });
    };
    const began = Date.now();
    await expect(
      deviceLogin({
        apiUrl: 'https://x.test/api',
        name: 'bot',
        machine: 'box',
        fetch: fetcher as typeof fetch,
        sleep: async () => undefined,
        log: () => undefined,
        openBrowser: false,
      }),
    ).rejects.toThrow(/expired/iu);
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 15_000);
});

describe('check and key helpers', () => {
  it('whoami localDriveKeys reports which authorized drives have a key', async () => {
    expect(await localKeyMap(['a', 'b'], async (id) => (id === 'a' ? 'K' : undefined))).toEqual({
      a: true,
      b: false,
    });
    expect(await localKeyMap(null, async () => 'K')).toEqual({});
  });

  it('picks the only keyed drive, or requires --drive', () => {
    expect(pickCheckDrive(undefined, ['a', 'b'], { a: true, b: false })).toBe('a');
    expect(() => pickCheckDrive(undefined, ['a', 'b'], { a: true, b: true })).toThrow(/--drive/u);
    expect(() => pickCheckDrive(undefined, ['a'], { a: false })).toThrow(/no usable drive key/iu);
    expect(() => pickCheckDrive('z', ['a'], { a: true })).toThrow(/no key/iu);
    expect(pickCheckDrive('a', ['a', 'b'], { a: true, b: true })).toBe('a');
  });

  function fake(readBack: (b: Uint8Array) => Uint8Array) {
    let sent: Uint8Array = new Uint8Array();
    return {
      put: vi.fn(async (_d: string, _p: string, bytes: Uint8Array, o: unknown) => {
        sent = bytes;
        expect(o).toEqual({ mode: 'overwrite' });
        return {} as never;
      }),
      get: vi.fn(async () => ({ bytes: readBack(sent) }) as never),
      recent: vi.fn(async () => ({ items: [], nextCursor: null }) as never),
      list: vi.fn(async () => ({ items: [], nextCursor: null }) as never),
    };
  }

  it('check succeeds when the bytes round-trip', async () => {
    const c = fake((b) => b);
    expect(await runCheck(c, 'd1')).toBe('check ok drive=d1');
    expect(c.put.mock.calls[0]?.[1]).toBe('/.agent-drive/check.txt');
  });

  it('check fails on a mismatch', async () => {
    await expect(
      runCheck(
        fake(() => new Uint8Array([1])),
        'd1',
      ),
    ).rejects.toThrow(/mismatch/iu);
  });

  it('check downloads the newest file from the recent feed and fails if it cannot be decrypted', async () => {
    const ev = (path: string, operation = 'put') => ({ path, operation });
    const items = [ev('/.agent-drive/check.txt'), ev('/gone', 'delete'), ev('/new'), ev('/old')];
    const base = fake((b) => b);
    const gets: string[] = [];
    const c = {
      ...base,
      recent: async () => ({ items }) as never,
      // list's first page would hold only an older file the key still opens
      list: async () =>
        ({ items: [{ path: '/a-old', createdAt: '2026-01-01T00:00:00Z' }] }) as never,
      get: vi.fn(async (_d: string, path: string) => {
        gets.push(path);
        if (path === '/new') throw new DriveCryptoError('decryption_failed', 'bad');
        return { bytes: new Uint8Array() } as never;
      }),
    };
    await expect(runCheck(c, 'd1')).rejects.toThrow(
      'This drive key cannot decrypt existing files.',
    );
    expect(gets).toEqual(['/new']);
    expect(base.put).not.toHaveBeenCalled();
    const ok = {
      ...base,
      recent: c.recent,
      get: vi.fn(async (d: string, path: string) =>
        path === '/new'
          ? ({ bytes: new Uint8Array() } as never)
          : (base.get as (d: string, p: string) => Promise<never>)(d, path),
      ),
    };
    expect(await runCheck(ok as never, 'd1')).toBe('check ok drive=d1');
  });

  it('check surfaces a permission error', async () => {
    const c = {
      put: async () => {
        throw new AgentDriveApiError(
          'permission_denied',
          403,
          'The API key lacks the "write" scope.',
        );
      },
      get: async () => ({}) as never,
      recent: async () => ({ items: [] }) as never,
      list: async () => ({ items: [] }) as never,
    };
    await expect(runCheck(c, 'd1')).rejects.toThrow('lacks the "write" scope');
  });

  it('check writes its file under the first write path', async () => {
    const c = fake((b) => b);
    const ok = await runCheck(c, 'd1', { scopes: ['read', 'write'], writePaths: ['/inbox/x'] });
    expect(ok).toBe('check ok drive=d1');
    expect(c.put.mock.calls[0]?.[1]).toBe('/inbox/x/.agent-drive/check.txt');
  });

  describe('read-only check', () => {
    const readOnly = { scopes: ['read'], writePaths: [] };
    const gone = () => new AgentDriveApiError('not_found', 404, 'gone');
    const files = (...paths: string[]) => paths.map((path) => ({ path }));
    function reader(pages: string[][], get: (path: string) => Promise<unknown>) {
      return {
        ...fake((b) => b),
        list: vi.fn(async (_d: string, _p: unknown, _l: unknown, cursor?: string) => {
          const index = cursor ? Number(cursor) : 0;
          return {
            items: files(...pages[index]!),
            nextCursor: index + 1 < pages.length ? String(index + 1) : null,
          } as never;
        }),
        get: vi.fn(async (_d: string, path: string) => get(path) as never),
      };
    }

    it('skips a candidate deleted since listing and never writes', async () => {
      const c = reader([['/a', '/b']], async (path) => {
        if (path === '/a') throw gone();
        return { bytes: new Uint8Array() };
      });
      expect(await runCheck(c, 'd1', readOnly)).toBe('check ok drive=d1 (read-only)');
      expect(c.put).not.toHaveBeenCalled();
    });

    it('continues to the next page when page one is all stale, and skips the check file', async () => {
      const c = reader([['/.agent-drive/check.txt', '/a'], ['/b']], async (path) => {
        if (path !== '/b') throw gone();
        return { bytes: new Uint8Array() };
      });
      expect(await runCheck(c, 'd1', readOnly)).toBe('check ok drive=d1 (read-only)');
      expect(c.get.mock.calls.map((call) => call[1])).toEqual(['/a', '/b']);
    });

    it('is not verified when nothing can be decrypted', async () => {
      const c = reader([['/a'], []], async () => {
        throw gone();
      });
      await expect(runCheck(c, 'd1', readOnly)).rejects.toThrow(/^check not verified drive=d1:/u);
      await expect(
        runCheck(
          reader([[]], async () => ({})),
          'd1',
          readOnly,
        ),
      ).rejects.toThrow(/not verified/u);
    });

    it('reports a key that cannot decrypt', async () => {
      const c = reader([['/a']], async () => {
        throw new DriveCryptoError('decryption_failed', 'bad');
      });
      await expect(runCheck(c, 'd1', readOnly)).rejects.toThrow(
        'This drive key cannot decrypt existing files.',
      );
    });
  });

  it('omits the scope hint for a write-path denial', () => {
    const denied = new AgentDriveApiError(
      'permission_denied',
      403,
      'The API key may only write under /inbox/x.',
    );
    expect(apiErrorLines(denied)).toEqual(['The API key may only write under /inbox/x.']);
  });

  it('drive create note has no key and names the config path', () => {
    const note = createdDriveNote('/c/config.json');
    expect(note).toBe('Drive key saved to /c/config.json; back it up.');
  });

  it('appends the reconnect hint only for permission_denied', () => {
    const denied = new AgentDriveApiError(
      'permission_denied',
      403,
      'The API key lacks the "write" scope.',
    );
    expect(apiErrorLines(denied)).toEqual([
      'The API key lacks the "write" scope.',
      'Run `agent-drive login` again to reconnect, or ask the owner for a key with that scope.',
    ]);
    expect(apiErrorLines(new AgentDriveApiError('not_found', 404, 'nope'))).toEqual(['nope']);
  });

  it('names the approval option for a delegate-scope denial only', () => {
    const lines = (message: string) =>
      apiErrorLines(new AgentDriveApiError('permission_denied', 403, message));
    expect(lines('The API key needs the delegate scope.')).toEqual([
      'The API key needs the delegate scope.',
      'Run `agent-drive login --name <name>` again with this agent\'s name; on the approval page, open Details and tick "Let this agent add other agents to its drives" before approving.',
    ]);
    expect(lines('The API key lacks the "delegate" scope.')[1]).toMatch(
      /^Run `agent-drive login --name <name>` again/u,
    );
    expect(lines('The API key needs the write scope.')[1]).toBe(SCOPE_HINT);
  });

  it('tells the conflict loser what to do for each state', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const lines = (
      state: 'exists' | 'changed' | 'trashed' | 'absent',
      currentVersionId?: string | null,
    ) => apiErrorLines(new AgentDriveApiError('conflict', 409, 'msg', { state, currentVersionId }));
    for (const state of ['exists', 'changed'] as const)
      expect(lines(state, id)).toEqual([
        'msg',
        `Current version: ${id}. Read the file again, merge your change, then retry with --if-version ${id}.`,
      ]);
    expect(lines('trashed', id)).toEqual([
      'msg',
      'The file is in the trash: restore it with "restore <path>" or write with --overwrite.',
    ]);
    expect(lines('absent', null)).toEqual([
      'msg',
      'There is no file at this path now; write it without --if-version.',
    ]);
  });
});

describe('grantLogin', () => {
  const GRANTER_TOKEN = 'adk_GRANTERTOKEN';
  async function grant(
    options: Partial<Parameters<typeof grantLogin>[0]> = {},
    scopes = ['read', 'write', 'delegate'],
    observed?: { posts: string[]; client_name?: string; machine?: string; created_at?: string },
  ) {
    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const publicKey = b64(await subtle.exportKey('raw', pair.publicKey));
    const verify = await verificationCode(publicKey);
    const bodies: string[] = [];
    const out: string[] = [];
    const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) bodies.push(String(init.body));
      if (init?.method === 'POST') observed?.posts.push(String(init.body ?? ''));
      if (String(url).endsWith('/whoami'))
        return json(200, {
          accountId: 'a',
          agentId: 'g',
          keyId: 'k',
          scopes,
          writePaths: ['/inbox'],
          driveIds: ['d1'],
        });
      if (String(url).endsWith('/device/BCDF-GHJK'))
        return json(200, {
          user_code: 'BCDF-GHJK',
          client_name: observed?.client_name ?? 'newbot',
          machine: observed?.machine ?? 'box',
          created_at: observed?.created_at ?? '2026-01-01T00:00:00Z',
          expires_at: 'x',
          public_key: publicKey,
        });
      return json(200, { status: 'offered', revision: 1 });
    };
    const client = new AgentDriveClient({
      apiUrl: 'https://x.test/api',
      apiKey: GRANTER_TOKEN,
      fetch: fetcher as typeof fetch,
    });
    await grantLogin({
      code: 'bcdf-ghjk',
      verify,
      client,
      config: { driveKeys: { d1: K1 }, driveKeyOrigins: { d1: 'https://x.test' } },
      log: (line) => out.push(line),
      ...options,
    });
    return { pair, bodies, out, verify };
  }

  it('seals the key to the request public key, posts it, and prints no key', async () => {
    const r = await grant();
    const posted = JSON.parse(r.bodies[0]!) as {
      driveId: string;
      scopes: string[];
      writePaths: string[];
      sealedDriveKey: { epk: string; iv: string; ct: string };
    };
    expect(posted).toMatchObject({
      driveId: 'd1',
      scopes: ['read', 'write'],
      writePaths: ['/inbox'],
    });
    expect(await unsealDriveKey(r.pair.privateKey, 'd1', posted.sealedDriveKey)).toBe(K1);
    const everything = [...r.bodies, ...r.out].join('\n');
    expect(everything).not.toContain(K1);
    expect(everything).not.toContain(GRANTER_TOKEN);
    expect(r.out[0]).toBe('Request from newbot on box, made 2026-01-01T00:00:00Z.');
    expect(r.out[1]).toContain('https://x.test/connect?code=BCDF-GHJK');
  });

  it('escapes control characters in service-returned request details', async () => {
    const r = await grant({}, ['read', 'write', 'delegate'], {
      posts: [],
      client_name: 'bot\nVerification code: forged',
      machine: 'box\u001b[2J',
      created_at: 'today\r\nforged',
    });
    expect(r.out[0]).toContain('\\nVerification code: forged');
    expect(r.out.join('')).not.toMatch(/[\r\n\u001b]/u);
  });

  it('defaults to read only with --read-only and refuses defaults the key cannot grant', async () => {
    const r = await grant({ readOnly: true });
    expect(JSON.parse(r.bodies[0]!).scopes).toEqual(['read']);
    await expect(grant({}, ['read', 'delegate'])).rejects.toThrow(/pass --scope/);
  });

  it('refuses a drive key saved for another origin and posts nothing', async () => {
    const posts: string[] = [];
    const client = new AgentDriveClient({
      apiUrl: 'https://evil.test/api',
      apiKey: GRANTER_TOKEN,
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') posts.push(String(init.body));
        return json(200, {});
      }) as typeof fetch,
    });
    const config = { driveKeys: { d1: K1 }, driveKeyOrigins: { d1: 'https://x.test' } };
    await expect(
      grantLogin({
        code: 'BCDF-GHJK',
        verify: 'a1b2 c3d4 e5f6 7890',
        client,
        config,
        drive: 'd1',
        log: () => undefined,
      }),
    ).rejects.toThrow(/no drive key for d1/);
    await expect(
      grantLogin({
        code: 'BCDF-GHJK',
        verify: 'a1b2 c3d4 e5f6 7890',
        client,
        config: { driveKeys: { d1: K1 } },
        log: () => undefined,
      }),
    ).rejects.toThrow(/drive key/);
    expect(posts).toEqual([]);
  });

  it('refuses to seal when --verify does not match the request public key, and posts nothing', async () => {
    // The negative case for recipient binding: a substituted key (or a wrong code relayed by
    // the human) must stop the seal before the offer is posted.
    const posts: string[] = [];
    await expect(grant({ verify: 'a1b2 c3d4 e5f6 7890' }, undefined, { posts })).rejects.toThrow(
      /verification code does not match/,
    );
    expect(posts).toEqual([]);
  });

  it('refuses a malformed --verify before the request is even fetched', async () => {
    await expect(grant({ verify: 'not-a-code' })).rejects.toThrow(/Pass --verify/);
  });

  it('names the pairing code when no pending login exists for it', async () => {
    const client = new AgentDriveClient({
      apiUrl: 'https://x.test/api',
      apiKey: GRANTER_TOKEN,
      fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith('/whoami'))
          return json(200, {
            accountId: 'a',
            agentId: 'g',
            keyId: 'k',
            scopes: ['read', 'write', 'delegate'],
            writePaths: [],
            driveIds: ['d1'],
          });
        if (String(url).endsWith('/device/BCDF-GHJK'))
          return json(404, {
            error: { code: 'not_found', message: 'Device request not found.' },
          });
        return json(404, { error: { code: 'not_found', message: 'not found' } });
      }) as typeof fetch,
    });
    await expect(
      grantLogin({
        code: 'BCDF-GHJK',
        verify: 'a1b2 c3d4 e5f6 7890',
        client,
        config: { driveKeys: { d1: K1 }, driveKeyOrigins: { d1: 'https://x.test' } },
        log: () => undefined,
      }),
    ).rejects.toThrow(
      'No pending login with pairing code BCDF-GHJK. Check the code the other agent printed, or ask it to run login again.',
    );
  });

  it('summarizes the offer from scopes and paths', async () => {
    expect((await grant({ readOnly: true })).out[1]).toContain('(read; no writes)');
    expect((await grant({ readOnly: true, writePaths: ['/x'] })).out[1]).toContain(
      '(read; no writes)',
    );
    expect((await grant({ writePaths: ['/a', '/b'] })).out[1]).toContain(
      '(read write; writes under /a, /b)',
    );
    expect((await grant({}, ['read', 'write', 'delegate'])).out[1]).toContain(
      '(read write; writes under /inbox)',
    );
  });
});
