// Seeded adversarial cases for ad-sandboxd. Every case derives from its own seed, which is in its
// name, so a failure in CI repeats exactly. The daemon runs in this process: an exception it does
// not handle fails the whole run, whichever case caused it.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealDriveKey } from '../../../packages/agent-drive/src/seal';
import {
  agentEnvironment,
  capConflicts,
  createDaemon,
  replayStateMatches,
} from './ad-sandboxd.mjs';

const driveId = '33333333-3333-4333-8333-333333333333';
const driveKey = randomBytes(32).toString('base64url');
const config = {
  sandboxId: '11111111-1111-4111-8111-111111111111',
  bootToken: 'boot-token',
  apiOrigin: 'https://agentdrive.xyz',
  idleTimeoutMs: 60_000,
};
const healthy = { mountHealth: 'mounted', pendingUploads: 0, conflicts: [] as string[] };
const MIB = 1024 * 1024;

// ---------------------------------------------------------------- seeded randomness

/** mulberry32 */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  /** A whole number from `min` to `max`, both included. */
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(values: readonly T[]) => values[int(0, values.length - 1)]!;
  const bytes = (length: number) => Buffer.from(Array.from({ length }, () => int(0, 255)));
  return { int, pick, bytes, chance: (share: number) => next() < share };
}
type Random = ReturnType<typeof random>;

const seeds = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);

// ---------------------------------------------------------------- a daemon to attack

/** Stands in for the `agent-drive mount` process. */
class FakeMount extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill() {
    this.exit(143);
    return true;
  }
  exit(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code);
  }
}

function boot(
  settings: { idleTimeoutMs?: number; replayState?: string } = {},
  overrides: Record<string, unknown> = {},
) {
  const reports: { path: string; raw: string }[] = [];
  const mount = new FakeMount();
  let publicKey = '';
  const daemon = createDaemon(
    { ...config, ...settings },
    {
      fetch: async (url: string, init: RequestInit) => {
        const path = url.split('/').at(-1)!;
        const raw = String(init.body ?? '');
        if (path === 'boot') publicKey = JSON.parse(raw).bootPublicKey;
        if (path === 'heartbeat' || path === 'idle-stopped') reports.push({ path, raw });
        if (path !== 'seal') return new Response(null, { status: 204 });
        const sealedDriveKey = await sealDriveKey(publicKey, driveId, driveKey);
        return Response.json({ sealedDriveKey, driveId, apiKey: 'api-key' });
      },
      spawnMount: () => mount,
      requestStatus: async () => healthy,
      endAgentProcesses: async () => undefined,
      port: 0,
      pollMs: 5,
      heartbeatMs: 1000,
      mountTimeoutMs: 5000,
      log: () => undefined,
      ...overrides,
    },
  );
  const exitCode: Promise<number> = daemon.run();
  const port = () => (daemon.server.address() as AddressInfo).port;
  const ready = () =>
    vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port()}/`)).status).toBe(200), {
      interval: 5,
      timeout: 5000,
    });
  const stop = () => {
    daemon.stop();
    return exitCode;
  };
  return { daemon, exitCode, reports, mount, port, ready, stop };
}

const ALIVE = 'still alive?';
const REAL = 'echo real shell';
type SpawnOptions = { command?: string; tty: boolean; cols: number; rows: number };

const spawnShell = (command: string) =>
  spawn('/bin/sh', ['-c', command], {
    env: agentEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe', 'ignore'],
    detached: true,
  });

/** A program that only answers `ALIVE`. Fuzzed commands must never reach a real shell. */
function fakeChild(command?: string) {
  const [stdin, stdout, stderr, control] = [0, 1, 2, 3].map(() => new PassThrough()) as [
    PassThrough,
    PassThrough,
    PassThrough,
    PassThrough,
  ];
  const child = Object.assign(new EventEmitter(), {
    ...{ stdin, stdout, stderr, control },
    stdio: [stdin, stdout, stderr, control],
  });
  if (command === ALIVE) {
    stdout.on('end', () => child.emit('close', 0, null));
    stdout.end('yes');
  }
  return child;
}

// ---------------------------------------------------------------- a raw WebSocket client

type FrameOptions = { fin?: boolean; rsv?: number; masked?: boolean; lengthBytes?: 0 | 2 | 8 };

/** One client frame. The options break the rules that a real client follows. */
function frame(
  rng: Random,
  opcode: number,
  payload: string | Buffer = '',
  options: FrameOptions = {},
) {
  const data = Buffer.from(payload);
  const { fin = true, rsv = 0, masked = true } = options;
  const { lengthBytes = data.length < 126 ? 0 : data.length < 65_536 ? 2 : 8 } = options;
  const header = Buffer.alloc(2 + lengthBytes);
  header[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
  header[1] =
    (masked ? 0x80 : 0) | (lengthBytes === 0 ? data.length : lengthBytes === 2 ? 126 : 127);
  if (lengthBytes === 2) header.writeUInt16BE(data.length, 2);
  if (lengthBytes === 8) header.writeBigUInt64BE(BigInt(data.length), 2);
  if (!masked) return Buffer.concat([header, data]);
  const mask = rng.bytes(4);
  for (let index = 0; index < data.length; index += 1) data[index]! ^= mask[index & 3]!;
  return Buffer.concat([header, mask, data]);
}

const EXIT = JSON.stringify({ type: 'exit' });
const text = (rng: Random, value: unknown) =>
  frame(rng, 1, typeof value === 'string' ? value : JSON.stringify(value));

/** What the server sent: the HTTP status, then every complete frame. */
function parse(received: Buffer) {
  const end = received.indexOf('\r\n\r\n');
  const frames: { opcode: number; data: Buffer }[] = [];
  if (end < 0) return { status: undefined, frames };
  const status = Number(received.toString('latin1', 0, end).split(' ')[1]);
  let at = end + 4;
  while (status === 101 && received.length >= at + 2) {
    // The server never fragments, masks or uses reserved bits.
    expect(received[at]! & 0xf0).toBe(0x80);
    expect(received[at + 1]! & 0x80).toBe(0);
    let length = received[at + 1]!;
    let start = at + 2;
    if (length === 126) {
      if (received.length < at + 4) break;
      length = received.readUInt16BE(at + 2);
      start = at + 4;
    }
    expect(length).not.toBe(127);
    if (received.length < start + length) break;
    frames.push({
      opcode: received[at]! & 0x0f,
      data: received.subarray(start, start + length),
    });
    at = start + length;
  }
  return { status, frames };
}
type Received = ReturnType<typeof parse>;

const ofOpcode = ({ frames }: Received, opcode: number) =>
  frames.filter((sent) => sent.opcode === opcode).map(({ data }) => data);
const control = (received: Received) =>
  ofOpcode(received, 1).map((data) => JSON.parse(data.toString()) as Record<string, unknown>);
const closeCode = (received: Received) => ofOpcode(received, 8)[0]?.readUInt16BE(0);

/** Opens a TCP connection and asks for an upgrade. `first` travels in the same segment. */
function dial(port: number, first: Buffer = Buffer.alloc(0), header = '') {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true, noDelay: true });
  let received = Buffer.alloc(0);
  let over = false;
  const waiting = new Set<() => void>();
  const wake = () => waiting.forEach((check) => check());
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
    wake();
  });
  for (const event of ['end', 'error', 'close'])
    socket.on(event, () => {
      over = true;
      wake();
    });
  const lines = [
    'GET /ws HTTP/1.1',
    'Host: sandbox',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    ...(header ? [header] : []),
    '\r\n',
  ];
  socket.write(Buffer.concat([Buffer.from(lines.join('\r\n')), first]));
  const wait = (done: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!done() && !over) return;
        waiting.delete(check);
        if (done()) resolve();
        else reject(new Error(`The daemon hung up after ${received.length} bytes.`));
      };
      waiting.add(check);
      check();
    });
  return {
    socket,
    until: (test: (received: Received) => boolean) => wait(() => test(parse(received))),
    /** Resolves with everything received once the daemon has ended the connection. */
    async ended() {
      await wait(() => over);
      socket.destroy();
      return parse(received);
    },
  };
}

/** Sends `chunks` one event loop turn apart and waits for the daemon to end the connection. */
async function exchange(port: number, chunks: Buffer[]) {
  const client = dial(port, chunks[0]);
  for (const chunk of chunks.slice(1)) {
    await turn();
    client.socket.write(chunk);
  }
  return client.ended();
}

/** Cuts a byte stream at random places, which need not be the edges of frames. */
function cut(rng: Random, stream: Buffer) {
  const at = Array.from({ length: rng.int(0, 5) }, () => rng.int(0, stream.length));
  const edges = [0, ...at.sort((a, b) => a - b), stream.length];
  return edges.slice(1).map((edge, index) => stream.subarray(edges[index], edge));
}

/** The daemon still serves a normal client from start to end. */
async function expectAlive(port: number, command = ALIVE, output = 'yes') {
  const received = await exchange(port, [text(random(0), { type: 'exec', command })]);
  expect(Buffer.concat(ofOpcode(received, 2)).toString()).toBe(output);
  expect(control(received)).toEqual([{ type: 'exit', code: 0, signal: null }]);
  expect(closeCode(received)).toBe(1000);
}

// ---------------------------------------------------------------- the cases

describe('hostile WebSocket frames', () => {
  let run: ReturnType<typeof boot>;
  beforeAll(async () => {
    run = boot(
      {},
      {
        spawnAgent: ({ command }: SpawnOptions) =>
          command === REAL ? spawnShell(REAL) : fakeChild(command),
      },
    );
    await run.ready();
  });
  afterAll(() => run.stop());

  type Attack = (rng: Random) => { frames: Buffer[]; codes: number[] };
  const small = (rng: Random) => rng.bytes(rng.int(0, 125));
  const badUtf8 = ['ff', 'c0af', 'eda080', 'f4908080', '80', 'e282', 'f09f98'].map((hex) =>
    Buffer.from(hex, 'hex'),
  );

  /** Where two codes are listed, the daemon is laxer than RFC 6455 but does no harm. */
  const attacks: [name: string, attack: Attack][] = [
    [
      'an unmasked frame',
      (rng) => ({
        frames: [frame(rng, rng.pick([0, 1, 2, 8, 9, 10]), small(rng), { masked: false })],
        codes: [1002],
      }),
    ],
    [
      'reserved bits',
      (rng) => ({
        frames: [frame(rng, rng.pick([1, 2, 9]), small(rng), { rsv: rng.int(1, 7) })],
        codes: [1002],
      }),
    ],
    [
      'a reserved data opcode',
      (rng) => ({
        frames: [frame(rng, rng.int(3, 7), small(rng), { fin: rng.chance(0.5) })],
        codes: [1002],
      }),
    ],
    [
      'a reserved control opcode',
      (rng) => ({
        frames: [frame(rng, rng.int(11, 15), small(rng)), text(rng, EXIT)],
        codes: [1002],
      }),
    ],
    [
      'a fragmented control frame',
      (rng) => ({
        frames: [frame(rng, rng.int(8, 15), small(rng), { fin: false })],
        codes: [1002],
      }),
    ],
    [
      'an oversized control frame',
      (rng) => ({
        frames: [frame(rng, rng.int(8, 15), rng.bytes(rng.int(126, 2000)))],
        codes: [1002],
      }),
    ],
    [
      'more than 256 fragments',
      (rng) => ({
        frames: [
          frame(rng, rng.int(1, 2), 'x', { fin: false }),
          ...Array.from({ length: rng.int(256, 400) }, () =>
            frame(rng, 0, rng.bytes(rng.int(0, 3)), { fin: false }),
          ),
        ],
        codes: [1009],
      }),
    ],
    [
      'a flood of empty continuations',
      (rng) => ({
        frames: [
          frame(rng, 1, '', { fin: false }),
          ...Array.from({ length: rng.int(1000, 3000) }, () => frame(rng, 0, '', { fin: false })),
        ],
        codes: [1009],
      }),
    ],
    [
      'a declared length over 1 MiB',
      (rng) => {
        const header = Buffer.concat([Buffer.from([0x82, 0xff]), Buffer.alloc(8), rng.bytes(4)]);
        const length = rng.pick([
          BigInt(MIB + rng.int(1, 5000)),
          BigInt(rng.int(MIB + 1, 2 ** 40)),
          2n ** 63n + BigInt(rng.int(0, 1000)),
          2n ** 64n - 1n,
        ]);
        header.writeBigUInt64BE(length, 2);
        return { frames: [header, rng.bytes(rng.int(0, 100))], codes: [1009] };
      },
    ],
    [
      'a length that is not minimal',
      (rng) => ({
        frames: [frame(rng, 1, EXIT, { lengthBytes: rng.pick([2, 8] as const) })],
        codes: [1000, 1002],
      }),
    ],
    [
      'a malformed close payload',
      (rng) => ({
        frames: [
          frame(
            rng,
            8,
            rng.pick([
              rng.bytes(1),
              Buffer.from([0x03, 0xed]), // 1005 must never be sent.
              Buffer.from([0, 0]),
              Buffer.concat([Buffer.from([0x03, 0xe8]), rng.pick(badUtf8)]),
            ]),
          ),
        ],
        codes: [1000, 1002, 1007],
      }),
    ],
    [
      'invalid UTF-8 instead of JSON',
      (rng) => ({
        frames: [frame(rng, 1, Buffer.concat([rng.pick(badUtf8), Buffer.from(EXIT)]))],
        codes: [1007],
      }),
    ],
    [
      'a continuation of nothing',
      (rng) => ({
        frames: [frame(rng, 0, small(rng), { fin: rng.chance(0.5) })],
        codes: [1002],
      }),
    ],
    [
      'a message inside another message',
      (rng) => ({
        frames: [
          frame(rng, rng.int(1, 2), small(rng), { fin: false }),
          frame(rng, rng.int(1, 2), small(rng), { fin: rng.chance(0.5) }),
        ],
        codes: [1002],
      }),
    ],
    [
      'control frames between fragments, which is allowed',
      (rng) => {
        const at = rng.int(0, EXIT.length);
        return {
          frames: [
            frame(rng, 1, EXIT.slice(0, at), { fin: false }),
            frame(rng, 10, small(rng)),
            frame(rng, 0, '', { fin: false }),
            frame(rng, 9, small(rng)),
            frame(rng, 0, EXIT.slice(at)),
          ],
          codes: [1000],
        };
      },
    ],
    [
      'a soup of masked frames',
      (rng) => ({
        frames: [
          ...Array.from({ length: rng.int(1, 40) }, () =>
            frame(rng, rng.int(0, 15), rng.bytes(rng.int(0, 200)), { fin: rng.chance(0.7) }),
          ),
          // Ends the soups that broke no rule.
          frame(rng, 1, '', { masked: false }),
        ],
        codes: [1000, 1002, 1007, 1008, 1009],
      }),
    ],
  ];
  const attackCases = attacks.flatMap(([name, attack], index) =>
    seeds(1000 * (index + 1), 8).map((seed) => [name, seed, attack] as const),
  );

  it.each(attackCases)('survives %s (seed %i)', async (_name, seed, attack) => {
    const rng = random(seed);
    const pings = Array.from({ length: rng.int(0, 3) }, () => small(rng));
    const harmless = pings.flatMap((data) => [
      frame(rng, 9, data),
      frame(rng, 10, small(rng)),
      text(rng, { type: 'resize', cols: rng.int(-5, 5000), rows: rng.int(-5, 5000) }),
    ]);
    const { frames, codes } = attack(rng);
    const stream = Buffer.concat([...harmless, ...frames]);
    const received = await exchange(run.port(), cut(rng, stream));
    expect(received.status).toBe(101);
    expect(codes).toContain(closeCode(received));
    // Everything before the attack was answered, in order, and nothing follows the close.
    expect(ofOpcode(received, 10).slice(0, pings.length)).toEqual(pings);
    expect(received.frames.at(-1)!.opcode).toBe(8);
    await expectAlive(run.port());
  });

  it.each(seeds(20_000, 24))('waits for the rest of a truncated frame (seed %i)', async (seed) => {
    const rng = random(seed);
    const whole = frame(rng, 1, EXIT.padEnd(rng.pick([EXIT.length, 200, 70_000])));
    // Most often inside the header, which is at most 14 bytes long.
    const at = rng.int(1, rng.chance(0.7) ? 14 : whole.length - 1);
    const ping = rng.bytes(8);
    const client = dial(run.port(), Buffer.concat([frame(rng, 9, ping), whole.subarray(0, at)]));
    await client.until((received) => ofOpcode(received, 10).length === 1);
    if (rng.chance(0.5)) {
      client.socket.resetAndDestroy();
    } else {
      client.socket.write(whole.subarray(at));
      const received = await client.ended();
      expect(ofOpcode(received, 10)).toEqual([ping]);
      expect(closeCode(received)).toBe(1000);
    }
    await expectAlive(run.port());
  });

  it.each(seeds(21_000, 16))('survives noise and a reset (seed %i)', async (seed) => {
    const rng = random(seed);
    const client = dial(run.port());
    await client.until(({ status }) => status === 101);
    for (const chunk of cut(rng, rng.bytes(rng.int(1, 3000)))) {
      client.socket.write(chunk);
      await turn();
    }
    client.socket.resetAndDestroy();
    await expectAlive(run.port());
  });

  it('accepts a message of exactly 1 MiB, and refuses fragments that add up to one byte more', async () => {
    const rng = random(22_000);
    const full = Buffer.from(EXIT.padEnd(MIB));
    expect(closeCode(await exchange(run.port(), [frame(rng, 1, full)]))).toBe(1000);
    const at = rng.int(1, MIB - 1);
    const over = [
      frame(rng, 1, full.subarray(0, at), { fin: false }),
      frame(rng, 0, full.subarray(at), { fin: false }),
      frame(rng, 0, ' '),
    ];
    expect(closeCode(await exchange(run.port(), over))).toBe(1009);
  });

  it('still runs a real command after all of that', async () => {
    await expectAlive(run.port(), REAL, 'real shell\n');
  });

  // Decoding would put U+FFFD in place of bad bytes, so a command could run that the client did not
  // send. RFC 6455, 8.1 requires a close with 1007.
  it('refuses invalid UTF-8 inside a JSON string', async () => {
    const rng = random(23_000);
    const codes = [];
    for (const bad of badUtf8) {
      const message = [Buffer.from('{"type":"exit","note":"'), bad, Buffer.from('"}')];
      codes.push(closeCode(await exchange(run.port(), [frame(rng, 1, Buffer.concat(message))])));
    }
    expect(codes).toEqual(badUtf8.map(() => 1007));
  });

  // RFC 6455, 5.2 requires the connection to fail.
  it('refuses reserved control opcodes', async () => {
    const rng = random(23_100);
    const codes = [];
    for (const opcode of [11, 12, 13, 14, 15])
      codes.push(closeCode(await exchange(run.port(), [frame(rng, opcode), text(rng, EXIT)])));
    expect(codes).toEqual([1002, 1002, 1002, 1002, 1002]);
  });

  // RFC 6455, 5.5.1: a payload must start with a 2-byte code.
  it('answers a 1-byte close payload with a protocol error', async () => {
    const rng = random(23_200);
    expect(closeCode(await exchange(run.port(), [frame(rng, 8, 'x')]))).toBe(1002);
  });

  // Node's HTTP server allows half-open sockets and drops its own `end` listener at the upgrade.
  // Without one in the daemon, the session, its process and one of the 32 places would stay after a
  // client's FIN until pings fail.
  it('ends the session when the client ends the TCP connection', async () => {
    const client = dial(run.port());
    await client.until(({ status }) => status === 101);
    client.socket.end();
    const outcome = await Promise.race([
      client.ended().then(() => 'ended'),
      sleep(300, 'still open'),
    ]);
    client.socket.destroy();
    expect(outcome).toBe('ended');
  });
});

describe('hostile control messages', () => {
  type Spawned = SpawnOptions & { child: ReturnType<typeof fakeChild>; timersBefore: number };
  let run: ReturnType<typeof boot>;
  let spawned: Spawned[] = [];
  let timers: { mock: { calls: unknown[][] } };
  beforeAll(async () => {
    timers = vi.spyOn(globalThis, 'setTimeout');
    run = boot(
      {},
      {
        spawnAgent: (options: SpawnOptions) => {
          // Node refuses the NUL before it starts anything, as the production version does.
          if (options.command?.includes('\0')) return spawnShell(options.command);
          const child = fakeChild(options.command);
          spawned.push({ ...options, child, timersBefore: timers.mock.calls.length });
          return child;
        },
      },
    );
    await run.ready();
  });
  afterAll(async () => {
    await run.stop();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    spawned = [];
  });

  const objectKeys = Reflect.ownKeys(Object.prototype);
  const sendAll = (rng: Random, messages: (string | Buffer)[]) =>
    exchange(
      run.port(),
      cut(
        rng,
        Buffer.concat(messages.map((data) => frame(rng, typeof data === 'string' ? 1 : 2, data))),
      ),
    );

  // JSON has no NaN or Infinity, but 1e999 parses to Infinity.
  const sizes: [json: string, accepted: boolean][] = [
    ...['1', '80', '1000', '1e3', '7.0'].map((json) => [json, true] as [string, boolean]),
    ...['-1', '0', '-0', '1001', '1e999', '-1e999', '9007199254740993', '80.5', '1e-7'].map(
      (json) => [json, false] as [string, boolean],
    ),
    ...['"80"', '"80 24\\n9"', 'null', 'true', '[80]', '{}', '{"valueOf":80}'].map(
      (json) => [json, false] as [string, boolean],
    ),
  ];
  const timeouts: [json: string, seconds: number][] = [
    ...(['-1', '0', '-0', '1', '-9007199254740993'].map((json) => [json, 1]) as [string, number][]),
    ['30', 30],
    ...(['900', '901', '1e15', '1e999', '-1e999', '1.5', '"5"', 'null', 'true', '[5]', '{}'].map(
      (json) => [json, 900],
    ) as [string, number][]),
  ];
  const junk = [
    '"__proto__":{"tty":true,"cols":7,"command":"polluted","polluted":1}',
    '"constructor":{"prototype":{"tty":true,"polluted":1}}',
    '"prototype":{"tty":true,"polluted":1}',
    '"uid":0,"env":{"LD_PRELOAD":"/tmp/x"},"cwd":"/root"',
    '"hasOwnProperty":null,"toString":1',
  ];

  it.each(seeds(30_000, 48))('uses only sane numbers and own fields (seed %i)', async (seed) => {
    const rng = random(seed);
    const [cols, rows, newCols, newRows] = [0, 1, 2, 3].map(() => rng.pick(sizes)) as [
      ...[[string, boolean], [string, boolean], [string, boolean], [string, boolean]],
    ];
    const [timeoutSec, seconds] = rng.pick(timeouts);
    const tty = rng.chance(0.5);
    const resize = `{"type":"resize","cols":${newCols[0]},"rows":${newRows[0]},${rng.pick(junk)}}`;
    const received = await sendAll(rng, [
      ...Array.from({ length: rng.int(0, 3) }, () => resize),
      `{${rng.pick(junk)},"type":"exec","command":"c","cols":${cols[0]},"rows":${rows[0]},` +
        `"timeoutSec":${timeoutSec}${tty ? ',"tty":true' : rng.pick(['', ',"tty":1', ',"tty":"true"'])}}`,
      resize,
      EXIT,
    ]);
    const size = ([json, accepted]: [string, boolean], fallback: number) =>
      accepted ? Number(json) : fallback;

    expect(closeCode(received)).toBe(1000);
    expect(spawned).toHaveLength(1);
    const { child, timersBefore, ...options } = spawned[0]!;
    expect(options).toEqual({ command: 'c', tty, cols: size(cols, 80), rows: size(rows, 24) });
    // The daemon sets the time limit in the same tick, so it is the next timer.
    expect(timers.mock.calls[timersBefore]![1]).toBe(seconds * 1000);
    // Only the resize that came after `exec` reaches the terminal, as two plain numbers.
    const resized = child.control.read() as Buffer | null;
    expect(resized?.toString()).toBe(
      tty ? `${size(newCols, 80)} ${size(newRows, 24)}\n` : undefined,
    );
    expect(Reflect.ownKeys(Object.prototype)).toEqual(objectKeys);
    await expectAlive(run.port());
  });

  const deep = (open: string, close: string, depth: number) =>
    open.repeat(depth) + '1' + close.repeat(depth);
  const exec = '{"type":"exec","command":"c"}';
  const refused: [name: string, messages: (string | Buffer)[], code: number, spawns: number][] = [
    ['a type only in __proto__', ['{"__proto__":{"type":"exec","command":"c"}}'], 1008, 0],
    ['a type only in constructor', ['{"constructor":{"type":"exec","command":"c"}}'], 1008, 0],
    ...['__proto__', 'constructor', 'toString', 'EXEC', 'exec ', 'exec\\u0000', '', 'shell'].map(
      (type) =>
        [`the type "${type}"`, [`{"type":"${type}","command":"c"}`], 1008, 0] as [
          ...[string, string[], number, number],
        ],
    ),
    ...['1', 'null', 'true', '["exec"]', '{"toString":"exec"}'].map(
      (type) =>
        [`the type ${type}`, [`{"type":${type},"command":"c"}`], 1008, 0] as [
          ...[string, string[], number, number],
        ],
    ),
    ...['null', '1', 'true', '"exec"', '[]', '{}', '[{"type":"exec"}]'].map(
      (json) => [`the message ${json}`, [json], 1008, 0] as [string, string[], number, number],
    ),
    ...[
      '',
      ' ',
      '{',
      'NaN',
      'undefined',
      "{'type':'exec'}",
      '{"type":"exec",}',
      `\ufeff${EXIT}`,
    ].map(
      (json) =>
        [`the broken JSON ${JSON.stringify(json)}`, [json], 1007, 0] as [
          ...[string, string[], number, number],
        ],
    ),
    ['a number that JSON does not have', ['{"type":"exec","command":"c","cols":NaN}'], 1007, 0],
    ...['""', 'null', '0', '7', 'true', '[]', '["id"]', '{}', '{"toString":"id"}'].map(
      (command) =>
        [`the command ${command}`, [`{"type":"exec","command":${command}}`], 1008, 0] as [
          ...[string, string[], number, number],
        ],
    ),
    ['a key given twice', ['{"type":"exec","command":"c","command":""}'], 1008, 0],
    ['deep arrays', [deep('[', ']', 50_000)], 1008, 0],
    ['deep objects', [deep('{"type":', '}', 50_000)], 1008, 0],
    ['a deep __proto__', [deep('{"__proto__":', '}', 50_000)], 1008, 0],
    ['deep JSON that never ends', ['['.repeat(200_000)], 1007, 0],
    ['input before exec', [Buffer.from('id\n'), exec], 1008, 0],
    ['end of input before exec', [Buffer.alloc(0), exec], 1008, 0],
    ['a second exec', [exec, exec], 1008, 1],
    ['a second exec for a shell', [exec, '{"type":"exec"}'], 1008, 1],
    ['many more execs', [exec, ...Array.from({ length: 50 }, () => exec)], 1008, 1],
    ['an exec after exit', [EXIT, exec], 1000, 0],
    // `tty` is already set when the spawn throws, and there is no terminal to resize.
    [
      'a NUL in the command, then a resize',
      ['{"type":"exec","command":"a\\u0000b","tty":true}', '{"type":"resize","cols":9}'],
      1011,
      0,
    ],
    ['only a NUL as the command', ['{"type":"exec","command":"\\u0000"}'], 1011, 0],
  ];

  it.each(refused.map((row, index) => [row[0], 31_000 + index, row] as const))(
    'refuses %s (seed %i)',
    async (_name, seed, [, messages, code, spawns]) => {
      const received = await sendAll(random(seed), messages);
      expect(closeCode(received)).toBe(code);
      expect(spawned).toHaveLength(spawns);
      expect(control(received)).toEqual(
        code === 1011 ? [{ type: 'error', code: 'exec_failed' }] : [],
      );
      expect(Reflect.ownKeys(Object.prototype)).toEqual(objectKeys);
      await expectAlive(run.port());
    },
  );
});

describe('flush storms', () => {
  it.each(seeds(40_000, 6))('runs one flush at a time and answers all (seed %i)', async (seed) => {
    const rng = random(seed);
    let started = 0;
    let active = 0;
    let peak = 0;
    let settled = false;
    const run = boot(
      {},
      {
        requestStatus: async (cmd: string) => {
          if (cmd !== 'flush' || settled) return healthy;
          started += 1;
          active += 1;
          peak = Math.max(peak, active);
          await sleep(rng.int(0, 3));
          active -= 1;
          if (rng.chance(0.3)) throw new Error('The mount did not answer.');
          return healthy;
        },
      },
    );
    await run.ready();
    const counts = Array.from({ length: rng.int(2, 10) }, () => rng.int(10, 80));
    await Promise.all(
      counts.map(async (count, index) => {
        // Its own generator, so that the order in which clients run does not change what they send.
        const rng = random(seed * 100 + index);
        const client = dial(run.port());
        const flushes = Array.from({ length: count }, () => text(rng, { type: 'flush' }));
        for (const chunk of cut(rng, Buffer.concat(flushes))) {
          client.socket.write(chunk);
          await sleep(rng.int(0, 2));
        }
        await client.until((received) => ofOpcode(received, 1).length >= count);
        client.socket.write(text(rng, EXIT));
        const received = await client.ended();
        expect(closeCode(received)).toBe(1000);
        const replies = control(received);
        expect(replies).toHaveLength(count);
        for (const reply of replies)
          expect([
            { type: 'flush', ...healthy },
            { type: 'error', code: 'flush_failed' },
          ]).toContainEqual(reply);
      }),
    );
    expect(peak).toBe(1);
    expect(active).toBe(0);
    expect(started).toBeLessThan(counts.reduce((sum, count) => sum + count, 0));
    settled = true;
    expect(await run.stop()).toBe(0);
  });
});

describe('hostile fly-replay-src headers', () => {
  const state = random(50_000).bytes(32).toString('base64url');
  let run: ReturnType<typeof boot>;
  beforeAll(async () => {
    run = boot({ replayState: state }, { spawnAgent: () => fakeChild(ALIVE) });
    await run.ready();
  });
  afterAll(() => run.stop());

  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const token = (rng: Random, length: number) =>
    Array.from({ length }, () => rng.pick([...LETTERS])).join('');
  /** The state with one character changed. */
  const mutated = (rng: Random) => {
    const at = rng.int(0, state.length - 1);
    const other = rng.pick([...LETTERS].filter((letter) => letter !== state[at]));
    return state.slice(0, at) + other + state.slice(at + 1);
  };
  const split = (rng: Random, separator: string) => {
    const at = rng.int(1, state.length - 1);
    return `state=${state.slice(0, at)}${separator}${state.slice(at)}`;
  };
  const swapCase = (value: string) =>
    value.replace(/[a-z]/giu, (c) => (c < 'a' ? c.toLowerCase() : c.toUpperCase()));

  /** `undefined` leaves the header out. */
  const invalid: [name: string, make: (rng: Random) => string | undefined][] = [
    ['no header', () => undefined],
    ['an empty header', (rng) => rng.pick(['', ' ', ';', ',', '=', ';;,,'])],
    ['no value', (rng) => rng.pick(['state', 'state=', 'state=;', 'state=""'])],
    ['no name', () => state],
    ['another state', (rng) => `state=${token(rng, 43)}`],
    ['one changed character', (rng) => `state=${mutated(rng)}`],
    ['a shorter state', (rng) => `state=${state.slice(0, rng.int(1, 42))}`],
    ['a state without its start', (rng) => `state=${state.slice(rng.int(1, 42))}`],
    ['a suffix', (rng) => `state=${state}${rng.pick(['_extra', '=', '.', '%00', 'A', ' x'])}`],
    ['a prefix', (rng) => `state=${rng.pick(['x', '=', '"', '%20', 'state='])}${state}`],
    ['a longer name', (rng) => `${rng.pick(['x', '_', 'x-', 'old.', '"', '1'])}state=${state}`],
    ['a name in capitals', (rng) => `${rng.pick(['State', 'STATE', 'sTATE'])}=${state}`],
    ['swapped case', () => `state=${swapCase(state)}`],
    ['space around "="', (rng) => `state${rng.pick([' = ', '= ', ' =', '=\t'])}${state}`],
    ['another separator', (rng) => `state${rng.pick([':', '==', '=>', ';=', '=;'])}${state}`],
    [
      'the state twice',
      (rng) => `state=${state}${rng.pick([';', ',', '; ', ' , '])}state=${state}`,
    ],
    ['a guess first', (rng) => `state=${token(rng, 43)};state=${state}`],
    ['a guess last', (rng) => `state=${state}${rng.pick([';', ','])}state=${mutated(rng)}`],
    ['an empty state too', (rng) => rng.pick([`state=;state=${state}`, `state=${state};state=`])],
    ['a separator that is not one', (rng) => `a=1${rng.pick(['|', '&', ' ', ':'])}state=${state}`],
    ['a split state', (rng) => split(rng, rng.pick([';', ',', ' ', '\t', ';state=']))],
    [
      'Unicode lookalikes',
      (rng) => `${rng.pick(['ѕtate', 'ｓtate', 'stаte', 'state\u200b'])}=${state}`,
    ],
    [
      'Unicode in the state',
      (rng) => split(rng, rng.pick(['\u200b', '\u0301', 'é', '😀', '\ufeff'])),
    ],
    ['two headers', () => `state=${state}\r\nfly-replay-src: state=${state}`],
    ['a line break', (rng) => split(rng, rng.pick(['\r\n', '\n', '\r', '\r\n ', '\r\n\t', '\0']))],
  ];
  const invalidCases = invalid.flatMap(([name, make], index) =>
    seeds(51_000 + 100 * index, 3).map((seed) => [name, seed, make] as const),
  );

  /** Asks for an upgrade, and hangs up properly if it is granted. */
  async function upgrade(source: string | undefined) {
    const header = source === undefined ? '' : `fly-replay-src: ${source}`;
    const client = dial(run.port(), undefined, header);
    await client.until(({ status }) => status !== undefined);
    client.socket.write(text(random(1), EXIT));
    return (await client.ended()).status;
  }

  it.each(invalidCases)('refuses %s (seed %i)', async (name, seed, make) => {
    const source = make(random(seed));
    const status = await upgrade(source);
    // Node's own parser refuses a broken header line before the daemon sees it.
    if (name === 'a line break') expect([400, 403]).toContain(status);
    else expect(status).toBe(403);
    if (source !== undefined) expect(replayStateMatches(source, state)).toBe(false);
  });

  it.each([
    ['alone', `state=${state}`],
    ['last', `instance=m1;region=iad;t=1;state=${state}`],
    ['first', `state=${state};instance=m1;region=iad`],
    ['between spaces and empty parts', ` ;; instance=m1 ;  state=${state} ;; `],
    ['next to similar names', `xstate=no;State=no;state=${state};states=no`],
    ['with a second header', `instance=m1\r\nfly-replay-src: state=${state}`],
  ])('accepts the exact state: %s', async (_name, source) => {
    expect(await upgrade(source)).toBe(101);
  });

  it('never accepts a random edit of the state', () => {
    const rng = random(59_000);
    for (let round = 0; round < 2000; round += 1) {
      const at = rng.int(0, state.length - 1);
      const edited = rng.pick([
        mutated(rng),
        state.slice(0, at) + state.slice(at + 1),
        state.slice(0, at) + rng.pick([...LETTERS]) + state.slice(at),
      ]);
      expect(replayStateMatches(`state=${edited}`, state), edited).toBe(false);
    }
  });
});

describe('hostile conflict lists', () => {
  const size = (paths: string[]) => paths.reduce((sum, path) => sum + Buffer.byteLength(path), 0);
  // The control character and the quote grow when they are written as JSON.
  const glyphs = ['😀', '👩‍👩‍👧', '漢', '한', 'é', 'ß', 'a', '/', ' ', '"', '\u0001', '\u2028'];
  /** A path of at least `bytes` bytes, and less than 200 more. */
  const longPath = (rng: Random, bytes: number) => {
    const unit = Array.from({ length: rng.int(1, 6) }, () => rng.pick(glyphs)).join('');
    return `/${rng.int(0, 9)}${unit.repeat(Math.ceil(bytes / Buffer.byteLength(unit)))}`;
  };
  const conflictList = (rng: Random) =>
    Array.from({ length: rng.int(260, 500) }, () => longPath(rng, rng.int(400, 900)));

  const expectCapped = (kept: string[]) => {
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThanOrEqual(100);
    expect(size(kept)).toBeLessThanOrEqual(16 * 1024);
    for (const path of kept) expect(path.length).toBeGreaterThan(0);
  };

  it.each(seeds(60_000, 30))('keeps as many whole paths as fit (seed %i)', (seed) => {
    const rng = random(seed);
    const short = rng.chance(0.3);
    const paths = short
      ? Array.from({ length: rng.int(200, 5000) }, () => longPath(rng, rng.int(1, 20)))
      : conflictList(rng);
    if (!short) expect(size(paths)).toBeGreaterThan(100 * 1024);
    const kept = capConflicts(paths);
    expectCapped(kept);
    expect(kept).toEqual(paths.slice(0, kept.length));
    if (kept.length < 100) expect(size(paths.slice(0, kept.length + 1))).toBeGreaterThan(16 * 1024);
  });

  it.each(seeds(61_000, 12))('reports a first path that is too long (seed %i)', (seed) => {
    const rng = random(seed);
    const giant = longPath(rng, rng.int(16 * 1024 + 1, 200_000));
    const kept = capConflicts([giant, ...conflictList(rng)]);
    expectCapped(kept);
    expect(kept).toHaveLength(1);
    // The cut can fall inside a character, which then ends as U+FFFD.
    expect(giant.startsWith(kept[0]!.replace(/\ufffd+$/u, ''))).toBe(true);
  });

  it('counts bytes, not characters, at the exact limit', () => {
    const exact = '😀'.repeat(4096);
    expect(capConflicts([exact, 'x'])).toEqual([exact]);
    expect(capConflicts(['x', exact])).toEqual(['x']);
    expect(size(capConflicts([`${exact}x`]))).toBeLessThanOrEqual(16 * 1024);
  });

  it.each([
    ['idle', 62_000, 'idle-stopped', undefined],
    ['a signal', 62_001, 'heartbeat', undefined],
    ['a lost mount', 62_002, 'heartbeat', 'mount_failed'],
    ['a failed flush', 62_003, 'heartbeat', 'flush_failed'],
  ])('caps every report until the end: %s (seed %i)', async (ending, seed, path, errorCode) => {
    const rng = random(seed);
    const lists = Array.from({ length: 6 }, () => [
      ...(rng.chance(0.3) ? [longPath(rng, 50_000)] : []),
      ...conflictList(rng),
    ]);
    const stopsAlone = ending === 'idle' || ending === 'a failed flush';
    const run = boot(
      { idleTimeoutMs: stopsAlone ? 40 : 60_000 },
      {
        heartbeatMs: 1,
        flushTimeoutMs: 20,
        requestStatus: async (cmd: string) => {
          if (cmd === 'flush' && ending === 'a failed flush') throw new Error('no reply');
          return { ...healthy, conflicts: rng.pick(lists) };
        },
      },
    );
    if (!stopsAlone) {
      await vi.waitFor(() => expect(run.reports.length).toBeGreaterThan(5), { interval: 5 });
      if (ending === 'a signal') run.daemon.stop();
      else run.mount.exit(1);
    }
    expect(await run.exitCode).toBe(errorCode ? 1 : 0);
    expect(run.reports.length).toBeGreaterThan(1);
    for (const { raw } of run.reports) {
      expectCapped(JSON.parse(raw).conflicts);
      // The API refuses a larger body, and then nobody learns about the conflicts.
      expect(Buffer.byteLength(raw)).toBeLessThan(256 * 1024);
    }
    const last = run.reports.at(-1)!;
    expect(last.path).toBe(path);
    expect(JSON.parse(last.raw).errorCode).toBe(errorCode);
  });
});
