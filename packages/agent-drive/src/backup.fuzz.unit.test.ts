// Random operation sequences for the code that copies files between a drive and local disk: backup,
// sync, pull, the capture spool and the live-workspace helper. Each is compared with a small model. Every
// random value comes from a seeded generator, so a failure repeats; the seed is in the test name.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backupDirectory } from './backup.js';
import { buildTrace } from './capture.js';
import { Drainer, Spool } from './capture-spool.js';
import { AgentDriveApiError, type AgentDriveClient } from './client.js';
import { pullDirectory } from './cli-workflows.js';
import { LIVE_WORKSPACE_HELPER_SOURCE } from './live-workspace.js';
import { syncDirectory } from './sync.js';
import { tracePath } from './trace-path.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function tempDir() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-drive-backup-fuzz-')));
  dirs.push(dir);
  return dir;
}

/** mulberry32 */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (max: number) => Math.floor(next() * max);
  return {
    int,
    chance: (probability: number) => next() < probability,
    pick: <T>(items: ArrayLike<T>): T => items[int(items.length)]!,
  };
}
const seeds = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

async function bytesOf(source: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Every regular file below `root`, by relative path. */
function filesBelow(root: string, below = ''): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of readdirSync(join(root, below), { withFileTypes: true })) {
    const path = below ? `${below}/${entry.name}` : entry.name;
    if (entry.isDirectory()) for (const [k, v] of filesBelow(root, path)) found.set(k, v);
    else if (entry.isFile()) found.set(path, readFileSync(join(root, path), 'latin1'));
  }
  return found;
}

describe('backup: a clean run means the drive holds every local file', () => {
  const allNames = ['a', 'b', 'd', '__proto__', 'constructor', 'é', 'e\u0301', ' x', '-rf', 'a\nb'];
  it.each(seeds(1, 40))('seed %i', async (seed) => {
    const r = random(seed);
    // A few names per run, so that files often change and change back.
    const names = [r.pick(allNames), r.pick(allNames)];
    const dir = await tempDir();
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'cfg', 'config.json'));
    const state = join(dir, 'cfg', 'config.json.state');
    const root = join(dir, 'src');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'a'), 'SECRET');
    const remote = new Map<string, string>();
    let hostile = true;

    const mutate = () => {
      const path = join(root, ...(r.chance(0.2) ? [r.pick(names)] : []), r.pick(names));
      try {
        // Never reach through a planted link: that would move the outside file in for real.
        if (lstatSync(dirname(path)).isSymbolicLink()) return;
        const kind = r.int(9);
        if (kind === 0) rmSync(path, { recursive: true, force: true });
        else if (kind === 1) {
          rmSync(path, { recursive: true, force: true });
          mkdirSync(path);
        } else if (kind === 2) {
          rmSync(path, { recursive: true, force: true });
          symlinkSync(r.chance(0.5) ? outside : join(outside, 'a'), path);
        } else if (kind === 3) renameSync(path, join(root, r.pick(names)));
        // Few distinct contents of one length, so files often return to an earlier version.
        else if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
          writeSafely(path, r.pick(['one', 'two', '', 'six']));
      } catch {
        // The operation does not apply to what is there now.
      }
    };
    const writeSafely = (path: string, data: string) => {
      rmSync(path, { force: true });
      writeFileSync(path, data);
    };

    let crashState: string | undefined;
    let snapshots = 0;
    const client = {
      apiOrigin: 'https://x.test',
      putStream: async (_d: string, path: string, source: AsyncIterable<Uint8Array>) => {
        if (hostile && r.chance(0.15)) throw new Error('refused');
        if (hostile && r.chance(0.15)) mutate();
        const bytes = await bytesOf(source);
        remote.set(path, bytes.toString('latin1'));
        if (hostile && r.chance(0.2)) {
          const copy = join(dir, `crash-${snapshots++}`);
          await cp(state, copy, {
            recursive: true,
            // The lock of a dead process is stale; here the pid is this live process.
            filter: (path) => !/\.(lock|tmp)$/u.test(path),
          });
          crashState = copy;
        }
        if (hostile && r.chance(0.2)) throw new Error('response lost');
        return { id: 'v' };
      },
    } as unknown as AgentDriveClient;

    for (let round = 0; round < 8; round++) {
      for (let i = r.int(5); i >= 0; i--) mutate();
      crashState = undefined;
      hostile = true;
      await backupDirectory(client, 'd', root, '/p');
      if (crashState && r.chance(0.5)) {
        // The process died right after that upload: the next run finds this state on disk.
        await rm(state, { recursive: true });
        await cp(crashState, state, { recursive: true });
      }
      if (r.chance(0.5)) mutate();
      if (r.chance(0.6)) continue;
      hostile = false;
      const result = await backupDirectory(client, 'd', root, '/p');
      const local = filesBelow(root);
      expect(result.failed).toBe(0);
      expect(result.uploaded + result.unchanged).toBe(local.size);
      for (const [path, content] of local)
        expect([path, remote.get(`/p/${path}`)]).toEqual([path, content]);
      expect([...remote.values()]).not.toContain('SECRET');
    }
  });
});

describe('pull: hostile remote names stay inside the destination', () => {
  const parts = [
    'a',
    'b',
    'A',
    '..',
    '.',
    '',
    '...',
    '\u0000',
    'c\\d',
    '..\\x',
    'é',
    'e\u0301',
    'n'.repeat(256),
    '~',
    '%2e%2e',
    '-',
    '\u202e',
    ' ',
    'link',
  ];
  it.each(seeds(100, 60))('seed %i', async (seed) => {
    const r = random(seed);
    const dir = await tempDir();
    const target = join(dir, 'target');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'keep');
    if (r.chance(0.7)) {
      mkdirSync(target);
      if (r.chance(0.5)) symlinkSync(outside, join(target, 'link'));
      if (r.chance(0.3)) symlinkSync(join(outside, 'keep'), join(target, 'a'));
      if (r.chance(0.3)) mkdirSync(join(target, 'b'));
    }
    const remote = new Map<string, string>();
    for (let i = 1 + r.int(8); i > 0; i--) {
      const path =
        '/' +
        Array.from({ length: 1 + r.int(3) }, () =>
          r.pick(r.chance(0.93) ? ['a', 'b', 'A', 'é', 'link', 'n'.repeat(256)] : parts),
        ).join('/');
      remote.set(path, `content of ${path}`);
    }
    const swap = r.chance(0.3);
    const client = {
      list: async () => ({ items: [...remote.keys()].map((path) => ({ path })), nextCursor: null }),
      getStream: async (_d: string, path: string) => {
        if (swap && r.chance(0.3)) {
          const victim = join(target, r.pick(['a', 'b', 'A']));
          rmSync(victim, { recursive: true, force: true });
          symlinkSync(outside, victim);
        }
        const bytes = Buffer.from(remote.get(path)!);
        return {
          version: { id: 'v', path },
          plaintextBytes: bytes.length,
          plaintext: (async function* () {
            yield bytes;
          })(),
          cancel: async () => undefined,
        };
      },
    } as unknown as AgentDriveClient;
    const overwrite = r.chance(0.5);
    const result = await pullDirectory(client, 'd', '/', target, { overwrite }).catch(
      (e: Error) => e,
    );
    expect([...filesBelow(outside)]).toEqual([['keep', 'keep']]);
    expect((await readdir(dir)).sort()).toEqual(
      (await lstat(target).catch(() => undefined)) ? ['outside', 'target'] : ['outside'],
    );
    if (result instanceof Error) {
      expect(result.message).toMatch(/Refusing|replaced|changed/u);
      return;
    }
    if (!('downloaded' in result)) throw new Error('unexpected dry run');
    expect(result.downloaded! + result.skipped! + result.failed!).toBe(remote.size);
    const local = filesBelow(target);
    // No partial or temporary file is left, and what is there is the right content.
    for (const [path, content] of local)
      expect(content).toBe(Buffer.from(remote.get(`/${path}`) ?? '?').toString('latin1'));
    if (!swap) expect(local.size).toBe(result.downloaded);
  });
});

describe('capture spool: a saved trace is uploaded intact, set aside, or still queued', () => {
  const bodyOf = (id: string) => Buffer.from(`trace ${id}`.padEnd(40, '.'));
  it.each(seeds(200, 40))('seed %i', async (seed) => {
    const r = random(seed);
    const dir = await tempDir();
    const uploaded = new Map<string, string>();
    const rejected = new Set<string>();
    const saved: string[] = [];
    let calm = false;
    const put = async (_d: string, path: string, bytes: Uint8Array) => {
      await new Promise((resolve) => setImmediate(resolve));
      const roll = calm ? 1 : r.int(100) / 100;
      if (roll < 0.15) throw new Error('network');
      if (roll < 0.2) throw new AgentDriveApiError('unavailable', 503, 'x');
      if (roll < 0.25) throw new AgentDriveApiError('quota', 402, 'x');
      if (roll < 0.3) {
        rejected.add(path);
        throw new AgentDriveApiError('validation_error', 400, 'x');
      }
      if (uploaded.has(path)) throw new AgentDriveApiError('exists', 409, 'x');
      uploaded.set(path, Buffer.from(bytes).toString());
      if (roll < 0.4) throw new Error('response lost');
    };
    const newDrainer = async (crash = false) => {
      const spool = await Spool.open(dir, {
        beforePublish: () => {
          if (crash) throw new Error('crash');
        },
      });
      return new Drainer(spool, { putEncrypted: put as never }, 'd', {
        log: () => undefined,
        minBackoffMs: 1,
        maxBackoffMs: 2,
      });
    };
    let id = 0;
    for (let round = 0; round < 6; round++) {
      const drainers = [await newDrainer(), await newDrainer()];
      for (let i = r.int(6); i > 0; i--) {
        const drainer = r.pick(drainers);
        const name = String(id++).padStart(6, '0');
        const bytes = new Uint8Array(bodyOf(name));
        const meta = { path: `/${name}`, wrappedKey: 'w', ciphertextSize: bytes.length, tags: [] };
        if (r.chance(0.2))
          await expect((await newDrainer(true)).spool.add(name, bytes, meta)).rejects.toThrow();
        else {
          await drainer.spool.add(name, bytes, meta);
          saved.push(name);
        }
        drainer.kick();
      }
      const deadline = Date.now() + r.pick([0, 5, 40]);
      await Promise.all(drainers.map((d) => d.finish(deadline)));
      if (r.chance(0.2)) {
        // A killed process leaves its lock behind.
        const lock = join(dir, 'crashed');
        mkdirSync(lock);
        writeFileSync(
          join(lock, 'owner'),
          JSON.stringify({ pid: 2 ** 30, startedAt: Date.now(), token: 't' }),
        );
        try {
          renameSync(lock, join(dir, 'drain.lock'));
        } catch {
          rmSync(lock, { recursive: true }); // a live drainer took the lock first
        }
      }
    }
    calm = true;
    // A drainer whose deadline passed can hold the lock a moment longer; a later run drains.
    for (let i = 0; i < 50; i++) {
      const last = await newDrainer();
      await last.finish(Date.now() + 1000);
      if ((await last.spool.queued()).count === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const setAside = new Set(
      (await readdir(join(dir, 'invalid'))).map((n) => `/${n.replace(/\.(json|adrv)$/u, '')}`),
    );
    for (const path of setAside) expect(rejected).toContain(path);
    for (const name of saved) {
      if (setAside.has(`/${name}`)) continue;
      expect([name, uploaded.get(`/${name}`)]).toEqual([name, bodyOf(name).toString()]);
    }
    // A deadline can fall between removing a sidecar and its ciphertext; the next start more than
    // an hour later sweeps the ciphertext. Nothing else may stay behind.
    const left = (await readdir(dir)).filter((n) => /\.(json|adrv)$/u.test(n));
    for (const name of left)
      expect([...uploaded.keys()]).toContain(`/${name.replace(/\.adrv$/u, '')}`);
  });
});

describe('live workspace helper: random requests match a model of the folder', () => {
  type Reply = {
    id: unknown;
    ok: boolean;
    errno?: string;
    data: string;
    handleId: string;
    version?: unknown;
    entry?: { kind: string; versionId?: string };
    entries: { name: string; kind: string }[];
  };
  it.each(seeds(300, 12))('seed %i', async (seed) => {
    const r = random(seed);
    const dir = await tempDir();
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    await mkdir(root);
    await mkdir(outside);
    writeFileSync(join(outside, 'keep'), 'keep');
    symlinkSync(outside, join(root, 'link'));
    const child = spawn('python3', ['-u', '-c', LIVE_WORKSPACE_HELPER_SOURCE], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let requests = 0;
    const send = async (op: string, fields: Record<string, unknown> = {}) => {
      const id = ++requests;
      child.stdin.write(`${JSON.stringify({ id, op, ...fields })}\n`);
      const line = await lines.next();
      if (line.done) throw new Error(`the helper died on ${op} ${JSON.stringify(fields)}`);
      const reply = JSON.parse(line.value) as Reply;
      expect(reply.id).toBe(id);
      return reply;
    };
    expect((await send('init', { root })).ok).toBe(true);
    const names = ['a', 'b', 'é', 'e\u0301', 'd'];
    const hostile = [
      '/..',
      '/../outside/keep',
      '/link/keep',
      '/a/../b',
      '//a',
      'a',
      '',
      '/a\\b',
      '/\u0000',
      '/\ud800',
      `/${'n'.repeat(300)}`,
      '/link',
      7,
      null,
      [],
      '/d/../../outside/keep',
    ];
    type Open = { path: string; data: Buffer; handleId: string; step: number };
    const open: Open[] = [];
    const committed = new Map<string, string>();
    const edits = new Map<string, number>();
    for (let step = 0; step < 120; step++) {
      const path = r.chance(0.2) ? `/d/${r.pick(names)}` : `/${r.pick(names)}`;
      const kind = r.int(12);
      if (kind === 0) {
        const op = r.pick(['stat', 'list', 'read', 'openWrite', 'mkdir']);
        const reply = await send(op, {
          path: r.pick(hostile),
          offset: 0,
          size: 9,
          versionId: 'x',
          baseVersionId: null,
        });
        if (op !== 'stat' || reply.ok) expect(reply.ok).toBe(false);
      } else if (kind === 1 && r.chance(0.5)) await send('mkdir', { path: '/d' });
      else if (kind === 1) {
        // Someone in the sandbox replaces the file; a staged write must not undo that.
        if (!committed.has(path)) continue;
        const content = 'external'.repeat(2 + r.int(9));
        writeFileSync(join(root, path), content);
        committed.set(path, content);
        edits.set(path, step);
      } else if (kind === 2) {
        const list = await send('list', { path: '/' });
        expect(list.ok).toBe(true);
        const listed = list.entries.filter((e) => e.kind === 'file');
        expect(listed.map((e) => e.name).sort()).toEqual(
          [...committed.keys()]
            .filter((p) => p.lastIndexOf('/') === 0)
            .map((p) => p.slice(1))
            .sort(),
        );
      } else if (kind === 3) {
        const stat = await send('stat', { path });
        const entry = stat.entry;
        if (entry?.kind !== 'file') {
          expect(committed.has(path)).toBe(false);
          continue;
        }
        const read = await send('read', {
          path,
          versionId: entry.versionId,
          offset: 0,
          size: 4096,
        });
        expect(Buffer.from(read.data, 'base64').toString('latin1')).toBe(committed.get(path));
      } else if (kind <= 5) {
        const entry = (await send('stat', { path })).entry;
        const base = entry?.versionId ?? null;
        const reply = await send('openWrite', { path, baseVersionId: base });
        if (reply.ok)
          open.push({
            path,
            step,
            handleId: reply.handleId,
            data: Buffer.from(base ? committed.get(path)! : '', 'latin1'),
          });
      } else if (open.length) {
        const file = r.pick(open);
        const { handleId } = file;
        if (kind <= 7) {
          const data = Buffer.from(r.pick(['x', 'hello', '\u00ff\u0000', '']), 'latin1');
          const offset = r.int(12);
          expect(
            (await send('write', { handleId, offset, data: data.toString('base64') })).ok,
          ).toBe(true);
          if (data.length) {
            const grown = Buffer.alloc(Math.max(file.data.length, offset + data.length));
            file.data.copy(grown);
            data.copy(grown, offset);
            file.data = grown;
          }
        } else if (kind === 8) {
          const size = r.int(10);
          expect((await send('truncate', { handleId, size })).ok).toBe(true);
          const next = Buffer.alloc(size);
          file.data.copy(next);
          file.data = next;
        } else if (kind === 9) {
          const reply = await send('readStaged', { handleId, offset: 0, size: 4096 });
          expect(Buffer.from(reply.data, 'base64').equals(file.data)).toBe(true);
        } else {
          open.splice(open.indexOf(file), 1);
          const reply = await send('finalizeWrite', { handleId, operationId: `op-${step}` });
          if (reply.ok) {
            // Another writer may have replaced the file since this one opened it: then it must fail.
            expect(edits.get(file.path) ?? -1).toBeLessThan(file.step);
            edits.set(file.path, step);
            committed.set(file.path, file.data.toString('latin1'));
            const again = await send('finalizeWrite', { handleId, operationId: `op-${step}` });
            expect(again.version).toEqual(reply.version);
            // EINVAL: a directory took the name.
          } else expect(['ESTALE', 'EINVAL']).toContain(reply.errno);
        }
      }
    }
    child.stdin.end();
    await once(child, 'exit');
    // Conflicting commits keep their bytes for recovery; nothing else may differ from the model.
    const onDisk = [...filesBelow(root)].filter(
      ([p]) => !p.includes('.agent-drive-live-staging-v1-'),
    );
    expect(new Map(onDisk.map(([p, c]) => [`/${p}`, c]))).toEqual(committed);
    expect([...filesBelow(outside)]).toEqual([['keep', 'keep']]);
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('keep');
  });
});

describe('sync: links and swaps never leak outside files, and success means complete', () => {
  it.each(seeds(400, 25))('seed %i', async (seed) => {
    const r = random(seed);
    const names = ['a', 'A', '\u00e9', 'e\u0301', 'd'];
    const dir = await tempDir();
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'cfg', 'config.json'));
    const root = join(dir, 'src');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'a'), 'SECRET');
    const remote = new Map<string, { versionId: string; content: string }>();
    const mutate = () => {
      const path = join(root, ...(r.chance(0.3) ? [r.pick(names)] : []), r.pick(names));
      try {
        if (lstatSync(dirname(path)).isSymbolicLink()) return;
        const kind = r.int(6);
        if (kind === 5 && r.chance(0.7)) return;
        rmSync(path, { recursive: true, force: true });
        if (kind === 0) symlinkSync(outside, path);
        else if (kind === 1) symlinkSync(join(outside, 'a'), path);
        else if (kind === 2) mkdirSync(path);
        else if (kind < 5) writeFileSync(path, r.pick(['one', 'two', '']));
      } catch {
        // The parent folder does not exist now.
      }
    };
    let hostile = true;
    let versions = 0;
    const client = {
      apiOrigin: 'https://x.test',
      whoami: async () => ({ accountId: 'acct' }),
      list: async () => {
        const items = [...remote].map(([path, { versionId }]) => ({ path, versionId }));
        if (hostile && r.chance(0.3)) mutate();
        return { items, nextCursor: null };
      },
      putStream: async (_d: string, path: string, source: AsyncIterable<Uint8Array>) => {
        if (hostile && r.chance(0.3)) mutate();
        const content = (await bytesOf(source)).toString();
        const versionId = `00000000-0000-4000-8000-${String(++versions).padStart(12, '0')}`;
        remote.set(path, { versionId, content });
        return { id: versionId };
      },
    } as unknown as AgentDriveClient;
    for (let round = 0; round < 6; round++) {
      for (let i = r.int(5); i >= 0; i--) mutate();
      hostile = true;
      await syncDirectory(client, 'd', root, '/p').catch(() => undefined);
      hostile = false;
      await syncDirectory(client, 'd', root, '/p');
      for (const [path, content] of filesBelow(root))
        expect([path, remote.get(`/p/${path}`)?.content]).toEqual([path, content]);
      expect([...remote.values()].map((v) => v.content)).not.toContain('SECRET');
    }
  });
});

describe('buildTrace: any model traffic becomes one bounded JSON trace', () => {
  it.each(seeds(500, 40))('seed %i', (seed) => {
    const r = random(seed);
    const body = () => {
      const kind = r.int(5);
      const text = r.pick([
        '{"model":"../../x"}',
        'null',
        '"\\ud800"',
        '{"__proto__":1,"model":[]}',
        'data: {\n\nevent:x\ndata:1\n\n',
        '\ufeff{}',
        '',
      ]);
      const noise = Buffer.from(Array.from({ length: r.int(300) }, () => r.int(256)));
      if (kind === 0) return noise;
      if (kind === 1) return gzipSync(text);
      if (kind === 2) return gzipSync(text).subarray(0, r.int(30));
      if (kind === 3) return deflateRawSync(Buffer.alloc(5 * 1024 * 1024));
      return Buffer.from(text);
    };
    const encodings = [
      'gzip',
      'gzip, br',
      'deflate',
      'identity',
      'zstd,,',
      'GZIP ',
      '\u0000',
      'br',
    ];
    const headers = () => ({
      ...(r.chance(0.6) ? { 'content-encoding': r.pick(encodings) } : {}),
      'content-type': r.pick(['text/event-stream', 'application/json', '']),
      authorization: 'Bearer SECRET',
    });
    const side = () => {
      const bytes = body();
      return { chunks: [bytes], size: bytes.length, truncated: r.chance(0.2), bytes };
    };
    const { json, model } = buildTrace('a', {
      provider: 'openai',
      method: 'POST',
      path: `/v1?${r.pick(['api_key', '%6Bey', '%', 'x'])}=SECRET2&=&b`
        .replace('x=SECRET2', 'x=1')
        .replace('%=SECRET2', '%=1'),
      startedAt: 0,
      endedAt: 1,
      status: 200,
      requestHeaders: headers(),
      responseHeaders: headers(),
      request: side(),
      response: side(),
    } as unknown as Parameters<typeof buildTrace>[1]);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(9 * 1024 * 1024);
    expect(JSON.parse(json)).toMatchObject({ v: 1, agent: 'a', response: { status: 200 } });
    expect(json).not.toContain('SECRET');
    expect(tracePath({ agent: 'a', model, at: new Date(0), suffix: 'abcdef' })).toMatch(
      /^\/traces\/a\/1970-01-01\/[\w.-]+\.json$/u,
    );
  });
});
