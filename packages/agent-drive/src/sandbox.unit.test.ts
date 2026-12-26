import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadStream, WriteStream } from 'node:tty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountKeyFingerprint } from './account-seal.js';
import { AgentDriveClient } from './client.js';
import { driveKeyEnvironmentName, readConfig, writeConfig } from './config.js';
import { generateDriveKey } from './crypto.js';
import { commandLine, outputTail, parseTtl, redactSandbox, SandboxClient } from './sandbox.js';
import {
  apiError,
  DRIVE_ID,
  fakeSandboxApi,
  fakeSandboxDaemon,
  SANDBOX_ID,
  sandboxRecord,
  TOKEN,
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
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

type Api = Awaited<ReturnType<typeof fakeSandboxApi>>;

function clientFor(api: Pick<Api, 'fetch'>, options = {}) {
  const client = new AgentDriveClient({
    apiUrl: 'https://x.test/api',
    apiKey: 'tok',
    fetch: api.fetch,
  });
  return new SandboxClient(client, { pollMs: 1, ...options });
}

async function daemon(onFrame: Parameters<typeof fakeSandboxDaemon>[0]) {
  const server = await fakeSandboxDaemon(onFrame);
  cleanups.push(server.close);
  return server;
}

async function runCli(argv: string[], api: Api, env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-sandbox-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  for (const name of ['CREDENTIALS', 'API_URL', 'API_KEY', 'KEY', 'ACCOUNT_KEY_FINGERPRINT'])
    vi.stubEnv(`AGENT_DRIVE_${name}`, '');
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  await writeConfig({
    apiUrl: 'https://x.test/api',
    apiKey: 'tok',
    driveKeys: { [DRIVE_ID]: KEY },
    driveKeyOrigins: { [DRIVE_ID]: 'https://x.test' },
  });
  vi.stubGlobal('fetch', api.fetch);
  const out: string[] = [];
  const err: string[] = [];
  const text = (value: unknown) =>
    typeof value === 'string' ? value : Buffer.from(value as Uint8Array).toString();
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(text(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(text(s)), true));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'agent-drive', 'sandbox', ...argv]);
  vi.resetModules();
  const mod = (await import('./cli.js')) as { done?: Promise<void> };
  await mod.done;
  return { out: out.join(''), err: err.join(''), exitCode: process.exitCode ?? 0 };
}

describe('sandbox input and output helpers', () => {
  it('parses --ttl as minutes, hours or seconds within the allowed range', () => {
    expect(['30m', '2h', '60', '86400', '24h'].map(parseTtl)).toEqual([
      1800, 7200, 60, 86_400, 86_400,
    ]);
    for (const bad of ['', '59', '86401', '25h', '1d', '-5m', '1.5h', '0x40', 'h', '10 m'])
      expect(() => parseTtl(bad), bad).toThrow(/--ttl must be/);
  });

  it('passes one argument as a command line and quotes several', () => {
    expect(commandLine(['cd app && npm test'])).toBe('cd app && npm test');
    expect(commandLine(['ls', '-la', 'my file', "it's", '$HOME', ''])).toBe(
      `ls -la 'my file' 'it'\\''s' '$HOME' ''`,
    );
  });

  it('keeps the end of long output', () => {
    const tail = outputTail(5);
    tail.write(Buffer.from('abc'));
    expect(tail.result()).toEqual({ output: 'abc', truncated: false });
    tail.write(Buffer.from('defgh'));
    expect(tail.result()).toEqual({ output: 'defgh', truncated: true });
  });

  it('redacts IDs, names of drives, paths, tokens and URLs', () => {
    const secret = `adk_${'a1'.repeat(32)}`;
    const text = JSON.stringify(
      redactSandbox(
        sandboxRecord({
          status: 'error',
          errorCode: 'mount_failed',
          errorMessage: `Machine 9080e4eb7d4987 of ad-sbx-${SANDBOX_ID} at wss://router.test/ws?x=1 used ${secret}`,
          conflicts: ['/private/plan.md'],
        }),
      ),
    );
    expect(text).toContain('mount_failed');
    expect(text).toContain('"conflictCount":1');
    for (const hidden of [
      SANDBOX_ID,
      DRIVE_ID,
      secret,
      '9080e4eb7d4987',
      'router.test',
      'Private plans',
      '/private',
      '44444444',
    ])
      expect(text).not.toContain(hidden);
  });
});

describe('SandboxClient', () => {
  it('creates, seals the drive key to the boot key, and waits until running', async () => {
    const api = await fakeSandboxApi({});
    const sandboxes = clientFor(api);
    const created = await sandboxes.create({ name: 'pr-bot', driveId: DRIVE_ID, ttlSec: 60 });
    expect(created.status).toBe('starting');
    expect((await sandboxes.unlock(created, KEY)).status).toBe('running');
    expect(api.unsealed).toEqual([KEY]);
    expect(JSON.stringify(api.calls)).not.toContain(KEY);
  });

  it('never seals to a second boot key, even when the first seal seemed to fail', async () => {
    const [first, second] = [await generateDeviceKeyPair(), await generateDeviceKeyPair()];
    for (const sealReply of [undefined, apiError(503, 'internal_error', 'Try again.')]) {
      const waiting = sandboxRecord({ status: 'awaiting_seal', bootPublicKey: first.publicKey });
      const api = await fakeSandboxApi({
        sandbox: waiting,
        intercept: ({ method, path }) =>
          path.endsWith('/seal')
            ? (sealReply ?? Response.json({ sandbox: waiting }, { status: 202 }))
            : method === 'GET'
              ? Response.json({ sandbox: { ...waiting, bootPublicKey: second.publicKey } })
              : undefined,
      });
      await expect(clientFor(api).unlock(waiting, KEY)).rejects.toMatchObject({
        code: 'sandbox_failed',
        message: expect.stringContaining('restarted while it was starting'),
      });
      const seals = api.calls.filter((call) => call.path.endsWith('/seal'));
      expect(seals).toHaveLength(1);
      const sealed = seals[0]!.body as unknown as SealedDriveKey;
      expect(await unsealDriveKey(first.privateKey, DRIVE_ID, sealed)).toBe(KEY);
    }
  });

  it('repeats a create whose reply was lost with the same idempotency key', async () => {
    const api = await fakeSandboxApi({});
    let lost = false;
    const fetch: typeof api.fetch = async (input, init) => {
      const reply = await api.fetch(input, init);
      if (lost) return reply;
      lost = true;
      throw new TypeError('fetch failed');
    };
    await clientFor({ fetch }).create({ name: 'pr-bot', driveId: DRIVE_ID });
    expect(api.idempotencyKeys).toHaveLength(2);
    expect(api.idempotencyKeys[0]).toBeTruthy();
    expect(new Set(api.idempotencyKeys).size).toBe(1);
  });

  it('wakes a stopped sandbox, and does not start one it has no key for', async () => {
    const api = await fakeSandboxApi({ sandbox: sandboxRecord({ status: 'stopped' }) });
    const sandboxes = clientFor(api);
    const stopped = await sandboxes.byName('pr-bot');
    await expect(
      sandboxes.ensureRunning(stopped, async () => {
        throw new Error('no key');
      }),
    ).rejects.toThrow('no key');
    expect(api.current()?.status).toBe('stopped');
    expect((await sandboxes.ensureRunning(stopped, async () => KEY)).status).toBe('running');
    expect(api.unsealed).toEqual([KEY]);
  });

  it('wakes an unattended sandbox without looking up a key', async () => {
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord({ status: 'stopped', keyMode: 'unattended_bundle' }),
    });
    const sandboxes = clientFor(api);
    const running = await sandboxes.ensureRunning(await sandboxes.byName('pr-bot'), async () => {
      throw new Error('no key');
    });
    expect(running.status).toBe('running');
    expect(api.calls.find((call) => call.path.endsWith('/wake'))?.body).toEqual({
      unattended: true,
    });
    expect(api.unsealed).toEqual([]);
  });

  it('stops waiting when the sandbox fails or takes too long', async () => {
    const failed = sandboxRecord({ status: 'error', errorCode: 'mount_failed' });
    const api = await fakeSandboxApi({ sandbox: failed });
    await expect(clientFor(api).unlock(failed, KEY)).rejects.toThrow(/mount_failed/);
    const booting = sandboxRecord({ status: 'creating' });
    const stuck = await fakeSandboxApi({ sandbox: booting });
    await expect(clientFor(stuck, { waitMs: 20 }).unlock(booting, KEY)).rejects.toMatchObject({
      code: 'sandbox_not_ready',
    });
  });

  it('streams exec output and returns the exit code, with the ticket outside the URL', async () => {
    const frames: unknown[] = [];
    const server = await daemon((frame, session) => {
      frames.push(frame);
      if (!Buffer.isBuffer(frame)) return;
      session.binary('out\n');
      session.binary('err\n');
      session.text({ type: 'exit', code: 3, signal: null });
      session.close(1000);
    });
    const api = await fakeSandboxApi({ sandbox: sandboxRecord(), wsUrl: server.url });
    const output: string[] = [];
    const result = await clientFor(api).exec(SANDBOX_ID, 'npm test', {
      onOutput: (bytes) => output.push(Buffer.from(bytes).toString()),
    });
    expect(result).toEqual({ exitCode: 3, signal: null, timedOut: false });
    expect(output.join('')).toBe('out\nerr\n');
    expect(frames).toEqual([
      { type: 'exec', command: 'npm test', timeoutSec: 300 },
      Buffer.alloc(0),
    ]);
    expect(server.protocols).toEqual([`ad-ticket.${TOKEN}`]);
    expect(server.urls).toEqual(['/ws']);
  });

  it('reports signals, a dropped connection and an unreachable router', async () => {
    const server = await daemon((frame, session) => {
      if (Buffer.isBuffer(frame)) return;
      if (frame.command === 'killed') session.text({ type: 'exit', code: null, signal: 'SIGTERM' });
      else session.close(1001);
    });
    const api = await fakeSandboxApi({ sandbox: sandboxRecord(), wsUrl: server.url });
    const run = (command: string) =>
      clientFor(api).exec(SANDBOX_ID, command, { onOutput: () => undefined });
    await expect(run('killed')).resolves.toMatchObject({ exitCode: 143, timedOut: false });
    await expect(run('dropped')).rejects.toThrow('The sandbox stopped before');
    await server.close();
    await expect(run('unreachable')).rejects.toThrow('Could not connect');
  });

  it('refuses a session over plain ws to another host', async () => {
    const api = await fakeSandboxApi({ sandbox: sandboxRecord(), wsUrl: 'ws://router.test/ws' });
    await expect(
      clientFor(api).exec(SANDBOX_ID, 'true', { onOutput: () => undefined }),
    ).rejects.toThrow(/HTTPS/);
  });

  it('runs a raw-mode shell, sends resizes, and restores the terminal', async () => {
    const frames: unknown[] = [];
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode: vi.fn(),
      resume: vi.fn(),
      pause: vi.fn(),
    });
    const stdout = Object.assign(new EventEmitter(), {
      isTTY: true,
      columns: 100,
      rows: 40,
      write: vi.fn(),
    });
    const server = await daemon((frame, session) => {
      frames.push(Buffer.isBuffer(frame) ? frame.toString() : frame);
      if (Buffer.isBuffer(frame)) {
        session.text({ type: 'exit', code: 0, signal: null });
        session.close(1000);
      } else if (frame.type === 'exec') {
        stdout.columns = 120;
        stdout.emit('resize');
      } else stdin.emit('data', Buffer.from('exit\r'));
    });
    const api = await fakeSandboxApi({ sandbox: sandboxRecord(), wsUrl: server.url });
    const code = await clientFor(api).shell(SANDBOX_ID, {
      stdin: stdin as unknown as ReadStream,
      stdout: stdout as unknown as WriteStream,
    });
    expect(code).toBe(0);
    expect(frames).toEqual([
      { type: 'exec', cols: 100, rows: 40 },
      { type: 'resize', cols: 120, rows: 40 },
      'exit\r',
    ]);
    expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(stdin.pause).toHaveBeenCalled();
    expect(stdin.listenerCount('data') + stdout.listenerCount('resize')).toBe(0);
  });
});

describe('requireDriveKey', () => {
  const [ID, envName] = [DRIVE_ID, driveKeyEnvironmentName(DRIVE_ID)];
  async function required(
    driveKey: string,
    options: { saved?: string; env?: string; intercept?: () => Response } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-key-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv(envName, options.env ?? '');
    if (options.saved)
      await writeConfig({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [ID]: options.saved },
        driveKeyOrigins: { [ID]: 'https://x.test' },
      });
    const { intercept } = options;
    const { fetch } = await fakeSandboxApi(intercept ? { intercept } : {});
    const client = new AgentDriveClient({
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKey,
      fetch,
    });
    return client.requireDriveKey(ID);
  }

  it('accepts only a key tied to the drive while the drive is empty', async () => {
    const other = generateDriveKey();
    await expect(required(KEY)).rejects.toMatchObject({ code: 'invalid_drive_key' });
    await expect(required(KEY, { env: KEY })).resolves.toBe(KEY);
    await expect(required(KEY, { saved: KEY })).resolves.toBe(KEY);
    await expect(required(other, { saved: KEY })).rejects.toThrow(/differs from the key saved/);
    await expect(required(other, { saved: KEY, env: other })).rejects.toThrow(/differs from/);
  });

  it('applies the same rule when the API key may not read the drive', async () => {
    const intercept = () => apiError(403, 'permission_denied', 'No read scope.');
    await expect(required(KEY, { intercept })).rejects.toMatchObject({
      code: 'invalid_drive_key',
    });
    await expect(required(KEY, { intercept, saved: KEY })).resolves.toBe(KEY);
  });
});

describe('agent-drive sandbox', () => {
  it('refuses invalid commands before any request', async () => {
    const cases: [string[], RegExp][] = [
      [['create', 'pr-bot', '--json'], /--json needs --ttl/],
      [['create', 'pr-bot', '--ttl', '5'], /--ttl must be/],
      [['create', 'PR_Bot'], /A sandbox name has/],
      [['create', 'pr-bot', '--new-drive', '--drive', DRIVE_ID], /mutually exclusive/],
      [['create', 'pr-bot', '--read-only', '--write-path', '/x'], /mutually exclusive/],
      [['create', 'pr-bot', '--idle-timeout', '10'], /--idle-timeout must be/],
      [['exec', 'pr-bot'], /Usage: sandbox exec/],
      [['exec', 'pr-bot', '--timeout', '901', '--', 'ls'], /--timeout must be/],
      [['stop', 'pr-bot', '--force'], /Unsupported sandbox stop option: --force/],
      [['rm'], /exactly one sandbox NAME/],
      [['unattended', 'pr-bot'], /unattended NAME on\|off/],
      [['unattended', 'pr-bot', 'maybe'], /unattended NAME on\|off/],
      [['wake', 'pr-bot', '--unattended'], /Unsupported sandbox wake option: --unattended/],
    ];
    for (const [argv, message] of cases) {
      const api = await fakeSandboxApi({});
      const result = await runCli(argv, api);
      expect(result.exitCode, argv.join(' ')).toBe(1);
      expect(result.err, argv.join(' ')).toMatch(message);
      expect(api.calls, argv.join(' ')).toEqual([]);
    }
  });

  it('creates with --json and prints one line of JSON without the boot key', async () => {
    const api = await fakeSandboxApi({});
    const result = await runCli(['create', 'pr-bot', '--ttl', '2h', '--json'], api);
    expect(result.exitCode, result.err).toBe(0);
    const { sandbox } = JSON.parse(result.out) as { sandbox: Record<string, unknown> };
    expect(sandbox).toMatchObject({ name: 'pr-bot', status: 'running' });
    expect(sandbox).not.toHaveProperty('bootPublicKey');
    expect(api.calls.find((call) => call.path === 'sandboxes')?.body).toEqual({
      name: 'pr-bot',
      driveId: DRIVE_ID,
      ttlSec: 7200,
    });
    expect(api.unsealed).toEqual([KEY]);
  });

  it('creates nothing on an empty drive with a generic key or --key-file', async () => {
    const other = generateDriveKey();
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-key-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const keyFile = join(dir, 'other.key');
    await writeFile(keyFile, other);
    const cases: [string[], Record<string, string>][] = [
      [[], { AGENT_DRIVE_KEY: other }],
      [['--key-file', keyFile], {}],
    ];
    for (const [flags, env] of cases) {
      const api = await fakeSandboxApi({});
      const result = await runCli(['create', 'pr-bot', ...flags], api, env);
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain('differs from the key saved');
      expect(api.calls.some((call) => call.path === 'sandboxes')).toBe(false);
    }
  });

  it('leaves the default drive alone when the sandbox uses another one', async () => {
    const otherDrive = '22222222-2222-4222-8222-222222222222';
    const otherKey = generateDriveKey();
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord({ status: 'stopped', drive: { id: otherDrive, name: 'Other' } }),
      intercept: ({ path }) =>
        path.startsWith(`drives/${otherDrive}/search`)
          ? Response.json({ items: [], nextCursor: null })
          : path === `drives/${otherDrive}/trace-inbox`
            ? Response.json({ inbox: null })
            : undefined,
    });
    const result = await runCli(['wake', 'pr-bot', '--json'], api, {
      [driveKeyEnvironmentName(otherDrive)]: otherKey,
    });
    expect(result.exitCode, result.err).toBe(0);
    expect(api.unsealed).toEqual([otherKey]);
    expect(
      api.calls.filter(({ path }) => path.includes(DRIVE_ID) || path.startsWith('account-key')),
    ).toEqual([]);
  });

  it('gives a --new-drive sandbox its own key, sealed only to a verified account key', async () => {
    const account = await generateDeviceKeyPair();
    const accountKeyId = '55555555-5555-4555-8555-555555555555';
    const intercept = ({ path }: { path: string }) =>
      path === 'account-key'
        ? Response.json({ keyId: accountKeyId, publicKey: account.publicKey, format: 1 })
        : undefined;
    const argv = ['create', 'audit', '--new-drive', '--ttl', '1h', '--json'];

    const unverified = await fakeSandboxApi({ intercept });
    const refused = await runCli(argv, unverified);
    expect(refused.exitCode).toBe(1);
    expect(refused.err).toContain('has not been verified');
    expect(unverified.calls.some((call) => call.path === 'sandboxes')).toBe(false);

    process.exitCode = undefined;
    const api = await fakeSandboxApi({ intercept });
    const result = await runCli(argv, api, {
      AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT: accountKeyFingerprint(account.publicKey),
    });
    expect(result.exitCode, result.err).toBe(0);
    const newDrive = api.calls.find((call) => call.path === 'sandboxes')!.body!.newDrive as {
      driveId: string;
      name: string;
      accountKeyId: string;
      sealedAccountSlot: SealedDriveKey;
    };
    expect(newDrive).toMatchObject({ name: 'sandbox-audit', accountKeyId });
    const slotKey = await unsealDriveKey(
      account.privateKey,
      newDrive.driveId,
      newDrive.sealedAccountSlot,
      { salt: 'agent-drive-account-v1', label: `${accountKeyId}:${newDrive.driveId}` },
    );
    expect(slotKey).not.toBe(KEY);
    expect(api.unsealed).toEqual([slotKey]);
    expect((await readConfig()).driveKeys?.[newDrive.driveId]).toBe(slotKey);
  });

  it('sends the drive key only for --unattended and `unattended NAME on`', async () => {
    const api = await fakeSandboxApi({});
    const created = await runCli(['create', 'pr-bot', '--unattended'], api);
    expect(created.exitCode, created.err).toBe(0);
    expect(created.out).toMatch(/unattended wake\s+on/);
    expect(api.calls.find((call) => call.path === 'sandboxes')?.body).toEqual({
      name: 'pr-bot',
      driveId: DRIVE_ID,
      keyMode: 'unattended_bundle',
      unattendedDriveKey: KEY,
    });

    const toggle = `sandboxes/${SANDBOX_ID}/unattended`;
    const off = await runCli(['unattended', 'pr-bot', 'off'], api);
    expect(off.out).toContain('The stored drive key was deleted');
    expect(api.calls.at(-1)).toEqual({ method: 'DELETE', path: toggle });
    const on = await runCli(['unattended', 'pr-bot', 'on', '--json'], api);
    expect(JSON.parse(on.out)).toMatchObject({ sandbox: { keyMode: 'unattended_bundle' } });
    expect(on.out + on.err).not.toContain(KEY);
    expect(api.calls.at(-1)).toEqual({ method: 'POST', path: toggle, body: { driveKey: KEY } });
  });

  it('explains 402, 403, 409 and 429 without waiting', async () => {
    const cases: [Response, RegExp][] = [
      [
        apiError(402, 'payment_required', 'Sandboxes need a Developer or Team plan.', {
          upgradeUrl: 'https://x.test/console/billing',
          detail: 'plan_required',
        }),
        /Developer or Team plan[^]*Upgrade: https:\/\/x\.test\/console\/billing/,
      ],
      [
        apiError(403, 'permission_denied', 'The API key needs the delegate or manage scope.'),
        /agent-drive login --name/,
      ],
      [
        apiError(409, 'conflict', 'A sandbox named "pr-bot" already exists.'),
        /"pr-bot" already exists/,
      ],
      [
        apiError(429, 'rate_limited', 'Your plan runs up to 5 sandboxes at once.', {
          detail: 'concurrency_limit_exceeded',
        }),
        /sandbox stop NAME/,
      ],
    ];
    for (const [response, message] of cases) {
      const api = await fakeSandboxApi({
        intercept: (call) => (call.path === 'sandboxes' ? response : undefined),
      });
      const result = await runCli(['create', 'pr-bot'], api);
      expect(result.exitCode).toBe(1);
      expect(result.err).toMatch(message);
      expect(api.calls.filter((call) => call.path === 'sandboxes')).toHaveLength(1);
    }
  });

  it('exits with the exit code of the command', async () => {
    const commands: unknown[] = [];
    const server = await daemon((frame, session) => {
      if (Buffer.isBuffer(frame)) return;
      commands.push(frame.command);
      session.binary('hi\n');
      session.text({ type: 'exit', code: 7, signal: null });
      session.close(1000);
    });
    const api = await fakeSandboxApi({ sandbox: sandboxRecord(), wsUrl: server.url });
    const plain = await runCli(['exec', 'pr-bot', '--', 'echo', '--json', 'a b'], api);
    expect(plain).toMatchObject({ out: 'hi\n', exitCode: 7 });
    const json = await runCli(['exec', 'pr-bot', '--json', '--', 'echo hi | cat'], api);
    expect(JSON.parse(json.out)).toEqual({
      exitCode: 7,
      signal: null,
      timedOut: false,
      output: 'hi\n',
      truncated: false,
    });
    expect(commands).toEqual([`echo --json 'a b'`, 'echo hi | cat']);
  });

  it('ends exec quietly when the reader of its output goes away', async () => {
    const server = await daemon((frame, session) => {
      if (Buffer.isBuffer(frame)) return;
      session.binary('line\n');
      // The command never ends by itself; only the closed pipe can end the session.
      process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    });
    const api = await fakeSandboxApi({ sandbox: sandboxRecord(), wsUrl: server.url });
    const result = await runCli(['exec', 'pr-bot', '--', 'yes'], api);
    expect(result).toMatchObject({ exitCode: 141, err: '' });
  });

  it('lists, stops, wakes, revokes and removes by name', async () => {
    const api = await fakeSandboxApi({ sandbox: sandboxRecord() });
    expect((await runCli(['ls'], api)).out).toMatch(/pr-bot\s+running[^]*1\.5 of 100 hours/);
    const status = await runCli(['status', 'pr-bot', '--redact'], api);
    expect(status.out).toContain('running');
    expect(status.out).not.toContain(SANDBOX_ID);
    expect((await runCli(['stop', 'pr-bot'], api)).out).toContain('pr-bot is stopping');
    const exec = await runCli(['exec', 'pr-bot', '--', 'ls'], api);
    expect(exec.err).toContain('sandbox wake NAME');
    expect((await runCli(['revoke', 'pr-bot'], api)).out).toContain('Revoked pr-bot');
    expect((await runCli(['rm', 'pr-bot'], api)).out).toContain('Deleted pr-bot');
    expect((await runCli(['rm', 'pr-bot'], api)).err).toContain('no sandbox named "pr-bot"');
  });

  it('names the unsaved files, and removes them only with --force', async () => {
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord({ pendingUploads: 2, conflicts: ['/sandboxes/pr-bot/a.md'] }),
    });
    const refused = await runCli(['rm', 'pr-bot'], api);
    expect(refused.exitCode).toBe(1);
    expect(refused.err).toMatch(/Pending uploads: 2\. Conflicts: \/sandboxes\/pr-bot\/a\.md/);
    process.exitCode = undefined;
    const forced = await runCli(['rm', 'pr-bot', '--force', '--json'], api);
    expect(JSON.parse(forced.out)).toEqual({ id: SANDBOX_ID, deleted: true });
  });
});
