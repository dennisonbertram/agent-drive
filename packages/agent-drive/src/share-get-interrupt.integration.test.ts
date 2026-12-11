import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

beforeAll(async () => {
  execFileSync('pnpm', ['--filter', '@dennisonbertram/agent-drive', 'build'], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'pipe',
  });
  workDir = await mkdtemp(join(tmpdir(), 'agent-drive-share-stdout-'));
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
      execFileSync('mkfifo', [fifo]);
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
