import { spawn } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealDriveKey } from '../../../packages/agent-drive/src/seal';
import {
  agentEnvironment,
  capConflicts,
  createDaemon,
  mountEnvironment,
  readConfig,
  replayStateMatches,
  unsealDriveKey,
} from './ad-sandboxd.mjs';

const driveId = '33333333-3333-4333-8333-333333333333';
const driveKey = randomBytes(32).toString('base64url');
const config = {
  sandboxId: '11111111-1111-4111-8111-111111111111',
  bootToken: 'boot-token',
  apiOrigin: 'https://agentdrive.xyz',
  idleTimeoutMs: 60_000,
};
const state = 'r'.repeat(43);
const healthy = { mountHealth: 'mounted', pendingUploads: 0, conflicts: [] as string[] };

/** Stands in for the `agent-drive mount` process. */
class FakeMount extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn(() => {
    this.exit(143);
    return true;
  });
  exit(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code);
  }
}

type Call = { path: string; token: string; body: Record<string, unknown> | undefined };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The production version also switches to the agent user, which needs root. */
const spawnShell = ({ command }: { command: string }) =>
  spawn('/bin/sh', ['-c', command], {
    env: agentEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe', 'ignore'],
    detached: true,
  });

/** Runs a daemon against a control plane that seals `driveKey`, unless `seal` changes the reply. */
function start({
  seal = (reply: Record<string, unknown>): unknown => reply,
  heartbeatStatus = 200,
  idleTimeoutMs = config.idleTimeoutMs,
  replayState,
  overrides = {},
}: {
  seal?: (reply: Record<string, unknown>) => unknown;
  heartbeatStatus?: number;
  idleTimeoutMs?: number;
  replayState?: string;
  overrides?: Record<string, unknown>;
} = {}) {
  const calls: Call[] = [];
  const logs: unknown[] = [];
  const mount = new FakeMount();
  const steps: string[] = [];
  let publicKey = '';
  let sealPolls = 0;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const path = url.split(`/api/internal/sandboxes/${config.sandboxId}/`)[1]!;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, token: new Headers(init.headers).get('authorization')!, body });
    if (path === 'boot') publicKey = body.bootPublicKey;
    if (path === 'heartbeat') return new Response(null, { status: heartbeatStatus });
    if (path !== 'seal') return new Response(null, { status: 204 });
    sealPolls += 1;
    if (sealPolls === 1) return new Response(null, { status: 204 });
    const sealedDriveKey = await sealDriveKey(publicKey, driveId, driveKey);
    return Response.json(
      seal({ sealedDriveKey, driveId, apiKey: 'api-key', daemonToken: 'daemon-token' }),
    );
  });
  const spawnMount = vi.fn((secrets: Record<string, string>) => {
    void secrets;
    return mount;
  });
  const requestStatus = vi.fn(async (cmd: string) => {
    if (cmd === 'flush') steps.push('flush');
    return healthy;
  });
  const daemon = createDaemon(
    { ...config, idleTimeoutMs, replayState },
    {
      fetch,
      spawnMount,
      requestStatus,
      endAgentProcesses: async () => void steps.push('end agent processes'),
      spawnAgent: spawnShell,
      port: 0,
      pollMs: 5,
      heartbeatMs: 10,
      mountTimeoutMs: 100,
      log: (event: string, fields: unknown) => logs.push({ event, fields }),
      ...overrides,
    },
  );
  const exitCode: Promise<number> = daemon.run();
  cleanups.push(() => {
    daemon.stop();
    return exitCode;
  });
  const url = (scheme: string) =>
    `${scheme}://127.0.0.1:${(daemon.server.address() as AddressInfo).port}/ws`;
  const ready = () =>
    vi.waitFor(async () => expect((await globalThis.fetch(url('http'))).status).toBe(200));
  return { daemon, exitCode, calls, logs, mount, spawnMount, steps, ready, url };
}

/** Opens a WebSocket, sends `messages`, and collects everything until it closes. */
function converse(url: string, messages: (string | Uint8Array<ArrayBuffer>)[]) {
  const socket = new WebSocket(url, ['ad-ticket.jwt']);
  socket.binaryType = 'arraybuffer';
  let output = '';
  const control: Record<string, unknown>[] = [];
  return new Promise<{ opened: boolean; output: string; control: typeof control; code: number }>(
    (resolve) => {
      let opened = false;
      socket.onopen = () => {
        opened = true;
        for (const message of messages) socket.send(message);
      };
      socket.onmessage = ({ data }) => {
        if (typeof data === 'string') control.push(JSON.parse(data));
        else output += Buffer.from(data as ArrayBuffer).toString();
      };
      socket.onclose = ({ code }) => resolve({ opened, output, control, code });
    },
  );
}

const exec = (command: string, extra = {}) => JSON.stringify({ type: 'exec', command, ...extra });

describe('Device Seal', () => {
  const pair = () => {
    const ecdh = createECDH('prime256v1');
    return { ecdh, publicKey: ecdh.generateKeys('base64url') };
  };

  it('opens a key sealed by the client library', async () => {
    const { ecdh, publicKey } = pair();
    const sealed = await sealDriveKey(publicKey, driveId, driveKey);
    expect(unsealDriveKey(ecdh, driveId, sealed)).toBe(driveKey);
  });

  it('refuses a seal for another drive, another key pair, or with changed bytes', async () => {
    const { ecdh, publicKey } = pair();
    const sealed = await sealDriveKey(publicKey, driveId, driveKey);
    expect(() => unsealDriveKey(ecdh, config.sandboxId, sealed)).toThrow();
    expect(() => unsealDriveKey(pair().ecdh, driveId, sealed)).toThrow();
    const ct = Buffer.from(sealed.ct, 'base64url');
    ct[0]! ^= 1;
    const changed = { ...sealed, ct: ct.toString('base64url') };
    expect(() => unsealDriveKey(ecdh, driveId, changed)).toThrow();
    for (const bad of [undefined, {}, { ...sealed, epk: 'AAAA' }, { ...sealed, iv: '' }])
      expect(() => unsealDriveKey(ecdh, driveId, bad)).toThrow();
  });

  it('refuses a payload that is not a 32-byte key', async () => {
    const { ecdh, publicKey } = pair();
    const sealed = await sealDriveKey(publicKey, driveId, 'short');
    expect(() => unsealDriveKey(ecdh, driveId, sealed)).toThrow('Invalid sealed key.');
  });
});

describe('environments', () => {
  it('gives agent processes no secrets, whatever the daemon was started with', () => {
    vi.stubEnv('AGENT_DRIVE_KEY', 'LEAK');
    vi.stubEnv('BOOT_TOKEN', 'LEAK');
    cleanups.push(() => vi.unstubAllEnvs());
    const env = agentEnvironment();
    expect(JSON.stringify(env)).not.toContain('LEAK');
    expect(Object.keys(env).filter((key) => /^AGENT_DRIVE_|TOKEN|KEY/u.test(key))).toEqual([]);
    expect(env.HOME).toBe('/home/agent');
  });

  it('gives the mount its keys but not the boot token', () => {
    vi.stubEnv('BOOT_TOKEN', 'LEAK');
    cleanups.push(() => vi.unstubAllEnvs());
    const { apiOrigin, sandboxId } = config;
    const env = mountEnvironment({ driveKey, apiKey: 'api-key', apiOrigin, sandboxId });
    expect(env).toMatchObject({
      AGENT_DRIVE_KEY: driveKey,
      AGENT_DRIVE_API_KEY: 'api-key',
      AGENT_DRIVE_WRITEBACK_NAMESPACE: sandboxId,
    });
    expect(JSON.stringify(env)).not.toContain('LEAK');
  });

  it('refuses to start with a missing or unsafe setting', () => {
    const env = {
      SANDBOX_ID: config.sandboxId,
      BOOT_TOKEN: 'boot-token',
      API_ORIGIN: 'https://agentdrive.xyz/ignored',
      IDLE_TIMEOUT_SEC: '300',
    };
    expect(readConfig(env)).toEqual({ ...config, idleTimeoutMs: 300_000 });
    expect(readConfig({ ...env, REPLAY_STATE: state })).toMatchObject({ replayState: state });
    for (const bad of [
      { SANDBOX_ID: '../x' },
      { BOOT_TOKEN: '' },
      { REPLAY_STATE: '' },
      { REPLAY_STATE: 'short' },
      { API_ORIGIN: 'http://agentdrive.xyz' },
      { IDLE_TIMEOUT_SEC: '10' },
      { IDLE_TIMEOUT_SEC: 'soon' },
    ])
      expect(() => readConfig({ ...env, ...bad })).toThrow();
  });
});

describe('boot', () => {
  it('unseals, mounts, and heartbeats with the token that replaced the boot token', async () => {
    const run = start();
    await run.ready();
    expect(run.spawnMount).toHaveBeenCalledExactlyOnceWith({
      driveId,
      driveKey,
      apiKey: 'api-key',
      apiOrigin: config.apiOrigin,
      sandboxId: config.sandboxId,
    });
    await vi.waitFor(() =>
      expect(run.calls).toContainEqual({
        path: 'heartbeat',
        token: 'Bearer daemon-token',
        body: healthy,
      }),
    );
    expect(run.calls[0]).toMatchObject({ path: 'boot', token: 'Bearer boot-token' });
    // Neither key goes back to the control plane or into the logs.
    const visible = JSON.stringify([run.calls, run.logs]);
    expect(visible).not.toContain(driveKey);
    expect(visible).not.toContain('api-key');
  });

  it.each([
    ['another drive', { driveId: config.sandboxId }],
    ['no drive', { driveId: undefined }],
    ['no API key', { apiKey: '' }],
    ['a broken seal', { sealedDriveKey: { epk: 'x', iv: 'x', ct: 'x' } }],
  ])('reports key_unseal_failed and never mounts: %s', async (_label, change) => {
    const run = start({ seal: (reply) => ({ ...reply, ...change }) });
    expect(await run.exitCode).toBe(1);
    expect(run.spawnMount).not.toHaveBeenCalled();
    expect(run.calls.at(-1)).toMatchObject({
      path: 'heartbeat',
      body: { mountHealth: 'unmounted', errorCode: 'key_unseal_failed' },
    });
  });

  it('refuses connections until the drive is mounted, then reports mount_failed', async () => {
    const run = start({
      overrides: {
        mountTimeoutMs: 300,
        requestStatus: async () => Promise.reject(new Error('no socket')),
      },
    });
    await vi.waitFor(() => expect(run.spawnMount).toHaveBeenCalled());
    const refused = await converse(run.url('ws'), [exec('echo ran')]);
    expect(refused).toMatchObject({ opened: false, output: '' });
    expect(await run.exitCode).toBe(1);
    expect(run.calls.at(-1)!.body).toMatchObject({ errorCode: 'mount_failed' });
  });

  it('exits when the control plane refuses the boot token', async () => {
    const run = start({
      overrides: { fetch: async () => new Response(null, { status: 401 }) },
    });
    expect(await run.exitCode).toBe(1);
    expect(run.spawnMount).not.toHaveBeenCalled();
  });
});

describe('stopping', () => {
  it('fails closed when the mount dies while running', async () => {
    const run = start();
    await run.ready();
    const session = converse(run.url('ws'), [exec('sleep 30')]);
    await vi.waitFor(() => expect(run.calls.some((call) => call.path === 'heartbeat')).toBe(true));
    run.mount.exit(1);
    expect(await run.exitCode).toBe(1);
    expect(run.calls.at(-1)!.body).toMatchObject({ errorCode: 'mount_failed' });
    await session;
  });

  it('flushes after ending agent processes, unmounts, then reports idle', async () => {
    const run = start({ idleTimeoutMs: 500 });
    expect(await run.exitCode).toBe(0);
    expect(run.steps).toEqual(['end agent processes', 'flush']);
    expect(run.mount.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(run.calls.at(-1)).toMatchObject({
      path: 'idle-stopped',
      body: { pendingUploads: 0, conflicts: [] },
    });
  });

  it.each([
    ['throws', 0, 1, async () => Promise.reject(new Error('no reply'))],
    ['times out with uploads left', 3, 3, async () => ({ ...healthy, pendingUploads: 3 })],
    [
      'loses the mount before it replies',
      0,
      1,
      async (mount: FakeMount) => {
        mount.exit(1);
        throw new Error('The status socket closed without a reply.');
      },
    ],
  ])('reports flush_failed when the flush %s', async (_label, before, reported, flush) => {
    const target: { mount?: FakeMount } = {};
    const run = start({
      idleTimeoutMs: 300,
      overrides: {
        flushTimeoutMs: 50,
        requestStatus: async (cmd: string) =>
          cmd === 'flush' ? flush(target.mount!) : { ...healthy, pendingUploads: before },
      },
    });
    target.mount = run.mount;
    expect(await run.exitCode).toBe(1);
    expect(run.calls.some(({ path }) => path === 'idle-stopped')).toBe(false);
    expect(run.calls.at(-1)).toMatchObject({
      path: 'heartbeat',
      body: { mountHealth: 'unmounted', pendingUploads: reported, errorCode: 'flush_failed' },
    });
  });

  it('does not count time with an open session as idle', async () => {
    const run = start({ idleTimeoutMs: 500 });
    await run.ready();
    const result = await converse(run.url('ws'), [exec('sleep 1.2; echo survived')]);
    expect(result.output).toBe('survived\n');
  });

  it('stops when the control plane no longer accepts the sandbox', async () => {
    const run = start({ heartbeatStatus: 401 });
    expect(await run.exitCode).toBe(0);
    expect(run.mount.kill).toHaveBeenCalled();
  });
});

describe('replay state', () => {
  /** Asks for an upgrade and returns the status. */
  const upgrade = (url: string, source?: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(url, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          ...(source === undefined ? {} : { 'fly-replay-src': source }),
        },
      });
      req.on('response', (response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      req.on('upgrade', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode!);
      });
      req.on('error', reject);
      req.end();
    });

  it('accepts only connections that carry the state from the router', async () => {
    const run = start({ replayState: state });
    await run.ready();
    for (const source of [undefined, '', 'instance=m1;region=iad', `state=${'x'.repeat(43)}`])
      expect(await upgrade(run.url('http'), source), String(source)).toBe(403);
    expect(await upgrade(run.url('http'), `instance=m1;region=iad;t=1;state=${state}`)).toBe(101);
  });

  it('refuses a partial, longer, renamed or repeated state', () => {
    expect(replayStateMatches(`state=${state}`, state)).toBe(true);
    for (const bad of [
      state,
      `state=${state.slice(1)}`,
      `state=${state}x`,
      `xstate=${state}`,
      `state=guess;state=${state}`,
      `state=guess, state=${state}`,
    ])
      expect(replayStateMatches(bad, state), bad).toBe(false);
  });
});

describe('capConflicts', () => {
  const size = (paths: string[]) => paths.reduce((sum, path) => sum + Buffer.byteLength(path), 0);

  it('keeps short lists and limits the number and the UTF-8 size', () => {
    expect(capConflicts(['/a', '/b'])).toEqual(['/a', '/b']);
    expect(capConflicts([])).toEqual([]);
    expect(capConflicts(Array.from({ length: 5000 }, (_, i) => `/${i}`))).toHaveLength(100);
    const wide = capConflicts(Array.from({ length: 100 }, () => '\u00e9'.repeat(500)));
    expect(wide).toHaveLength(16);
    expect(size(wide)).toBeLessThanOrEqual(16 * 1024);
  });

  it('still reports a conflict whose path alone is too long', () => {
    const kept = capConflicts(['\u{1f600}'.repeat(10_000)]);
    expect(kept).toHaveLength(1);
    expect(size(kept)).toBeLessThanOrEqual(1024);
  });

  it('is applied to heartbeats and to the final report', async () => {
    const conflicts = Array.from({ length: 5000 }, (_, i) => `/drive/conflict-${i}.md`);
    const run = start({
      idleTimeoutMs: 300,
      overrides: { requestStatus: async () => ({ ...healthy, conflicts }) },
    });
    expect(await run.exitCode).toBe(0);
    const reports = run.calls.filter(({ path }) => path === 'heartbeat' || path === 'idle-stopped');
    expect(reports.at(-1)!.path).toBe('idle-stopped');
    expect(reports.length).toBeGreaterThan(1);
    for (const { body } of reports) expect(body!.conflicts).toEqual(conflicts.slice(0, 100));
  });
});

describe('WebSocket sessions', () => {
  it.each([
    ['without stdio', () => new EventEmitter()],
    ['with empty streams', () => Object.assign(new EventEmitter(), { stdio: [], stdout: null })],
  ])('survives EMFILE, when spawn returns a child %s and fails later', async (_label, child) => {
    const run = start({
      overrides: {
        spawnAgent: () => {
          const failed = child();
          process.nextTick(() => failed.emit('error', new Error('spawn EMFILE')));
          return failed;
        },
      },
    });
    await run.ready();
    expect(run.daemon.server.maxConnections).toBe(32);
    for (const message of [exec('id'), JSON.stringify({ type: 'exec' })]) {
      const result = await converse(run.url('ws'), [message]);
      expect(result.code).toBe(1011);
      expect(result.control).toContainEqual({ type: 'error', code: 'exec_failed' });
    }
    expect((await globalThis.fetch(run.url('http'))).status).toBe(200);
  });

  it('streams output and returns the exit code', async () => {
    const run = start();
    await run.ready();
    const result = await converse(run.url('ws'), [exec('echo out; exit 3')]);
    expect(result.output).toBe('out\n');
    expect(result.control).toEqual([{ type: 'exit', code: 3, signal: null }]);
    expect(result.code).toBe(1000);
  });

  it('carries large input and output, and ends input on an empty frame', async () => {
    const run = start();
    await run.ready();
    const input = new Uint8Array(300_000).fill(97);
    const result = await converse(run.url('ws'), [exec('cat'), input, new Uint8Array(0)]);
    expect(result.output.length).toBe(input.length);
    expect(result.control).toEqual([{ type: 'exit', code: 0, signal: null }]);
  });

  it('gives a command a clean environment', async () => {
    const run = start();
    await run.ready();
    const { output } = await converse(run.url('ws'), [exec('env')]);
    expect(output).toContain('HOME=/home/agent');
    expect(output).not.toMatch(/AGENT_DRIVE_|BOOT_TOKEN|api-key/u);
    expect(output).not.toContain(driveKey);
  });

  it('ends a command at its time limit', async () => {
    const run = start();
    await run.ready();
    const result = await converse(run.url('ws'), [exec('sleep 30', { timeoutSec: 1 })]);
    expect(result.control).toEqual([{ type: 'exit', code: null, signal: 'SIGKILL' }]);
  });

  /** Like `spawnShell`, with the resize pipe that a terminal needs. */
  const spawnTerminal = ({ command = 'sleep 1.5; echo shell' }: { command?: string }) =>
    spawn('/bin/sh', ['-c', command], {
      env: agentEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
    });

  it('limits a command on a terminal, but not an interactive shell', async () => {
    const run = start({ overrides: { spawnAgent: spawnTerminal } });
    await run.ready();
    const [command, shell] = await Promise.all([
      converse(run.url('ws'), [exec('sleep 30', { tty: true, timeoutSec: 1 })]),
      converse(run.url('ws'), [JSON.stringify({ type: 'exec', timeoutSec: 1 })]),
    ]);
    expect(command.control).toEqual([{ type: 'exit', code: null, signal: 'SIGKILL' }]);
    expect(shell.output).toBe('shell\n');
    expect(shell.control).toEqual([{ type: 'exit', code: 0, signal: null }]);
  });

  /** A session with a program that reads its input only when `read` is called. */
  async function slowReader(stdinDrainMs: number) {
    let read: (() => void) | undefined;
    const stdin = new Writable({
      highWaterMark: 1,
      write: (_chunk, _encoding, done) => void (read = done),
    });
    const [stdout, stderr] = [new PassThrough(), new PassThrough()];
    const child = Object.assign(new EventEmitter(), {
      ...{ stdin, stdout, stderr },
      stdio: [stdin, stdout, stderr, new PassThrough()],
    });
    const run = start({ overrides: { spawnAgent: () => child, stdinDrainMs } });
    await run.ready();
    const socket = new WebSocket(run.url('ws'));
    const closed = new Promise<number>((resolve) => {
      socket.onclose = ({ code }) => resolve(code);
    });
    await new Promise((resolve) => (socket.onopen = resolve));
    socket.send(JSON.stringify({ type: 'exec' }));
    const listeners = () => [stdin.listenerCount('drain'), stdin.listenerCount('close')];
    return { socket, closed, listeners, idle: listeners(), read: () => read!() };
  }

  it('leaves no listeners behind after repeated large pastes', async () => {
    const { socket, closed, listeners, idle, read } = await slowReader(60_000);
    const waiting = idle.map((count) => count + 1);
    for (let paste = 0; paste < 5; paste += 1) {
      socket.send(new Uint8Array(100_000));
      await vi.waitFor(() => expect(listeners()).toEqual(waiting));
      read();
      await vi.waitFor(() => expect(listeners()).toEqual(idle));
    }
    socket.send(JSON.stringify({ type: 'exit' }));
    expect(await closed).toBe(1000);
  });

  it('listens to the client again when a program never reads its input', async () => {
    const { socket, closed, listeners, idle } = await slowReader(100);
    socket.send(new Uint8Array(100_000));
    await vi.waitFor(() => expect(listeners()).not.toEqual(idle));
    // Not seen while the socket is paused.
    socket.send(JSON.stringify({ type: 'exit' }));
    expect(await closed).toBe(1000);
    expect(listeners()).toEqual(idle);
  });

  it('answers flush and closes on a malformed or repeated request', async () => {
    const run = start();
    await run.ready();
    const flush = JSON.stringify({ type: 'flush' });
    const flushed = await converse(run.url('ws'), [flush, exec('sleep 0.2')]);
    expect(flushed.control[0]).toEqual({ type: 'flush', ...healthy });
    expect((await converse(run.url('ws'), ['not json'])).code).toBe(1007);
    expect((await converse(run.url('ws'), [exec('sleep 30'), exec('id')])).code).toBe(1008);
  });

  it('survives a synchronous spawn error (NUL byte) without crashing the daemon', async () => {
    const run = start();
    await run.ready();
    const bad = await converse(run.url('ws'), [exec('echo a\0b')]);
    expect(bad.code).toBe(1011);
    expect(bad.control).toContainEqual({ type: 'error', code: 'exec_failed' });
    const next = await converse(run.url('ws'), [exec('echo still-alive')]);
    expect(next.output).toBe('still-alive\n');
    expect(next.code).toBe(1000);
  });

  it('enforces the exec time limit even when a command leaves a background child', async () => {
    const run = start();
    await run.ready();
    const startedAt = Date.now();
    const result = await converse(run.url('ws'), [
      exec('sleep 6 & echo started', { timeoutSec: 1 }),
    ]);
    expect(result.output).toContain('started');
    expect(Date.now() - startedAt).toBeLessThan(4000);
    // The shell itself ended with 0, but the command as a whole did not finish.
    expect(result.control).toEqual([{ type: 'exit', code: null, signal: 'SIGKILL' }]);
    expect(result.code).toBe(1000);
  });

  it('ends a background child when the client disconnects after the shell has ended', async () => {
    let shell: ReturnType<typeof spawnShell> | undefined;
    const run = start({
      overrides: { spawnAgent: (options: { command: string }) => (shell = spawnShell(options)) },
    });
    await run.ready();
    const socket = new WebSocket(run.url('ws'));
    socket.binaryType = 'arraybuffer';
    let output = '';
    socket.onopen = () => socket.send(exec('sleep 30 & echo $!'));
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string') output += Buffer.from(data as ArrayBuffer).toString();
    };
    await vi.waitFor(() => {
      expect(output).toMatch(/^\d+\n$/u);
      expect(shell!.exitCode).toBe(0);
    });
    const alive = () => {
      try {
        return process.kill(Number(output), 0);
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    socket.close();
    await vi.waitFor(() => expect(alive()).toBe(false), 5000);
  });

  it('shares one flush between clients', async () => {
    const flushing = Promise.withResolvers<typeof healthy>();
    const requestStatus = vi.fn(async (cmd: string) =>
      cmd === 'flush' ? flushing.promise : healthy,
    );
    const run = start({ overrides: { requestStatus } });
    await run.ready();
    const flush = JSON.stringify({ type: 'flush' });
    const messages = [flush, flush, flush, exec('echo ready; cat'), new Uint8Array(0)];
    const sessions = [converse(run.url('ws'), messages), converse(run.url('ws'), messages)];
    await vi.waitFor(() => expect(requestStatus).toHaveBeenCalledWith('flush', 60_000));
    // Later than every flush message, because each connection handles its messages in order.
    for (const { control } of await Promise.all(sessions))
      expect(control).toEqual([{ type: 'exit', code: 0, signal: null }]);
    expect(requestStatus.mock.calls.filter(([cmd]) => cmd === 'flush')).toHaveLength(1);
    flushing.resolve(healthy);
  });

  it('accepts 256 fragments in a message and closes with 1009 on one more', async () => {
    const run = start();
    await run.ready();
    /** A masked client frame; the mask is zero, so the data stays readable. */
    const frame = (first: number, data = '') =>
      Buffer.concat([Buffer.from([first, 0x80 | data.length, 0, 0, 0, 0]), Buffer.from(data)]);
    const exchange = (frames: Buffer[]) =>
      new Promise<Buffer>((resolve, reject) => {
        const req = request(run.url('http'), {
          headers: {
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          },
        });
        req.on('upgrade', (_response, socket, head) => {
          const received = [head];
          socket.on('data', (chunk) => received.push(chunk));
          socket.on('error', reject);
          socket.on('close', () => resolve(Buffer.concat(received)));
          socket.write(Buffer.concat(frames));
        });
        req.on('error', reject);
        req.end();
      });
    const closed = (code: number) => Buffer.from([0x88, 2, code >> 8, code & 0xff]);
    const empty = (count: number) => Array.from({ length: count }, () => frame(0x00));
    // { type: 'exit' } asks for a normal close, so 1000 shows that the message arrived whole.
    const accepted = [frame(0x01, '{"type":'), ...empty(254), frame(0x80, '"exit"}')];
    expect(await exchange(accepted)).toEqual(closed(1000));
    expect(await exchange([frame(0x01), ...empty(256)])).toEqual(closed(1009));
  });
});
