import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { webcrypto } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeBase64Url } from './crypto.js';
import { seal } from './crypto-format.js';

// `share get URL --output -` streams plaintext to stdout. When the reader of that pipe stops
// reading, a stdout write stays queued in libuv forever. An interrupt must still end the
// process with the conventional status: the queued write must not keep Node alive.
//
// The built CLI runs as a real subprocess. Its stdout is a FIFO whose read end this test
// holds open but never reads, so a queued write can never complete. A preload module
// reports over IPC once a stdout write is really pending in libuv (writeQueueSize > 0); only
// then is the signal sent, to that child alone. All data is synthetic and served from
// 127.0.0.1.

const SHARE_ID = 'StdoutInterruptShare_1';
const CLI = resolve('packages/agent-drive/dist/cli.js');
const BARRIER_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 10_000;

// Runs inside the CLI process before cli.js. The IPC channel is unref'd so it never keeps
// the CLI alive by itself, and is closed right after the report.
const PRELOAD = `
process.channel?.unref();
const stdout = process.stdout;
const write = stdout.write;
let reported = false;
stdout.write = function (...args) {
  const result = write.apply(this, args);
  const queued = this._handle?.writeQueueSize ?? 0;
  if (!reported && queued > 0) {
    reported = true;
    process.send({ pendingStdoutBytes: queued }, () => process.disconnect());
  }
  return result;
};
`;

let server: Server | undefined;
let origin = '';
let shareUrl = '';
let workDir = '';

function withTimeout<T>(promise: Promise<T>, ms: number, what: string) {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${ms}ms waiting for ${what}.`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

// Setup helpers get an explicit allowlist — never credentials, AGENT_DRIVE_* settings,
// NODE_OPTIONS, or user config locations. mkfifo needs only PATH; the pnpm build also needs
// the tool and cache locations corepack/pnpm use.
const HELPER_ENV_ALLOWLIST = {
  mkfifo: ['PATH'],
  build: ['PATH', 'HOME', 'TMPDIR', 'COREPACK_HOME', 'PNPM_HOME', 'XDG_CACHE_HOME'],
} as const;
function helperEnv(kind: keyof typeof HELPER_ENV_ALLOWLIST): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  for (const name of HELPER_ENV_ALLOWLIST[kind])
    if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

// Proof that the REAL helper calls pass their explicit env: each call runs with a synthetic
// AGENT_DRIVE_TEST_SENTINEL and a harmless NODE_OPTIONS set in this process, and resolves the
// tool through a test-only PATH shim. The shim fails (status 97) if either name reached it —
// it tests presence only and never prints a value — otherwise it records that it ran, drops
// its own directory from PATH (so nothing below it is intercepted again), and execs the real
// tool, resolved before any PATH change, with the same args and env.
type Tool = 'pnpm' | 'mkfifo';
const SENTINEL_ENV = {
  AGENT_DRIVE_TEST_SENTINEL: 'synthetic-sentinel',
  NODE_OPTIONS: '--no-deprecation',
};
let shimDir = '';
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const shimRuns = (tool: Tool) =>
  readFileSync(join(shimDir, `${tool}.runs`), 'utf8')
    .split('\n')
    .filter(Boolean).length;

function resolveTool(name: Tool) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  throw new Error(`${name} was not found on PATH.`);
}

function installShim(tool: Tool) {
  const evidence = join(shimDir, `${tool}.runs`);
  writeFileSync(evidence, '');
  writeFileSync(
    join(shimDir, tool),
    [
      '#!/bin/sh',
      'if [ -n "${AGENT_DRIVE_TEST_SENTINEL+x}" ] || [ -n "${NODE_OPTIONS+x}" ]; then',
      `  echo 'share-get test shim: forbidden inherited environment reached ${tool}' >&2`,
      '  exit 97',
      'fi',
      `echo ran >> ${shellQuote(evidence)}`,
      `SHIM_DIR=${shellQuote(shimDir)}`,
      'PATH=${PATH#"$SHIM_DIR:"}',
      'export PATH',
      `exec ${shellQuote(resolveTool(tool))} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

// Synchronous bracket: the sentinels and shim PATH exist only while the real call runs, and
// no other test work can interleave with it.
function viaShim<T>(tool: Tool, run: () => T): T {
  const before = shimRuns(tool);
  const names = ['PATH', ...Object.keys(SENTINEL_ENV)];
  const saved = names.map((name) => process.env[name]);
  process.env.PATH = `${shimDir}${delimiter}${saved[0] ?? ''}`;
  Object.assign(process.env, SENTINEL_ENV);
  try {
    const result = run();
    expect(shimRuns(tool)).toBe(before + 1);
    return result;
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'agent-drive-share-stdout-'));
  shimDir = join(workDir, 'shims');
  mkdirSync(shimDir);
  installShim('pnpm');
  installShim('mkfifo');
  viaShim('pnpm', () =>
    execFileSync('pnpm', ['--filter', '@dennisonbertram/agent-drive', 'build'], {
      cwd: process.cwd(),
      env: helperEnv('build'),
      stdio: 'pipe',
    }),
  );
  expect(statSync(CLI).isFile()).toBe(true);
  // Several MiB of synthetic plaintext: far more than a pipe buffer holds.
  const plaintext = new Uint8Array(4 * 1024 * 1024).fill(0x61);
  const fileKey = webcrypto.getRandomValues(new Uint8Array(32));
  const ciphertext = await seal(plaintext, fileKey, webcrypto.getRandomValues(new Uint8Array(8)));
  server = createServer((request, response) => {
    if (request.url === `/api/shares/${SHARE_ID}`) {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          name: 'stdout.bin',
          ciphertextSize: ciphertext.byteLength,
          expiresAt: '2099-01-01T00:00:00.000Z',
          downloadUrl: `${origin}/blob`,
        }),
      );
      return;
    }
    if (request.url === '/blob') {
      response.end(Buffer.from(ciphertext));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Share fixture server did not bind.');
  origin = `http://127.0.0.1:${address.port}`;
  shareUrl = `${origin}/s/${SHARE_ID}#k=${encodeBase64Url(fileKey)}`;
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((done) => server!.close(() => done()));
  }
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('share get --output - interrupts', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'exits %s with status %i while a stdout write is blocked on an unread pipe',
    async (signalName, expectedStatus) => {
      const fifo = join(workDir, `stdout-${signalName}.fifo`);
      viaShim('mkfifo', () => execFileSync('mkfifo', [fifo], { env: helperEnv('mkfifo') }));
      expect(statSync(fifo).isFIFO()).toBe(true);
      // Opening the read end non-blocking first lets the write end open without a reader
      // process; the read end is never read.
      const reader = await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      let child: ChildProcess | undefined;
      let exited: Promise<[number | null, NodeJS.Signals | null]> | undefined;
      try {
        const writer = await open(fifo, constants.O_WRONLY);
        try {
          child = spawn(
            process.execPath,
            [
              '--import',
              `data:text/javascript,${encodeURIComponent(PRELOAD)}`,
              CLI,
              'share',
              'get',
              shareUrl,
              '--output',
              '-',
              '--api',
              `${origin}/api`,
            ],
            {
              cwd: workDir,
              // A minimal environment: no inherited credentials or API settings.
              env: {
                NODE_ENV: 'test',
                PATH: process.env.PATH ?? '',
                HOME: workDir,
                AGENT_DRIVE_CONFIG: join(workDir, 'config.json'),
              },
              stdio: ['ignore', writer.fd, 'pipe', 'ipc'],
            },
          );
        } finally {
          // The child holds its own copy of the write end.
          await writer.close();
        }
        const running = child!;
        exited = once(running, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
        let stderr = '';
        running.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
        const barrier = once(running, 'message') as Promise<[{ pendingStdoutBytes: number }]>;
        const [report] = await withTimeout(
          Promise.race([
            barrier,
            exited.then(([code, signal]) => {
              throw new Error(`CLI exited (${code ?? signal}) before blocking: ${stderr}`);
            }),
          ]),
          BARRIER_TIMEOUT_MS,
          'a pending stdout write',
        );
        expect(report.pendingStdoutBytes).toBeGreaterThan(0);
        // The IPC channel is closed, so only the CLI's own handles can keep it alive.
        if (running.connected) await withTimeout(once(running, 'disconnect'), 5_000, 'IPC close');
        expect(running.kill(signalName)).toBe(true);
        const [code, signal] = await withTimeout(
          exited,
          EXIT_TIMEOUT_MS,
          `exit after ${signalName}`,
        );
        expect({ code, signal }).toEqual({ code: expectedStatus, signal: null });
        // A plain interrupt reports nothing.
        expect(stderr).toBe('');
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await withTimeout(exited!, 5_000, 'SIGKILL cleanup').catch(() => undefined);
        }
        await reader.close();
        await rm(fifo, { force: true });
      }
    },
    45_000,
  );
});
