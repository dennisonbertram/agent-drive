// Adversarial inputs for the sandbox client, the --redact scrubber and the MCP sandbox tools. Every
// random value comes from a seeded generator, so a failure repeats.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDriveClient, type FetchLike } from './client.js';
import { driveKeyEnvironmentName, writeConfig } from './config.js';
import { generateDriveKey } from './crypto.js';
import { createMcpServer } from './mcp.js';
import { createMountWriteback } from './mount-writeback.js';
import {
  formatFields,
  formatSandboxList,
  MAX_TTL_SEC,
  MIN_TTL_SEC,
  parseTtl,
  redactSandbox,
  SandboxClient,
  type Sandbox,
} from './sandbox.js';
import {
  apiError,
  DRIVE_ID,
  fakeSandboxApi,
  SANDBOX_ID,
  sandboxRecord,
  TOKEN,
  type FakeCall,
} from './sandbox-test-server.js';
import { generateDeviceKeyPair, unsealDriveKey, type SealedDriveKey } from './seal.js';

const KEY = generateDriveKey();
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  process.exitCode = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** mulberry32 */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  /** An integer from 0 to `max` - 1. */
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: ArrayLike<T>): T => items[int(items.length)]!;
  const chars = (alphabet: string, length: number) => {
    const all = [...alphabet];
    return Array.from({ length }, () => pick(all)).join('');
  };
  return { int, pick, chars };
}
type Random = ReturnType<typeof random>;

const HEX = '0123456789abcdef';
const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const BASE64URL = `${ALPHANUMERIC}-_`;

function clientFor(fetch: FetchLike, options = {}) {
  const client = new AgentDriveClient({ apiUrl: 'https://x.test/api', apiKey: 'tok', fetch });
  return new SandboxClient(client, { pollMs: 0, ...options });
}

const seals = (calls: FakeCall[]) => calls.filter((call) => call.path.endsWith('/seal'));

describe('parseTtl', () => {
  it('accepts only plain digits with an optional m or h, inside the range', () => {
    for (const [value, seconds] of [
      ['60', 60],
      ['060', 60],
      ['1m', 60],
      ['1440m', 86_400],
      ['24h', 86_400],
      ['86400', 86_400],
      [' 2h\n', 7200],
      ['\u00a060\ufeff', 60],
    ] as const)
      expect(parseTtl(value), JSON.stringify(value)).toBe(seconds);
    for (const bad of [
      ...['', ' ', '\t\n', 'm', 'h', '0', '00', '-0', '0m', '0h', '-60', '+60', '-1h', '--60'],
      ...['59', '59s', '60s', '86400s', '86401s', '86401', '24h1s', '25h', '1441m', '1h30m'],
      ...['60.0', '60.', '.5h', '1.5h', '1,000', '1_000', '1e3', '1E3', '0x3c', '0b111100', '0o74'],
      ...['999999999999', '9'.repeat(400), '0000060', '9007199254740993', 'NaN', 'Infinity'],
      ...['null', 'undefined', '[60]', '1d', '1w', '2H', '60M', '2hh', '2 h', '6 0', '60;id'],
      ...[
        '٦٠',
        '६०',
        '６０',
        '𝟔𝟎',
        '⁶⁰',
        '60\u200b',
        '60\0',
        '\x0060',
        '6\x000',
        '60\n60',
        '$(id)',
      ],
    ])
      expect(() => parseTtl(bad), JSON.stringify(bad)).toThrow(/^--ttl must be/u);
  });

  it('agrees with a character-by-character reading of 1,000 random values', () => {
    const read = (raw: string) => {
      const value = raw.trim();
      const unit = value.endsWith('h') ? 3600 : value.endsWith('m') ? 60 : 1;
      const digits = unit === 1 ? value : value.slice(0, -1);
      if (digits.length < 1 || digits.length > 6) return undefined;
      let seconds = 0;
      for (let index = 0; index < digits.length; index += 1) {
        const digit = digits.charCodeAt(index) - 48;
        if (digit < 0 || digit > 9) return undefined;
        seconds = seconds * 10 + digit;
      }
      seconds *= unit;
      return seconds >= MIN_TTL_SEC && seconds <= MAX_TTL_SEC ? seconds : undefined;
    };
    const rng = random(0x7713);
    let accepted = 0;
    for (let index = 0; index < 1000; index += 1) {
      const value =
        index % 2
          ? `${rng.int(10 ** (1 + rng.int(7)))}${rng.pick(['', 'm', 'h', 's', 'hm', ' '])}`
          : rng.chars('0123456789mhs.-+eExX_ \t\0٠６', rng.int(9));
      const expected = read(value);
      if (expected === undefined)
        expect(() => parseTtl(value), JSON.stringify(value)).toThrow(/^--ttl must be/u);
      else {
        expect(parseTtl(value), JSON.stringify(value)).toBe(expected);
        accepted += 1;
      }
    }
    // Both branches were exercised.
    expect(accepted).toBeGreaterThan(50);
    expect(accepted).toBeLessThan(950);
  });
});

// ------------------------------------------------------------------ --redact

const uuid = (rng: Random) => [8, 4, 4, 4, 12].map((length) => rng.chars(HEX, length)).join('-');

const SECRETS: Record<string, (rng: Random) => string> = {
  bundle: (rng) => `adcred1.${rng.chars(BASE64URL, 80 + rng.int(200))}`,
  'API key': (rng) => `adk_${rng.chars(HEX, 64)}`,
  'live API key': (rng) => `adk_live_${rng.chars(ALPHANUMERIC, 32)}`,
  'drive key': (rng) => rng.chars(BASE64URL, 43),
  UUID: uuid,
  'upper-case UUID': (rng) => uuid(rng).toUpperCase(),
  'bare UUID': (rng) => uuid(rng).replaceAll('-', ''),
  'https URL': (rng) => `https://${rng.chars(HEX, 12)}.example.test/v1/${rng.chars(HEX, 14)}?a=b`,
  'wss URL': (rng) => `wss://${rng.chars(HEX, 12)}.fly.test:8443/ws?ticket=${rng.chars(HEX, 14)}`,
  'machine ID': (rng) => rng.chars(HEX, 14),
};
/** Text around a secret, as error messages and logs have it. */
const AROUND: ((secret: string) => string)[] = [
  (secret) => secret,
  (secret) => `Failed at ${secret} while mounting`,
  (secret) => `{"value":"${secret}"}`,
  (secret) => `(${secret})`,
  (secret) => `key=${secret}&next=1`,
  (secret) => `first\n${secret}\r\nlast`,
  (secret) => `\0${secret}\0`,
  (secret) => `<${secret}>,[${secret}]`,
  (secret) => `é${secret} 🔑${secret}`,
];

/** Fails when any 12 characters of a secret are still in the text. */
function expectNoTrace(text: string, secrets: string[]) {
  for (const secret of secrets)
    for (let start = 0; start + 12 <= secret.length; start += 1) {
      const part = secret.slice(start, start + 12);
      if (text.includes(part)) expect.fail(`"${part}" of ${secret} survived in ${text}`);
    }
  expect(text).not.toMatch(/:\/\//u);
  expect(text).not.toMatch(/[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}/iu);
}

describe('redactSandbox', () => {
  it('leaves no part of a secret from any free-text or identifying field', () => {
    const rng = random(0x5ec7e7);
    const kinds = Object.values(SECRETS);
    for (let index = 0; index < 300; index += 1) {
      const secrets: string[] = [];
      const hidden = () => {
        const secret = kinds[(index + secrets.length) % kinds.length]!(rng);
        secrets.push(secret);
        return rng.pick(AROUND)(secret);
      };
      const record = {
        ...sandboxRecord({
          id: hidden(),
          name: hidden(),
          status: 'error',
          errorCode: hidden(),
          errorMessage: `${hidden()} ${hidden()}`,
          agentId: hidden(),
          drive: { id: hidden(), name: hidden() },
          mountPath: hidden(),
          writePaths: [hidden(), hidden()],
          bootPublicKey: hidden(),
          conflicts: [`/${hidden()}`, `/notes/${hidden()}.md`],
        }),
        // A field a later API version may add.
        flyMachine: hidden(),
      } as Sandbox;
      const safe = redactSandbox(record);
      expect(safe).toMatchObject({ status: 'error', conflictCount: 2 });
      expectNoTrace(JSON.stringify(safe), secrets);
      const printed = formatFields(safe);
      expectNoTrace(printed, secrets);
      expect(printed).not.toMatch(/[\0-\x09\x0b-\x1f\x7f-\x9f]/u);
    }
  });

  // Fields with a fixed set of values or a timestamp are redacted too: the API may send anything.
  for (const field of [
    'status',
    'keyMode',
    'size',
    'mountHealth',
    'mountHealthUpdatedAt',
    'expiresAt',
    'runningSince',
    'lastActiveAt',
    'createdAt',
  ] as const)
    it(`redacts a secret that the API returns in ${field}`, () => {
      const secret = SECRETS['API key']!(random(1));
      const record = sandboxRecord({ [field]: secret } as Partial<Sandbox>);
      expectNoTrace(JSON.stringify(redactSandbox(record)), [secret]);
    });

  // There is no word boundary after a letter, a digit or "_". The "m" that ends a terminal color
  // code is such a letter.
  for (const [prefix, kind] of [
    ['\x1b[31m', 'https URL'],
    ['url_', 'https URL'],
    ['1', 'wss URL'],
    ['machine_', 'machine ID'],
  ] as const)
    it(`redacts a ${kind} right after ${JSON.stringify(prefix)}`, () => {
      const secret = SECRETS[kind]!(random(2));
      const record = sandboxRecord({ errorMessage: `Failed: ${prefix}${secret}` });
      expectNoTrace(JSON.stringify(redactSandbox(record)), [secret]);
    });

  // Too short for the 32-character rule, so matched by prefix.
  for (const secret of ['adk_live_a1b2c3d4e5f6', 'adcred1.eyJ2IjoxLCJhcGk'])
    it(`redacts the short token ${secret}`, () => {
      const record = sandboxRecord({ errorMessage: `Refused ${secret}` });
      expectNoTrace(JSON.stringify(redactSandbox(record)), [secret]);
    });
});

async function runCli(argv: string[], fetch: FetchLike) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-sandbox-fuzz-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  for (const name of ['CREDENTIALS', 'API_URL', 'API_KEY', 'KEY', 'ACCOUNT_KEY_FINGERPRINT'])
    vi.stubEnv(`AGENT_DRIVE_${name}`, '');
  await writeConfig({
    apiUrl: 'https://x.test/api',
    apiKey: 'tok',
    driveKeys: { [DRIVE_ID]: KEY },
    driveKeyOrigins: { [DRIVE_ID]: 'https://x.test' },
  });
  vi.stubGlobal('fetch', fetch);
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'agent-drive', 'sandbox', ...argv]);
  vi.resetModules();
  const mod = (await import('./cli.js')) as { done?: Promise<void> };
  await mod.done;
  return { out: out.join(''), err: err.join(''), exitCode: process.exitCode ?? 0 };
}

describe('agent-drive sandbox status --redact', () => {
  const secrets = Object.values(SECRETS).map((make, index) => make(random(100 + index)));
  const failing = () =>
    fakeSandboxApi({
      intercept: () => apiError(500, 'internal_error', `Failed: ${secrets.join(' ')}`),
    });

  it('prints no secret as text or JSON', async () => {
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord({
        status: 'error',
        errorCode: 'mount_failed',
        errorMessage: secrets.join(' '),
        conflicts: secrets.map((secret) => `/${secret}`),
      }),
    });
    for (const flags of [[], ['--json']]) {
      const result = await runCli(['status', 'pr-bot', '--redact', ...flags], api.fetch);
      expect(result.exitCode, result.err).toBe(0);
      expect(result.out).toContain('mount_failed');
      expectNoTrace(result.out + result.err, [...secrets, SANDBOX_ID, DRIVE_ID]);
    }
  });

  it('prints nothing on stdout when the API fails', async () => {
    const result = await runCli(['status', 'pr-bot', '--redact'], (await failing()).fetch);
    expect(result).toMatchObject({ exitCode: 1, out: '' });
  });

  it('redacts the error message when the API fails', async () => {
    const result = await runCli(['status', 'pr-bot', '--redact'], (await failing()).fetch);
    expectNoTrace(result.err, secrets);
  });

  it('refuses a bad --ttl before any request', async () => {
    const api = await fakeSandboxApi({});
    for (const ttl of ['1e3', '86401s', '-60']) {
      const result = await runCli(['create', 'pr-bot', `--ttl=${ttl}`], api.fetch);
      expect(result.exitCode, ttl).toBe(1);
      expect(result.err, ttl).toMatch(/--ttl must be/u);
    }
    expect(api.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ a hostile or broken service

describe('SandboxClient against a hostile service', () => {
  it('stops listing when cursors alternate', async () => {
    let calls = 0;
    const { usage } = await clientFor((await fakeSandboxApi({})).fetch).list();
    const api = clientFor(async () => {
      calls += 1;
      if (calls > 10) throw new Error('The listing did not stop.');
      return Response.json({ items: [], nextCursor: calls % 2 ? 'a' : 'b', usage });
    });
    await expect(api.list()).resolves.toEqual({ items: [], usage });
    expect(calls).toBe(3);
  });

  it('prints no control character from any column of the list', async () => {
    const { usage } = await clientFor((await fakeSandboxApi({})).fetch).list();
    const evil = '\x1b]0;x\x07\n\x9b2J';
    const record = {
      ...sandboxRecord({ name: evil, drive: { id: DRIVE_ID, name: evil }, expiresAt: evil }),
      status: evil,
      mountHealth: evil,
      pendingUploads: evil,
    } as unknown as Sandbox;
    const hostileUsage = { ...usage, periodMonth: evil };
    for (const items of [[record], []])
      expect(formatSandboxList(items, hostileUsage)).not.toMatch(/[\0-\x09\x0b-\x1f\x7f-\x9f]/u);
    // The header, one row and the usage line.
    expect(formatSandboxList([record], hostileUsage).trimEnd().split('\n')).toHaveLength(3);
  });

  it('never seals again once the boot key is swapped, whatever came before', async () => {
    const [first, second] = [await generateDeviceKeyPair(), await generateDeviceKeyPair()];
    const waiting = sandboxRecord({ status: 'awaiting_seal', bootPublicKey: first.publicKey });
    const reply = (sandbox: unknown, status = 200) => Response.json({ sandbox }, { status });
    const lost = (): Response => {
      throw new TypeError('fetch failed');
    };
    const sealReplies = [
      () => reply(waiting, 202),
      () => apiError(409, 'conflict', 'It booted again.'),
      () => apiError(429, 'rate_limited', 'Slow down.'),
      () => apiError(500, 'internal_error', 'Failed.'),
      () => apiError(503, 'internal_error', 'Try again.'),
      () => new Response('{"sandbox":{"id"', { status: 202 }),
      lost,
    ];
    const polls = [
      () => reply(waiting),
      () => reply({ ...waiting, bootPublicKey: null }),
      () => reply({ ...waiting, status: 'starting' }),
      () => apiError(429, 'rate_limited', 'Slow down.'),
      () => apiError(503, 'internal_error', 'Try again.'),
      () => new Response('{"sandbox":', { status: 200 }),
      lost,
    ];
    const rng = random(0xb007);
    for (let index = 0; index < 60; index += 1) {
      // In the first rounds the swap comes with the very next poll.
      const before = index < sealReplies.length ? 0 : rng.int(5);
      const sealReply = sealReplies[index % sealReplies.length]!;
      let polled = 0;
      let swapped = false;
      let sealedAfterSwap = 0;
      const api = await fakeSandboxApi({
        sandbox: waiting,
        intercept: ({ path }) => {
          if (path.endsWith('/seal')) {
            if (swapped) sealedAfterSwap += 1;
            return sealReply();
          }
          polled += 1;
          if (polled <= before) return rng.pick(polls)();
          swapped = true;
          return reply({ ...waiting, bootPublicKey: second.publicKey });
        },
      });
      await expect(clientFor(api.fetch).unlock(waiting, KEY), `round ${index}`).rejects.toThrow(
        /restarted while it was starting/u,
      );
      expect(sealedAfterSwap, `round ${index}`).toBe(0);
      const sent = seals(api.calls);
      expect(sent.length).toBeGreaterThan(0);
      if (before === 0) expect(sent).toHaveLength(1);
      for (const { body } of sent)
        expect(
          await unsealDriveKey(first.privateKey, DRIVE_ID, body as unknown as SealedDriveKey),
        ).toBe(KEY);
      expect(JSON.stringify(api.calls)).not.toContain(KEY);
    }
  });

  it('sends nothing to a boot key that is not a P-256 point', async () => {
    const { publicKey } = await generateDeviceKeyPair();
    const point = (fill: number, length = 65) =>
      Buffer.concat([Buffer.from([4]), Buffer.alloc(length - 1, fill)]).toString('base64url');
    const rng = random(0xbad);
    const keys: unknown[] = [
      ...['A', 'AAAA', '=', ' ', '\0', 'null', '../../etc/passwd', 'A'.repeat(87)],
      ...['A'.repeat(100_000), point(0), point(0xff), point(1, 64), point(1, 66)],
      ...[`${publicKey}=`, `${publicKey}\n`, ` ${publicKey}`, `${publicKey}A`, KEY],
      ...[42, true, {}, [publicKey], { key: publicKey }],
    ];
    for (let index = 0; index < 40; index += 1) {
      const at = rng.int(publicKey.length);
      const other = rng.pick([...BASE64URL].filter((char) => char !== publicKey[at]));
      keys.push(publicKey.slice(0, 1 + rng.int(publicKey.length - 1)));
      keys.push(publicKey.slice(0, at) + other + publicKey.slice(at + 1));
    }
    for (const bootPublicKey of keys) {
      const waiting = sandboxRecord({
        status: 'awaiting_seal',
        bootPublicKey: bootPublicKey as string,
      });
      const api = await fakeSandboxApi({ sandbox: waiting });
      const label = JSON.stringify(bootPublicKey).slice(0, 120);
      await expect(clientFor(api.fetch).unlock(waiting, KEY), label).rejects.toThrow();
      expect(api.calls, label).toEqual([]);
    }
  });

  it('sends no key for an unknown status, a missing drive or a malformed record', async () => {
    const { publicKey } = await generateDeviceKeyPair();
    for (const change of [
      ...['', 'RUNNING', 'awaiting_seal ', '__proto__', 'deleting', 'revoked', null, 1, {}].map(
        (status) => ({ status }),
      ),
      { drive: null },
      { drive: undefined },
    ]) {
      const record = {
        ...sandboxRecord({ status: 'awaiting_seal', bootPublicKey: publicKey }),
        ...change,
      } as Sandbox;
      const api = await fakeSandboxApi({ sandbox: record });
      const label = JSON.stringify(change);
      await expect(clientFor(api.fetch).unlock(record, KEY), label).rejects.toMatchObject({
        code: 'sandbox_failed',
      });
      expect(api.calls, label).toEqual([]);
    }
  });

  const BROKEN_BODIES = [
    '',
    '{"sandbox":{"id":"',
    '<html>502 Bad Gateway</html>',
    'null',
    '[]',
    '"text"',
    '0',
    '{}',
    '{"sandbox":null}',
    '{"sandbox":{}}',
    '\0\0\0',
  ];
  const ERROR_BODIES = [
    ...BROKEN_BODIES,
    '{"error":null}',
    '{"error":"boom"}',
    '{"error":[]}',
    '{"error":{"code":null,"message":null}}',
    '{"error":{"code":"conflict","message":"No.","conflicts":"x","pendingUploads":-1.5}}',
    '{"error":{"code":"payment_required","message":"Pay.","upgradeUrl":"javascript:alert(1)"}}',
  ];

  it('turns every refusal, with any body, into one API error and no retry', async () => {
    for (const status of [400, 401, 402, 403, 404, 409, 429, 500, 502, 503])
      for (const body of ERROR_BODIES) {
        let calls = 0;
        const api = clientFor(async () => {
          calls += 1;
          return new Response(body, { status });
        });
        const actions = [
          () => api.create({ name: 'pr-bot', driveId: DRIVE_ID }),
          () => api.list(),
          () => api.get(SANDBOX_ID),
          () => api.connect(SANDBOX_ID, 'exec'),
          () => api.wake(SANDBOX_ID),
          () => api.delete(SANDBOX_ID),
        ];
        for (const action of actions) {
          const error = await action().then(
            () => undefined,
            (reason: unknown) => reason as Record<string, unknown>,
          );
          expect(error, `${status} ${body}`).toMatchObject({ name: 'AgentDriveApiError', status });
          expect(error!.upgradeUrl).toBeUndefined();
        }
        expect(calls, `${status} ${body}`).toBe(actions.length);
      }
  });

  it('sends no key after a create whose successful reply is malformed', async () => {
    for (const body of BROKEN_BODIES) {
      const paths: string[] = [];
      const idempotencyKeys = new Set<string | null>();
      const api = clientFor(async (input, init) => {
        paths.push(new URL(String(input)).pathname);
        idempotencyKeys.add(new Headers(init?.headers).get('idempotency-key'));
        return new Response(body, { status: 201 });
      });
      const run = async () =>
        api.unlock(await api.create({ name: 'pr-bot', driveId: DRIVE_ID }), KEY);
      await expect(run(), body).rejects.toThrow();
      // A retried create is the same create, so it cannot start a second machine.
      expect(new Set(paths), body).toEqual(new Set(['/api/v1/sandboxes']));
      expect(paths.length, body).toBeLessThanOrEqual(3);
      expect(idempotencyKeys.size, body).toBe(1);
      expect([...idempotencyKeys][0], body).toBeTruthy();
    }
  });

  it('gives up on a refused seal or poll instead of repeating it', async () => {
    const { publicKey } = await generateDeviceKeyPair();
    const waiting = sandboxRecord({ status: 'awaiting_seal', bootPublicKey: publicKey });
    for (const status of [400, 401, 402, 403, 404])
      for (const refused of ['seal', 'poll']) {
        const api = await fakeSandboxApi({
          sandbox: waiting,
          intercept: ({ path }) =>
            path.endsWith('/seal') === (refused === 'seal')
              ? apiError(status, 'permission_denied', 'No.')
              : Response.json({ sandbox: waiting }, { status: 202 }),
        });
        await expect(clientFor(api.fetch).unlock(waiting, KEY)).rejects.toMatchObject({ status });
        expect(seals(api.calls), `${refused} ${status}`).toHaveLength(1);
        expect(api.calls).toHaveLength(refused === 'seal' ? 1 : 2);
      }
  });

  /** Runs `exec` with this connection ticket and returns the sockets it tried to open. */
  async function socketsFor(ticket: Record<string, unknown>) {
    const opened: string[] = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          opened.push(url);
          throw new Error('The test opens no socket.');
        }
      },
    );
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord(),
      intercept: ({ path }) => (path.endsWith('/connect') ? Response.json(ticket) : undefined),
    });
    const error = await clientFor(api.fetch)
      .exec(SANDBOX_ID, 'true', { onOutput: () => undefined })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error, JSON.stringify(ticket)).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(TOKEN);
    return opened;
  }

  it('opens a session only over wss, or ws to this machine', async () => {
    for (const url of ['wss://router.test/ws', 'ws://localhost:1/ws', 'ws://127.0.0.1:1/ws'])
      expect(await socketsFor({ url, token: TOKEN })).toEqual([url]);

    const rng = random(0x3355);
    const urls: unknown[] = [
      ...['ws://router.test/ws', 'WS://router.test/ws', 'Ws://router.test', ' ws://router.test'],
      ...['w\ts://router.test', '\nws://router.test', 'ws:router.test', 'ws:\\\\router.test'],
      ...['ws://localhost.router.test', 'ws://127.0.0.1.router.test', 'ws://localhost./ws'],
      ...['ws://localhost%2erouter.test', 'ws://localhost@router.test', 'ws://me:pw@localhost/ws'],
      ...['ws://10.0.0.1', 'ws://169.254.169.254/latest', 'ws://0.0.0.0', 'ws://[::]/ws'],
      ...['ws://[::ffff:127.0.0.1]/ws', 'ws://127.0.0.2/ws', 'ws://router.test/?localhost'],
      ...['wss://me:pw@router.test/ws', 'wss://router.test/ws#x', 'wss://', '//router.test/ws'],
      ...['http://router.test', 'ftp://localhost', 'file:///etc/passwd', 'javascript:alert(1)'],
      ...['data:,x', '', 'router.test', '\0', null, 42, {}, ['ws://router.test']],
    ];
    for (let index = 0; index < 60; index += 1) {
      const name = rng.chars('abcdefghijklmnopqrstuvwxyz', 1 + rng.int(8));
      urls.push(
        rng.pick([
          `ws://${name}.localhost:${1 + rng.int(65_535)}/ws`,
          `ws://localhost${name}/ws`,
          `ws://${1 + rng.int(126)}.${rng.int(256)}.${rng.int(256)}.${rng.int(256)}/ws`,
          `ws://${name}.test/ws?host=127.0.0.1`,
          `ws://[2001:db8::${rng.chars(HEX, 4)}]/ws`,
        ]),
      );
    }
    for (const url of urls)
      expect(await socketsFor({ url, token: TOKEN }), JSON.stringify(url)).toEqual([]);
    expect(await socketsFor({ token: TOKEN })).toEqual([]);
  });

  it('opens no session with a ticket that is not one plain token', async () => {
    const rng = random(0x70c3);
    const tokens = ['', ' ', 'a b', 'a,b', 'a;b', 'a\r\nX-Evil: 1', 'a\0', 'é', 'a'.repeat(2049)];
    for (let index = 0; index < 40; index += 1) {
      const at = rng.int(TOKEN.length + 1);
      tokens.push(TOKEN.slice(0, at) + rng.pick([...' ,;/\\"\'\r\n\t\0é🔑']) + TOKEN.slice(at));
    }
    for (const token of tokens)
      expect(
        await socketsFor({ url: 'wss://router.test/ws', token }),
        JSON.stringify(token),
      ).toEqual([]);
  });
});

// ------------------------------------------------------------------ writeback namespace

describe('AGENT_DRIVE_WRITEBACK_NAMESPACE', () => {
  const client = (apiKey: string) =>
    new AgentDriveClient({ apiUrl: 'https://x.test/api', apiKey, driveKey: KEY });
  /** A plain object, because a real environment variable is cut off at a NUL byte. */
  function within<T>(namespace: string, action: () => T): T {
    const original = process.env;
    process.env = { ...original, AGENT_DRIVE_WRITEBACK_NAMESPACE: namespace };
    try {
      return action();
    } finally {
      process.env = original;
    }
  }
  const NAMESPACE = `${ALPHANUMERIC}_-`;

  it('refuses anything but a short plain name, and creates no journal for it', async () => {
    const rng = random(0x4a3e);
    const hostile = [
      ...[
        '',
        ' ',
        '.',
        '..',
        '../',
        '../x',
        '../../etc',
        '/',
        '/etc',
        '/etc/passwd',
        'a/b',
        'a/..',
      ],
      ...[
        'a\\b',
        '..\\x',
        'C:\\x',
        '~',
        '~/x',
        '$HOME',
        '%2e%2e%2f',
        'a.b',
        '.a',
        '-a',
        '_a',
        '--',
      ],
      ...[
        '\0',
        'a\0',
        '\0a',
        'a\0/../b',
        'a b',
        ' a',
        'a ',
        'a\n',
        '\na',
        'a\r',
        'a\tb',
        '\u00a0a',
      ],
      ...[
        'é',
        'ａｂｃ',
        '\u0430',
        '\u212a',
        'a\u200b',
        'a\u202eb',
        '🔑',
        '٣',
        'e\u0301',
        '"a"',
        'a,b',
        'a:b',
      ],
      ...[65, 128, 129, 255, 4096, 100_000].map((length) => 'a'.repeat(length)),
    ];
    for (let index = 0; index < 150; index += 1) {
      const name = rng.chars(ALPHANUMERIC, 1) + rng.chars(NAMESPACE, rng.int(40));
      const at = rng.int(name.length + 1);
      const bad = rng.pick([...'/\\. \0\n\r\t:;,*?"\'<>|&$`%@é∕․']);
      hostile.push(name.slice(0, at) + bad + name.slice(at));
    }
    const directory = await mkdtemp(join(tmpdir(), 'agent-drive-namespace-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const journalRoot = join(directory, 'journals');
    for (const namespace of hostile) {
      const label = JSON.stringify(namespace).slice(0, 100);
      expect(() => within(namespace, () => client('a').writebackScopeId(DRIVE_ID)), label).toThrow(
        /^AGENT_DRIVE_WRITEBACK_NAMESPACE must be/u,
      );
      await expect(
        within(namespace, () =>
          createMountWriteback({ client: client('a'), driveId: DRIVE_ID, journalRoot }),
        ),
        label,
      ).rejects.toThrow(/^AGENT_DRIVE_WRITEBACK_NAMESPACE must be/u);
    }
    expect(existsSync(journalRoot)).toBe(false);
  });

  it('gives every valid name its own scope, the same for every API key', () => {
    const rng = random(0x900d);
    const names = new Set(['a', '0', 'A', 'a-', 'a_', 'a'.repeat(64), SANDBOX_ID]);
    while (names.size < 150)
      names.add(rng.chars(ALPHANUMERIC, 1) + rng.chars(NAMESPACE, rng.int(64)));
    const scopes = new Set([client('a').writebackScopeId(DRIVE_ID)]);
    for (const name of names) {
      const scope = within(name, () => client('a').writebackScopeId(DRIVE_ID));
      expect(scope, name).toMatch(/^[a-f0-9]{64}$/u);
      expect(within(name, () => client('b').writebackScopeId(DRIVE_ID))).toBe(scope);
      scopes.add(scope);
    }
    expect(scopes.size).toBe(names.size + 1);
  });
});

// ------------------------------------------------------------------ MCP tools

describe('MCP sandbox tool input', () => {
  const WHITESPACE = ' \t\n\r\v\f\u00a0\u1680\u2003\u2028\u2029\u3000\ufeff';

  async function open() {
    vi.stubEnv(
      'AGENT_DRIVE_CONFIG',
      join(tmpdir(), `agent-drive-none-${process.pid}`, 'config.json'),
    );
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
    vi.stubEnv(driveKeyEnvironmentName(DRIVE_ID), KEY);
    const api = await fakeSandboxApi({ sandbox: sandboxRecord({ status: 'stopped' }) });
    const server = createMcpServer(
      new AgentDriveClient({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        fetch: api.fetch,
        driveKey: KEY,
      }),
      (driveId) => driveId ?? DRIVE_ID,
    );
    const client = new Client({ name: 'sandbox-fuzz', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    const refused = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const label = `${name} ${JSON.stringify(args).slice(0, 120)}`;
      expect(result.isError, label).toBe(true);
      expect(api.calls, label).toEqual([]);
    };
    return { api, client, refused };
  }

  it('refuses invalid sandbox names before any request', async () => {
    const { api, client, refused } = await open();
    const rng = random(0x4a4e);
    const names: unknown[] = [
      ...['', 'a', 'ab', 'a'.repeat(49), 'a'.repeat(10_000), 'PR-bot', '-abc', 'abc-', '---'],
      ...['a_b', 'a b', ' pr-bot', 'pr-bot ', 'pr-bot\n', 'pr\0bot', '../etc', 'a/b', 'a.b'],
      ...['pr-bot;id', '$(id)', 'ábc', 'ａｂｃ', 'pr\u2010bot', 'PR-BOT', '?force=true'],
      ...[null, undefined, 1, true, ['pr-bot'], { name: 'pr-bot' }],
    ];
    for (let index = 0; index < 40; index += 1) {
      const at = rng.int(7);
      names.push(
        `${'pr-bot'.slice(0, at)}${rng.pick([..."A_./\\ \0\n%?#'é"])}${'pr-bot'.slice(at)}`,
      );
    }
    const tools = [
      'sandbox_create',
      'sandbox_status',
      'sandbox_exec',
      'sandbox_stop',
      'sandbox_delete',
    ];
    for (const name of names)
      for (const tool of tools)
        await refused(tool, { name, ...(tool === 'sandbox_exec' ? { command: 'ls' } : {}) });
    // The same tools do reach the API with a valid name.
    await client.callTool({ name: 'sandbox_status', arguments: { name: 'pr-bot' } });
    expect(api.calls.length).toBeGreaterThan(0);
  });

  it('refuses out-of-range lifetimes and timeouts before any request', async () => {
    const { refused } = await open();
    const rng = random(0x771);
    const wrong = [NaN, Infinity, -Infinity, 0, -1, -60, 60.5, 1e21, '60', '2h', '', null, true];
    const lifetimes: unknown[] = [
      ...wrong,
      59,
      59.999,
      86_401,
      86_400.5,
      999_999_999_999,
      [60],
      {},
    ];
    for (let index = 0; index < 40; index += 1)
      lifetimes.push(index % 2 ? rng.int(MIN_TTL_SEC) : MAX_TTL_SEC + 1 + rng.int(2 ** 31));
    for (const ttlSec of lifetimes) await refused('sandbox_create', { name: 'pr-bot', ttlSec });
    for (const idleTimeoutSec of [...wrong, 299, 3601])
      await refused('sandbox_create', { name: 'pr-bot', idleTimeoutSec });
    for (const timeoutSec of [...wrong, 901, [1], {}])
      await refused('sandbox_exec', { name: 'pr-bot', command: 'ls', timeoutSec });
    await refused('sandbox_create', { name: 'pr-bot', readOnly: true, writePath: '/x' });
  });

  it('refuses blank commands before any request, in the tool and in the client', async () => {
    const { api, refused } = await open();
    const rng = random(0xb1a);
    const commands = ['', '   \t\n', ...WHITESPACE];
    for (let index = 0; index < 40; index += 1)
      commands.push(rng.chars(WHITESPACE, 1 + rng.int(200)));
    const sandboxes = clientFor(api.fetch);
    const onOutput = () => undefined;
    for (const command of commands) {
      await refused('sandbox_exec', { name: 'pr-bot', command });
      await expect(sandboxes.exec(SANDBOX_ID, command, { onOutput })).rejects.toThrow(/empty/u);
    }
    for (const command of [null, undefined, 1, ['ls'], {}, 'x'.repeat(100_001)])
      await refused('sandbox_exec', { name: 'pr-bot', command });
    for (const timeoutSec of [NaN, Infinity, 0, -1, 1.5, 901])
      await expect(sandboxes.exec(SANDBOX_ID, 'ls', { timeoutSec, onOutput })).rejects.toThrow(
        /timeout must be/u,
      );
    expect(api.calls).toEqual([]);
  });
});
