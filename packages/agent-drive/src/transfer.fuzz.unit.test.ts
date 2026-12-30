// Uploads, downloads, share downloads and ranged reads against a hostile HTTP server on loopback.
// Every random value comes from a seeded generator, so a failure repeats.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, open, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentDriveClient } from './client.js';
import { decryptFile, encryptFile, generateDriveKey, unwrapFileKey } from './crypto.js';
import { getFile, putFile } from './node-transfer.js';
import { downloadShareToFile, downloadShareToStream } from './share-download.js';

const RUNS = Number(process.env.TRANSFER_FUZZ_RUNS ?? 1);
const DRIVE = '11111111-2222-4333-8444-555555555555';
const SHARE = 'abcdefghijklmnopqrstuv';
const KEY = generateDriveKey();
const MIB = 1024 * 1024;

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
  return { int, pick };
}
type Random = ReturnType<typeof random>;

type Stored = {
  id: string;
  plain: Uint8Array;
  ciphertext: Uint8Array;
  wrappedKey: string;
  fileKey: string;
};
const files: Stored[] = [];
let directory = '';
let origin = '';

const GET_FAULTS = [
  'ok',
  'drop',
  'short-length',
  'short-chunked',
  'extra',
  'overlong-length',
  'flip',
  'status-500',
  'status-403',
  'redirect',
  'partial-206',
  'other-file',
  'empty',
  'no-content',
  'stall',
] as const;
const PUT_FAULTS = [
  'ok',
  'early-200',
  'early-500',
  'late-500',
  'drop',
  'redirect',
  'stall',
  'commit-500',
  'commit-drop',
  'change-size',
  'change-same-size',
] as const;

/** What the server does next; each storage or commit request takes one entry. */
const world = {
  random: random(1),
  current: undefined as unknown as Stored,
  getFaults: [] as (typeof GET_FAULTS)[number][],
  putFault: 'ok' as (typeof PUT_FAULTS)[number],
  /** Replaces the live version after each metadata read, as a concurrent writer would. */
  rotate: false,
  onUpload: async () => {},
  uploads: new Map<string, { wrappedKey: string; bytes?: Uint8Array }>(),
  commits: [] as string[],
  metadataReads: 0,
};

const metadata = (file: Stored) => ({
  id: file.id,
  path: '/file',
  ciphertextSize: file.ciphertext.byteLength,
  wrappedKey: file.wrappedKey,
  agentId: 'agent',
  machineId: null,
  userId: null,
  tags: [],
  description: null,
  createdAt: '2026-01-01T00:00:00.000Z',
});

async function bodyOf(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function serveObject(file: Stored, request: IncomingMessage, response: ServerResponse) {
  const fault = world.getFaults.shift() ?? 'ok';
  const { int, pick } = world.random;
  let bytes = file.ciphertext;
  const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? '');
  const total = bytes.byteLength;
  const headers: Record<string, string> = {};
  let status = 200;
  if (range) {
    bytes = bytes.subarray(Number(range[1]), Number(range[2]) + 1);
    headers['content-range'] = `bytes ${range[1]}-${range[2]}/${total}`;
    status = 206;
  }
  // Frame edges are the interesting offsets; the rest are anywhere.
  const cut = Math.min(
    bytes.byteLength - 1,
    pick([0, 1, 24, 25, 26, 25 + MIB + 15, 25 + MIB + 16, bytes.byteLength - 1, int(total)]),
  );
  const send = (body: Uint8Array, length: number | undefined = body.byteLength) => {
    response.writeHead(status, {
      ...headers,
      ...(length === undefined ? {} : { 'content-length': String(length) }),
    });
    response.end(body);
  };
  switch (fault) {
    case 'ok':
      return send(bytes);
    case 'drop':
    case 'overlong-length':
      response.writeHead(status, {
        ...headers,
        'content-length': String(bytes.byteLength + (fault === 'drop' ? 0 : 9)),
      });
      response.write(fault === 'drop' ? bytes.subarray(0, cut) : bytes, () =>
        request.socket.destroy(),
      );
      return;
    case 'short-length':
      return send(bytes.subarray(0, cut));
    case 'short-chunked':
      response.writeHead(status, headers);
      response.write(bytes.subarray(0, cut));
      response.end();
      return;
    case 'extra':
      return send(Buffer.concat([bytes, Buffer.alloc(1 + int(70_000), 7)]));
    case 'flip': {
      const copy = Uint8Array.from(bytes);
      copy[cut]! ^= 1 << int(8);
      return send(copy);
    }
    case 'status-500':
    case 'status-403':
      status = fault === 'status-500' ? 500 : 403;
      return send(Buffer.from('<Error/>'));
    case 'redirect':
      response.writeHead(302, { location: `${origin}/object/${file.id}` });
      response.end();
      return;
    case 'partial-206':
      status = range ? 200 : 206;
      headers['content-range'] = `bytes ${cut}-${total - 1}/${total}`;
      return send(range ? file.ciphertext : bytes.subarray(cut));
    case 'other-file': {
      const other = pick(files.filter((candidate) => candidate !== file));
      return send(other.ciphertext.subarray(0, range ? bytes.byteLength : undefined));
    }
    case 'empty':
      return send(new Uint8Array(0));
    case 'no-content':
      response.writeHead(204);
      response.end();
      return;
    case 'stall':
      response.writeHead(status, { ...headers, 'content-length': String(bytes.byteLength) });
      response.write(bytes.subarray(0, cut));
  }
}

async function receiveObject(id: string, request: IncomingMessage, response: ServerResponse) {
  const upload = world.uploads.get(id)!;
  const reply = (status: number, headers = {}) => {
    response.writeHead(status, headers);
    response.end();
  };
  switch (world.putFault) {
    case 'early-200':
      return reply(200);
    case 'early-500':
      return reply(500);
    case 'redirect':
      return reply(307, { location: `${origin}/upload/${id}` });
    case 'stall':
      return;
    case 'drop': {
      let left = 1 + world.random.int(3 * MIB);
      request.on('data', (chunk: Buffer) => {
        left -= chunk.byteLength;
        if (left <= 0) request.socket.destroy();
      });
      request.on('end', () => request.socket.destroy());
      return;
    }
    default:
      await world.onUpload();
      upload.bytes = await bodyOf(request);
      return reply(world.putFault === 'late-500' ? 500 : 200);
  }
}

const server = createServer((request, response) => {
  request.on('error', () => undefined);
  response.on('error', () => undefined);
  void (async () => {
    const url = new URL(request.url!, origin);
    const json = (body: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const [, area, id] = url.pathname.split('/');
    if (area === 'object') return serveObject(files.find((f) => f.id === id)!, request, response);
    if (area === 'upload') return await receiveObject(id!, request, response);
    if (url.pathname.startsWith('/api/shares/'))
      return json({
        name: 'shared',
        ciphertextSize: world.current.ciphertext.byteLength,
        expiresAt: '2030-01-01T00:00:00.000Z',
        downloadUrl: `${origin}/object/${world.current.id}`,
      });
    const action = url.pathname.split('/').at(-1);
    if (action === 'search') return json({ items: [], nextCursor: null });
    if (action === 'trace-inbox') return json({ inbox: null });
    if (action === 'get') {
      world.metadataReads++;
      const wanted = url.searchParams.get('versionId');
      const file = wanted ? files.find((f) => f.id === wanted)! : world.current;
      if (world.rotate) world.current = world.random.pick(files);
      return json({
        ...metadata(file),
        downloadUrl: `${origin}/object/${file.id}`,
        ...(url.searchParams.has('range') ? { downloadRange: url.searchParams.get('range') } : {}),
      });
    }
    const body = JSON.parse(String(await bodyOf(request))) as {
      wrappedKey: string;
      ciphertextSize: number;
      intentId: string;
    };
    if (action === 'put') {
      const intentId = `intent-${world.uploads.size}`;
      world.uploads.set(intentId, { wrappedKey: body.wrappedKey });
      return json({
        intentId,
        uploadUrl: `${origin}/upload/${intentId}`,
        ciphertextSize: body.ciphertextSize,
      });
    }
    if (action === 'commit') {
      world.commits.push(body.intentId);
      if (world.putFault === 'commit-500') return json({ error: { code: 'internal_error' } }, 500);
      if (world.putFault === 'commit-drop') return void request.socket.destroy();
      return json({ version: metadata(files[0]!) });
    }
    return json({ error: { code: 'not_found' } }, 404);
  })().catch(() => response.destroy());
});

const client = () => new AgentDriveClient({ apiUrl: origin, apiKey: 'token', driveKey: KEY });
const SIZES = [0, 1, 70_000, MIB - 1, MIB, MIB + 1, 2 * MIB, 2 * MIB + 1, 3 * MIB + 17];

function noise(size: number, seed: number) {
  const bytes = new Uint8Array(size);
  let state = seed | 1;
  for (let index = 0; index < size; index++) {
    state = Math.imul(state, 1_103_515_245) + 12_345;
    bytes[index] = state >>> 16;
  }
  return bytes;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'agent-drive-transfer-fuzz-'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [index, size] of SIZES.entries()) {
    const plain = noise(size, index + 1);
    const { ciphertext, wrappedKey } = await encryptFile(plain, KEY);
    const fileKey = await unwrapFileKey(wrappedKey, KEY);
    files.push({ id: `version-${index}`, plain, ciphertext, wrappedKey, fileKey });
  }
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

const same = (left: Uint8Array, right: Uint8Array) => Buffer.compare(left, right) === 0;

/** Settles to a value, an error, or 'hang'. A stalled transfer is ended by its own signal. */
async function settle<T>(operation: Promise<T>) {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    operation.then(
      (value) => ({ value }),
      (error: unknown) => ({ error: error as Error }),
    ),
    new Promise<'hang'>((resolve) => (timer = setTimeout(() => resolve('hang'), 8000))),
  ]);
  clearTimeout(timer);
  if (result === 'hang') throw new Error('The transfer never settled.');
  return result;
}

async function fuzz(cases: number, base: number, run: (r: Random, seed: number) => Promise<void>) {
  const failures: string[] = [];
  for (let seed = base; seed < base + cases * RUNS; seed++) {
    world.random = random(seed);
    Object.assign(world, {
      current: world.random.pick(files),
      getFaults: [],
      putFault: 'ok',
      rotate: false,
      onUpload: async () => {},
      commits: [],
      metadataReads: 0,
    });
    world.uploads.clear();
    try {
      await run(world.random, seed);
    } catch (error) {
      failures.push(`seed ${seed}: ${(error as Error).message}`);
    }
  }
  expect(failures.slice(0, 20)).toEqual([]);
}

describe('hostile storage', () => {
  it('a download is the exact file or leaves the folder as it was', async () => {
    const seen = new Map<string, number>();
    await fuzz(60, 1000, async (r, seed) => {
      const folder = join(directory, `get-${seed}`);
      await mkdir(folder);
      const output = join(folder, 'out');
      const shared = r.int(3) === 0;
      const existing = r.int(2) === 0;
      if (existing) await writeFile(output, 'old');
      const faults = [r.pick(GET_FAULTS), r.pick(GET_FAULTS)];
      world.getFaults = [...faults];
      world.rotate = !shared && r.int(2) === 0;
      const expected = world.current;
      const controller = new AbortController();
      if (faults.includes('stall')) setTimeout(() => controller.abort(), 60);
      const signal = controller.signal;
      const label = `${shared ? 'share' : 'get'} ${faults.join()} ${expected.plain.byteLength}`;
      const result = await settle<unknown>(
        shared
          ? downloadShareToFile(`${origin}/s/${SHARE}#k=${expected.fileKey}`, output, {
              overwrite: existing,
              apiUrl: origin,
              signal,
              onWarning: () => undefined,
            })
          : getFile(client(), DRIVE, '/file', output, { overwrite: existing, signal }),
      );
      const names = await readdir(folder);
      if ('error' in result) {
        seen.set(
          `${faults[0]} ${result.error.message}`,
          (seen.get(`${faults[0]} ${result.error.message}`) ?? 0) + 1,
        );
        if (faults[0] === 'ok') throw new Error(`${label}: ${result.error.message}`);
        if (names.join() !== (existing ? 'out' : '')) throw new Error(`${label}: left ${names}`);
        if (existing && (await readFile(output, 'utf8')) !== 'old')
          throw new Error(`${label}: changed the old file`);
      } else {
        if (names.join() !== 'out') throw new Error(`${label}: left ${names}`);
        if (!same(await readFile(output), expected.plain)) throw new Error(`${label}: wrong bytes`);
      }
      await rm(folder, { recursive: true });
    });
    if (RUNS > 1) console.log([...seen].map(([k, v]) => `${v} ${k}`).join('\n'));
  }, 1_200_000);

  it('a streamed share writes only a verified prefix', async () => {
    await fuzz(20, 2000, async (r) => {
      const fault = r.pick(GET_FAULTS);
      world.getFaults = [fault];
      const chunks: Buffer[] = [];
      const output = new Writable({
        highWaterMark: r.pick([1, 65_536, 4 * MIB]),
        write(chunk: Buffer, _encoding, done) {
          chunks.push(Buffer.from(chunk));
          setImmediate(done);
        },
      });
      const { fileKey, plain } = world.current;
      const result = await settle(
        downloadShareToStream(`${origin}/s/${SHARE}#k=${fileKey}`, output, {
          apiUrl: origin,
          signal: AbortSignal.timeout(fault === 'stall' ? 60 : 8000),
        }),
      );
      const written = Buffer.concat(chunks);
      if (!same(written, plain.subarray(0, written.byteLength)))
        throw new Error(`${fault}: wrote unverified bytes`);
      if ('error' in result ? fault === 'ok' : written.byteLength !== plain.byteLength)
        throw new Error(`${fault}: ${JSON.stringify(result)}`);
    });
  }, 1_200_000);

  it('an upload is committed only when storage holds the exact file', async () => {
    const seen = new Map<string, number>();
    await fuzz(40, 3000, async (r, seed) => {
      const source = join(directory, `put-${seed}`);
      const plain = r.pick([...files.map((f) => f.plain), noise(9 * MIB + 5, seed)]);
      await writeFile(source, plain);
      const fault = (world.putFault = r.pick(PUT_FAULTS));
      if (fault === 'change-size')
        world.onUpload = () => truncate(source, r.pick([0, plain.byteLength + 1, 5 * MIB]));
      if (fault === 'change-same-size')
        world.onUpload = async () => {
          const handle = await open(source, 'r+');
          if (plain.byteLength)
            await handle.write(new Uint8Array([99]), 0, 1, plain.byteLength - 1);
          await handle.close();
        };
      const controller = new AbortController();
      if (fault === 'stall') setTimeout(() => controller.abort(), 60);
      const result = await settle(
        putFile(client(), DRIVE, source, '/file', { signal: controller.signal }),
      );
      const label = `${fault} ${plain.byteLength}`;
      if ('error' in result) {
        const cause = (result.error.cause as Error | undefined)?.message;
        const text = `${fault}: ${result.error.message} / ${cause}`;
        seen.set(text, (seen.get(text) ?? 0) + 1);
        if (fault === 'ok') throw new Error(`${label}: ${result.error.message}`);
        if (world.commits.length && !fault.startsWith('commit'))
          throw new Error(`${label}: committed a failed upload`);
      } else {
        const upload = world.uploads.get(world.commits[0]!);
        seen.set(`${fault}: ok`, (seen.get(`${fault}: ok`) ?? 0) + 1);
        // Storage that claims success without the bytes is caught by the server's size check.
        if (fault !== 'early-200') {
          const stored = await decryptFile(upload!.bytes!, upload!.wrappedKey, KEY);
          if (!same(stored, plain)) throw new Error(`${label}: stored other bytes`);
        }
      }
      await rm(source);
    });
    if (RUNS > 1) console.log([...seen].map(([k, v]) => `${v} ${k}`).join('\n'));
  }, 1_200_000);

  it('a ranged read is the exact slice or an error, and a fault does not poison the reader', async () => {
    await fuzz(15, 4000, async (r) => {
      const { id, plain } = world.current;
      const reader = await client().openRangeReader(DRIVE, '/file', id);
      for (let round = 0; round < 6; round++) {
        const faulty = r.int(2) === 0;
        world.getFaults = faulty
          ? [r.pick(GET_FAULTS), r.pick(GET_FAULTS)].filter((fault) => fault !== 'stall')
          : [];
        const reads = Array.from({ length: 1 + r.int(4) }, async () => {
          const offset = Math.min(
            plain.byteLength,
            r.pick([0, MIB - 1, MIB, 2 * MIB, plain.byteLength, r.int(plain.byteLength + 1)]),
          );
          const size = r.pick([0, 1, 4096, MIB, MIB + 1, 4 * MIB]);
          const result = await settle(reader.read(offset, size));
          if ('error' in result) return faulty ? '' : `honest read failed: ${result.error.message}`;
          return same(result.value, plain.subarray(offset, offset + size))
            ? ''
            : `wrong bytes at ${offset}+${size}`;
        });
        const problems = (await Promise.all(reads)).filter(Boolean);
        if (problems.length) throw new Error(problems.join('; '));
      }
      await reader.close();
    });
  }, 1_200_000);

  it('reading a stream that was cancelled by its signal reports the cancel', async () => {
    world.current = files[2]!;
    world.getFaults = [];
    world.rotate = false;
    const controller = new AbortController();
    const reason = new Error('cancelled by the user');
    const stream = await client().getStream(DRIVE, '/file', { signal: controller.signal });
    controller.abort(reason);
    await stream.cancel(reason).catch(() => undefined);
    await expect(stream.plaintext[Symbol.asyncIterator]().next()).rejects.toBe(reason);
  });
});
