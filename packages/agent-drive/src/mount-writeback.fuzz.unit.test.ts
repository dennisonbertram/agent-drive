// Adversarial tests for the mount write-back journal: real process kills at every file-system or
// server step, damaged journals, and overlapping requests. Every choice comes from a seeded
// generator, so a failure repeats; the message names the seed (and the step the process died at).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentDriveClient, PutStreamOptions } from './client.js';
import { createMountWriteback, MountWritebackError } from './mount-writeback.js';

/** Raise these for a long run; the defaults keep the suite short. */
const scale = Number(process.env.WRITEBACK_FUZZ_SCALE ?? 1);
const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-writeback-fuzz-'));
  roots.push(root);
  return root;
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
  return { next, int, pick: <T>(items: readonly T[]): T => items[int(items.length)]! };
}

// Runs in a child process. The server lives in a JSON file, so it survives the kill. `tick` counts
// every file-system call of the write-back and every server step; the process kills itself at step
// KILL_AT, halfway through the bytes when that step is a write. Step FAIL_AT fails the same way, but
// the process carries on.
const CHILD = String.raw`
import { registerHooks } from 'node:module';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
const { MODULE, ROOT, MODE, SEED, KILL_AT, FAIL_AT, ACK } = process.env;
let step = 0;
globalThis.__tick = async (torn) => {
  if (++step === Number(FAIL_AT)) {
    if (torn) await torn();
    throw Object.assign(new Error('injected failure'), { code: 'ENOSPC' });
  }
  if (step !== Number(KILL_AT)) return;
  if (torn) await torn();
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
};
const SHIM = [
  "import * as real from 'node:fs/promises';",
  "const tick = globalThis.__tick;",
  "const plain = (name) => async (...a) => { await tick(); return await real[name](...a); };",
  "const handle = (file) => new Proxy(file, { get(o, p) { const v = Reflect.get(o, p);",
  "  if (typeof v !== 'function') return v;",
  "  return async (...a) => {",
  "    await tick(p === 'write' ? () => o.write(a[0], a[1], a[2] >> 1, a[3])",
  "      : p === 'writeFile' ? () => o.writeFile(a[0].slice(0, a[0].length >> 1), a[1]) : undefined);",
  "    return await v.apply(o, a); }; } });",
  "export const open = async (...a) => { await tick(); return handle(await real.open(...a)); };",
  // Names sort the same way in every run, so a step number always means the same step.
  "export const readdir = async (...a) => { await tick();",
  "  return (await real.readdir(...a)).sort((x, y) => (x.name < y.name ? -1 : 1)); };",
  ...['lstat', 'mkdir', 'realpath', 'rename', 'unlink', 'chmod'].map(
    (name) => 'export const ' + name + " = plain('" + name + "');"),
].join('\n');
let ids = 0;
globalThis.__uuid = () =>
  (MODE === 'run' ? '0' : '1') + String(++ids).padStart(7, '0') + '-0000-4000-8000-000000000000';
const CRYPTO = "export { createHash } from 'node:crypto'; export const randomUUID = globalThis.__uuid;";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:crypto' && context.parentURL?.endsWith('/mount-writeback.ts'))
      return { url: 'shim:crypto', shortCircuit: true };
    if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/mount-writeback.ts'))
      return { url: 'shim:fs', shortCircuit: true };
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts'))
      return next(specifier.slice(0, -3) + '.ts', context);
    return next(specifier, context);
  },
  load: (url, context, next) =>
    url.startsWith('shim:')
      ? { format: 'module', shortCircuit: true, source: url === 'shim:fs' ? SHIM : CRYPTO }
      : next(url, context),
});
const { createMountWriteback } = await import(MODULE);

let state = Number(SEED);
const next = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const int = (max) => Math.floor(next() * max);
const load = () => JSON.parse(readFileSync(ROOT + '/server.json', 'utf8'));
const save = (server) => {
  writeFileSync(ROOT + '/server.tmp', JSON.stringify(server));
  renameSync(ROOT + '/server.tmp', ROOT + '/server.json');
};
const fail = (status, code, extra = {}) =>
  Object.assign(new Error('synthetic ' + status), { status, code, ...extra });
const running = MODE === 'run';
const versionOf = (id, path) => ({ id, path, tags: [], description: null });
const client = {
  writebackScopeId: () => 'a'.repeat(64),
  async getVersionMetadata(_drive, path, { versionId }) {
    await __tick();
    return versionOf(versionId, path);
  },
  async getStream(_drive, path, { versionId }) {
    await __tick();
    const bytes = Buffer.from(load().history.find((v) => v.id === versionId).bytes, 'base64');
    return {
      plaintextBytes: bytes.length,
      plaintext: (async function* () { if (bytes.length) yield bytes; })(),
      version: versionOf(versionId, path),
    };
  },
  async putStream(drive, path, plaintext, size, options) {
    const chunks = [];
    for await (const chunk of plaintext) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== size) throw new Error('size mismatch');
    if (running && next() < 0.08) throw fail(503, 'unavailable');
    let server = load();
    const id = 'intent-' + ++server.count;
    server.intents[id] = { path, base: options.ifVersionId ?? null,
      trashed: options.allowTrashedCreate === true, bytes: bytes.toString('base64') };
    save(server);
    await __tick();
    await options.onIntent(id);
    if (running && next() < 0.08) throw fail(503, 'unavailable');
    server = load();
    server.intents[id].uploaded = true;
    save(server);
    await __tick();
    await options.onUploadComplete(id);
    return await client.replayCommit(drive, id);
  },
  async replayCommit(_drive, id) {
    await __tick();
    if (running && next() < 0.08) throw fail(503, 'unavailable');
    const server = load();
    const intent = server.intents[id];
    if (!intent?.uploaded) throw fail(409, 'conflict');
    if (!intent.version) {
      const current = server.files[intent.path];
      if ((current?.id ?? null) !== intent.base || (!current && server.trash[intent.path] && !intent.trashed))
        throw fail(409, 'conflict', { state: current ? 'changed' : 'missing',
          ...(current ? { currentVersionId: current.id } : {}) });
      intent.version = 'version-' + ++server.count;
      server.files[intent.path] = { id: intent.version, bytes: intent.bytes };
      delete server.trash[intent.path];
      server.history.push({ id: intent.version, path: intent.path, bytes: intent.bytes });
      save(server);
      await __tick();
    }
    if (running && next() < 0.12) throw fail(502, 'lost_reply');
    return versionOf(intent.version, intent.path);
  },
};
const journal = await createMountWriteback({
  client, driveId: 'drive', journalRoot: ROOT + '/journal', writeAcknowledgement: ACK === '1' });
if (MODE === 'recover') {
  const results = await journal.recover();
  await journal.close();
  process.stdout.write(JSON.stringify(results));
} else {
  const log = (entry) => appendFileSync(ROOT + '/log', JSON.stringify(entry) + '\n');
  const PATHS = ['/a', '/b', '/c'];
  const open = new Map();
  let count = 0;
  const attempt = async (entry, work) => {
    log({ ...entry, at: 'start' });
    try {
      const value = await work();
      log({ ...entry, at: 'ok', ...(value?.recoveryPath ? { kept: true } : {}) });
      return { value };
    } catch (error) {
      log({ ...entry, at: 'error', code: error.code, message: error.message });
      return { error };
    }
  };
  for (let i = 0; i < 45; i++) {
    const roll = next();
    const handles = [...open.keys()];
    if (!handles.length || roll < 0.12) {
      const path = PATHS[int(3)];
      const current = load().files[path];
      const truncate = current !== undefined && next() < 0.3;
      const incomplete = next() < 0.1;
      const h = ++count;
      const content = current && !truncate ? Buffer.from(current.bytes, 'base64') : Buffer.alloc(0);
      const base = { op: 'open', h, path, incomplete, bytes: content.toString('base64') };
      const { value } = await attempt(base, () =>
        journal.openWrite(path, current?.id ?? null, undefined, truncate, !current, incomplete));
      if (value) {
        open.set(h, { path, id: value.handleId, content, incomplete });
        if (ACK === '1') await attempt({ op: 'ack', h, path }, () => journal.ackWrite(value.handleId));
      }
      continue;
    }
    const h = handles[int(handles.length)];
    const file = open.get(h);
    if (roll < 0.6) {
      let content;
      let work;
      if (next() < 0.75) {
        // Each path has its own byte range, so bytes under the wrong name are recognizable.
        const data = Buffer.from(Array.from({ length: 1 + int(40) }, () =>
          16 + PATHS.indexOf(file.path) * 64 + int(64)));
        const offset = int(file.content.length + 8);
        content = Buffer.alloc(Math.max(file.content.length, offset + data.length));
        file.content.copy(content);
        data.copy(content, offset);
        work = () => journal.write(file.id, offset, data);
      } else {
        const size = int(file.content.length + 8);
        content = Buffer.alloc(size);
        file.content.copy(content, 0, 0, size);
        work = () => journal.truncate(file.id, size);
      }
      const { error } = await attempt({ op: 'write', h, path: file.path, bytes: content.toString('base64') }, work);
      if (!error) {
        file.content = content;
        if (ACK === '1' && next() < 0.9)
          await attempt({ op: 'ack', h, path: file.path }, () => journal.ackWrite(file.id));
      }
    } else if (roll < 0.72) {
      if (file.incomplete && next() < 0.5) {
        await attempt({ op: 'complete', h, path: file.path }, () => journal.completeWrite(file.id));
        file.incomplete = false;
      }
      await attempt({ op: 'flush', h, path: file.path }, () => journal.flush(file.id));
    } else if (roll < 0.8 && !file.detached) {
      // The bridge's order: commit, durable intent, delete on the server, detach.
      const flushed = await attempt({ op: 'flush', h, path: file.path }, () => journal.resolveUnlinkVersion(file.id));
      if (flushed.error) continue;
      if ((await attempt({ op: 'intent' }, () => journal.detachIntent(file.id))).error) continue;
      const mode = next();
      await __tick().catch(() => undefined);
      if (mode > 0.2) {
        const server = load();
        server.trash[file.path] = server.files[file.path];
        delete server.files[file.path];
        save(server);
        log({ op: 'deleted', h, path: file.path });
        await __tick().catch(() => undefined);
        await journal.detach(file.id).catch(() => undefined);
        file.detached = true;
      } else await journal.cancelDetachIntent(file.id).catch(() => undefined);
    } else if (roll < 0.86) {
      const source = PATHS[int(3)];
      const target = PATHS[int(3)];
      const busy = [...open.values()].some((f) => !f.detached && (f.path === source || f.path === target));
      const listed = await attempt({ op: 'list' }, () => journal.listStaged('/'));
      const server = load();
      if (source === target || busy || listed.error || !server.files[source]) continue;
      const pending = (path) => listed.value.some((f) => f.path === path);
      if (pending(source) || (server.files[target] && pending(target))) continue;
      server.files[target] = server.files[source];
      server.history.push({ ...server.files[source], path: target });
      delete server.files[source];
      server.trash[source] = server.files[target];
      save(server);
      log({ op: 'deleted', path: source });
      log({ op: 'renamed', path: target });
      await __tick().catch(() => undefined);
    } else if (roll < 0.9) {
      await attempt({ op: 'recover' }, () => journal.recover({ closedOnly: true }));
    } else {
      open.delete(h);
      const kind = file.detached ? 'detached' : ['release', 'manual', 'automatic', 'finalize'][int(4)];
      await attempt({ op: 'close', h, path: file.path, kind }, () =>
        kind === 'release' ? journal.release(file.id)
          : kind === 'finalize' ? journal.finalize(file.id)
            : journal.closeWithoutFlush(file.id, kind));
    }
  }
  if (next() < 0.5) await attempt({ op: 'teardown' }, () => journal.close());
  log({ op: 'end', step });
}
`;

type LogEntry = {
  op: string;
  at?: 'start' | 'ok' | 'error';
  h?: number;
  path?: string;
  bytes?: string;
  kind?: string;
  code?: string;
  message?: string;
  step?: number;
};
type Server = {
  count: number;
  files: Record<string, { id: string; bytes: string } | undefined>;
  trash: Record<string, { id: string; bytes: string } | undefined>;
  intents: Record<string, unknown>;
  history: { id: string; path: string; bytes: string }[];
};

function child(root: string, env: Record<string, string>) {
  return new Promise<{ signal: string | null; stdout: string }>((resolve, reject) => {
    execFile(
      process.execPath,
      ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', CHILD],
      {
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH ?? '',
          HOME: root,
          MODULE: new URL('./mount-writeback.ts', import.meta.url).href,
          ROOT: root,
          ...env,
        },
        timeout: 60_000,
      },
      (error, stdout, stderr) => {
        const signal = (error?.signal as string | undefined) ?? null;
        if (error && signal !== 'SIGKILL') reject(new Error(`${error.message}\n${stderr}`));
        else resolve({ signal, stdout });
      },
    );
  });
}

function stages(root: string) {
  const scope = join(root, 'journal', 'a'.repeat(64));
  if (!existsSync(scope)) return [];
  return readdirSync(scope)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const record = JSON.parse(readFileSync(join(scope, name), 'utf8')) as {
        path: string;
        size: number;
        pendingMutation?: { kind: string; offset?: number; data?: string; size?: number };
      };
      const dataPath = join(scope, name.replace(/json$/u, 'data'));
      const data = existsSync(dataPath) ? readFileSync(dataPath) : undefined;
      let replayed = data;
      if (data && record.pendingMutation?.kind === 'write') {
        const patch = Buffer.from(record.pendingMutation.data!, 'base64');
        const offset = record.pendingMutation.offset!;
        replayed = Buffer.alloc(Math.max(record.size, data.length, offset + patch.length));
        data.copy(replayed);
        patch.copy(replayed, offset);
      } else if (data && record.pendingMutation) {
        replayed = Buffer.alloc(record.pendingMutation.size!);
        data.copy(replayed);
      }
      return { name, path: record.path, data, bytes: replayed?.toString('base64') };
    });
}

/** Runs one seed until `killAt` (0: to the end), recovers in a new process and checks the result. */
async function crash(seed: number, killAt: number, failAt = 0) {
  const root = await temporaryRoot();
  const rng = random(seed * 7919 + killAt + failAt);
  const initial = Buffer.alloc(30, 20).toString('base64');
  writeFileSync(
    join(root, 'server.json'),
    JSON.stringify({
      count: 0,
      files: { '/a': { id: 'base', bytes: initial } },
      trash: {},
      intents: {},
      history: [{ id: 'base', path: '/a', bytes: initial }],
    } satisfies Server),
  );
  const ack = seed % 2 === 1;
  const env = { SEED: String(seed), ACK: ack ? '1' : '0' };
  await child(root, { ...env, MODE: 'run', KILL_AT: String(killAt), FAIL_AT: String(failAt) });
  const log = existsSync(join(root, 'log'))
    ? readFileSync(join(root, 'log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as LogEntry)
    : [];
  const label = `seed ${seed}, killed at ${killAt}, failed at ${failAt}`;
  const problems: string[] = [];

  type Handle = {
    path: string;
    opened: number;
    confirmed?: string;
    inFlight?: string;
    /**
     * The result of a write that failed. It may be kept locally, but published only without
     * acknowledgements, where the journal cannot tell whether the caller saw the failure.
     */
    failed?: string;
    /** What recovery may publish: contents whose reply was delivered. */
    delivered: Set<string>;
    discarded?: boolean;
  };
  const handles = new Map<number, Handle>();
  const deletedAt = new Map<string, number>();
  let refused = 0;
  log.forEach((entry, index) => {
    if (entry.op === 'deleted') deletedAt.set(entry.path!, index);
    if (entry.op === 'renamed') deletedAt.delete(entry.path!);
    if (entry.h === undefined || entry.op === 'deleted') return;
    if (entry.op === 'open' && entry.at === 'start')
      handles.set(entry.h, { path: entry.path!, opened: index, delivered: new Set() });
    const handle = handles.get(entry.h)!;
    if (entry.bytes !== undefined) {
      if (entry.at === 'start') handle.inFlight = entry.bytes;
      else {
        delete handle.inFlight;
        if (entry.at === 'error') handle.failed ??= entry.bytes;
        if (entry.at === 'ok') {
          handle.confirmed = entry.bytes;
          if (!ack) handle.delivered.add(entry.bytes);
        }
      }
    }
    if (entry.op === 'ack' && handle.confirmed !== undefined)
      handle.delivered.add(handle.confirmed);
    if (entry.op === 'close' && entry.kind === 'detached') handle.discarded = true;
    if (entry.op === 'open' && entry.at === 'error' && !['EBUSY', 'ENOSPC'].includes(entry.code!)) {
      // One refused open is right when the injected failure hit the check for older journals.
      refused += 1;
      if (!failAt || refused > 1) problems.push(`open failed: ${entry.code} ${entry.message}`);
    }
    if (entry.op === 'recover' && entry.at === 'error' && entry.code !== 'ENOSPC')
      problems.push('recover threw');
    // Nobody else changes these files, so a save can fail but never conflict.
    if (entry.at === 'error' && entry.code === 'ESTALE')
      problems.push(`${entry.op} reported a conflict without another writer`);
  });

  const read = () => JSON.parse(readFileSync(join(root, 'server.json'), 'utf8')) as Server;
  const before = read();
  // Someone puts a deleted file back before the mount restarts.
  const restored = new Set<string>();
  for (const [path, file] of Object.entries(before.trash))
    if (file && !before.files[path] && rng.next() < 0.5) {
      before.files[path] = file;
      delete before.trash[path];
      restored.add(path);
    }
  writeFileSync(join(root, 'server.json'), JSON.stringify(before));

  const recover = async () =>
    JSON.parse((await child(root, { ...env, MODE: 'recover', KILL_AT: '0' })).stdout) as {
      path: string;
      state: string;
    }[];
  await recover();
  const after = read();
  const kept = stages(root);
  for (const [h, handle] of handles) {
    if (handle.discarded || handle.confirmed === undefined) continue;
    const wanted = [handle.confirmed, handle.inFlight, handle.failed];
    if (
      !after.history.some((v) => v.path === handle.path && wanted.includes(v.bytes)) &&
      !kept.some((stage) => stage.path === handle.path && wanted.includes(stage.bytes))
    )
      problems.push(`handle ${h} on ${handle.path} lost confirmed bytes`);
  }
  for (const path of ['/a', '/b', '/c']) {
    const now = after.files[path];
    if (now?.id !== before.files[path]?.id) {
      const writers = [...handles.values()].filter(
        (handle) => handle.path === path && handle.opened > (deletedAt.get(path) ?? -1),
      );
      if (restored.has(path)) problems.push(`${path} was put back and then overwritten`);
      else if (!now) problems.push(`${path} disappeared`);
      else if (!writers.length) problems.push(`${path} was deleted and returned`);
      else if (
        !writers.some(
          (w) => w.delivered.has(now.bytes) || (!ack && [w.inFlight, w.failed].includes(now.bytes)),
        )
      )
        problems.push(`${path} published bytes no caller was told were accepted`);
    }
  }
  // A storage failure and a kill inside the same cleanup can still leave a record alone.
  for (const stage of kept)
    if (!stage.data && !(failAt && killAt))
      problems.push(`journal ${stage.name} for ${stage.path} has no data file`);
  const again = await recover();
  if (again.some(({ state }) => state === 'committed')) problems.push('second recovery published');
  if (again.length !== kept.length) problems.push('second recovery disagrees with the journal');
  return {
    steps: log.at(-1)?.step ?? 0,
    problems: problems.map((problem) => `${label}: ${problem}`),
  };
}

async function parallel<T>(items: T[], work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

describe('killed write-back processes', () => {
  it(
    'keeps every confirmed write and never revives a deleted file',
    { timeout: 1_200_000 },
    async () => {
      const problems: string[] = [];
      const cases: { seed: number; killAt: number; failAt?: number }[] = [];
      await parallel(
        Array.from({ length: 2 * scale }, (_, index) => index + 1),
        async (seed) => {
          const whole = await crash(seed, 0);
          problems.push(...whole.problems);
          const rng = random(seed);
          for (let i = 0; i < Math.min(2 * scale, 30); i++) {
            cases.push({ seed, killAt: 1 + rng.int(whole.steps) });
            // Skip the first steps: a mount that cannot create its folders does not start.
            const failAt = 20 + rng.int(whole.steps - 20);
            cases.push({ seed, killAt: rng.next() < 0.5 ? 0 : failAt + rng.int(200), failAt });
          }
        },
      );
      await parallel(cases, async ({ seed, killAt, failAt }) => {
        problems.push(...(await crash(seed, killAt, failAt)).problems);
      });
      if (scale > 1) console.log(`${cases.length} kills and failures`, problems.length, 'problems');
      expect(problems.slice(0, 40)).toEqual([]);
    },
  );
});

/** An in-memory server whose every step yields a random number of turns. */
function memoryClient(rng: ReturnType<typeof random>) {
  const files = new Map<string, { id: string; bytes: Buffer }>();
  const intents = new Map<string, () => { id: string; path: string }>();
  let count = 0;
  const yieldTurns = async () => {
    for (let i = rng.int(4); i > 0; i--) await new Promise((resolve) => setImmediate(resolve));
  };
  const client = {
    writebackScopeId: () => 'a'.repeat(64),
    async getStream(_drive: string, path: string) {
      await yieldTurns();
      const file = files.get(path)!;
      return {
        plaintextBytes: file.bytes.length,
        plaintext: (async function* () {
          yield file.bytes;
        })(),
        version: { id: file.id, path, tags: [], description: null },
      };
    },
    async putStream(
      _drive: string,
      path: string,
      plaintext: AsyncIterable<Uint8Array>,
      _size: number,
      options: PutStreamOptions,
    ) {
      const chunks: Buffer[] = [];
      for await (const chunk of plaintext) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const id = `intent-${++count}`;
      await options.onIntent?.(id);
      await yieldTurns();
      await options.onUploadComplete?.(id);
      if ((files.get(path)?.id ?? null) !== (options.ifVersionId ?? null))
        throw Object.assign(new Error('conflict'), {
          status: 409,
          code: 'conflict',
          state: 'changed',
        });
      const version = { id: randomUUID(), path };
      files.set(path, { id: version.id, bytes });
      intents.set(id, () => version);
      return version;
    },
    async replayCommit(_drive: string, id: string) {
      const version = intents.get(id);
      if (!version) throw Object.assign(new Error('expired'), { status: 409, code: 'conflict' });
      return version();
    },
  };
  return { client: client as unknown as AgentDriveClient, files };
}

describe('overlapping write-back requests', () => {
  it(
    'never mixes up files, loses queued writes or blocks a path',
    { timeout: 600_000 },
    async () => {
      const problems = new Set<string>();
      for (let seed = 1; seed <= 6 * scale; seed++) {
        const rng = random(seed);
        const root = join(await temporaryRoot(), 'journal');
        const { client, files } = memoryClient(rng);
        const make = () => createMountWriteback({ client, driveId: 'drive', journalRoot: root });
        const first = await make();
        // A second mount of the same drive shares the journal folder.
        const second = await make();
        await Promise.all(
          ['/a', '/b', '/c', '/d'].map(async (path, index) => {
            const journal = index % 2 ? first : second;
            for (let round = 0; round < 4; round++) {
              let opened;
              try {
                opened = await journal.openWrite(path, files.get(path)?.id ?? null);
              } catch (error) {
                problems.add(`seed ${seed}: open ${path}: ${(error as Error).message}`);
                return;
              }
              let model = Buffer.from(files.get(path)?.bytes ?? []);
              const writes: Promise<unknown>[] = [];
              for (let i = 0; i < 1 + rng.int(4); i++) {
                const data = Buffer.alloc(1 + rng.int(20), index * 10 + round + 1);
                const offset = rng.int(model.length + 4);
                const grown = Buffer.alloc(Math.max(model.length, offset + data.length));
                model.copy(grown);
                data.copy(grown, offset);
                model = grown;
                writes.push(journal.write(opened.handleId, offset, data));
                if (rng.next() < 0.3) writes.push(journal.flush(opened.handleId));
                if (rng.next() < 0.3) await writes.at(-1);
              }
              await Promise.all(writes);
              await journal.write(opened.handleId, 0, model.subarray(0, 1));
              // Replacing the record does not change what it says, so the file stays listed.
              const replacing = journal.detachIntent(opened.handleId);
              if (!(await journal.listStaged('/')).some((entry) => entry.path === path))
                problems.add(`seed ${seed}: ${path} vanished from the listing`);
              await replacing;
              await journal.cancelDetachIntent(opened.handleId);
              const closing = journal.release(opened.handleId);
              // A request that was already on its way when the handle closed.
              const late = rng.next() < 0.5;
              const straggler = late
                ? journal.write(opened.handleId, 0, Buffer.from('late')).then(
                    () => 'accepted',
                    () => 'refused',
                  )
                : undefined;
              await closing;
              if ((await straggler) === 'accepted')
                problems.add(`seed ${seed}: a write after the close was accepted`);
              if (!files.get(path)?.bytes.equals(model))
                problems.add(`seed ${seed}: ${path} has the wrong bytes`);
            }
          }),
        );
        const left = await first.recover();
        if (left.length) problems.add(`seed ${seed}: ${left.length} journals left behind`);
        await Promise.all([first.close(), second.close()]);
      }
      expect([...problems].slice(0, 40)).toEqual([]);
    },
  );
});

describe('damaged journals', () => {
  it(
    'never deletes or publishes local edits a damaged record cannot vouch for',
    { timeout: 600_000 },
    async () => {
      const problems = new Set<string>();
      const values = [
        null,
        -1,
        0,
        1,
        2 ** 53,
        1e308,
        '',
        '/',
        '/a/../b',
        '\ud800',
        '\0',
        [],
        {},
        true,
      ];
      let published = 0;
      for (let seed = 1; seed <= 150 * scale; seed++) {
        const rng = random(seed);
        const root = join(await temporaryRoot(), 'journal');
        const scope = join(root, 'a'.repeat(64));
        mkdirSync(scope, { recursive: true, mode: 0o700 });
        const id = randomUUID();
        const edits = 'the only copy of these edits';
        const record: Record<string, unknown> = {
          format: 1,
          scopeId: 'a'.repeat(64),
          id,
          path: '/a',
          baseVersionId: 'base',
          state: rng.pick(['dirty', 'uploading', 'conflict']),
          size: edits.length,
          generation: 1 + rng.int(12),
          committedGeneration: 0,
          versionId: 'base',
          intentId: 'intent',
        };
        const valid = JSON.stringify(record);
        let raw = Buffer.from(valid);
        const kind = rng.int(3);
        if (kind === 0) raw = raw.subarray(0, rng.int(raw.length));
        else if (kind === 1) {
          const at = rng.int(raw.length);
          raw[at] = raw[at]! ^ (1 << rng.int(8));
        } else {
          const key = rng.pick(Object.keys(record));
          if (rng.next() < 0.3) delete record[key];
          else record[key] = rng.pick(values);
          raw = Buffer.from(JSON.stringify(record));
        }
        const dataPath = join(scope, `${id}.data`);
        writeFileSync(join(scope, `${id}.json`), raw, { mode: 0o600 });
        writeFileSync(dataPath, edits, { mode: 0o600 });
        const { client, files } = memoryClient(rng);
        files.set('/a', { id: 'base', bytes: Buffer.from('base') });
        const label = `seed ${seed}: ${raw.toString('utf8')}`;
        const journal = await createMountWriteback({ client, driveId: 'drive', journalRoot: root });
        try {
          await journal.listStaged('/');
          await journal.recover();
          await journal.openWrite('/other', null).then(
            ({ handleId }) => journal.closeWithoutFlush(handleId),
            (error: unknown) => {
              if (!(error instanceof MountWritebackError)) throw error;
            },
          );
          await journal.close();
        } catch (error) {
          problems.add(`${label}\n  threw ${String(error)}`);
        }
        const saved = [...files.values()].some(({ bytes }) => bytes.toString() === edits);
        if (saved) published += 1;
        if (!saved && !(existsSync(dataPath) && readFileSync(dataPath, 'utf8') === edits))
          problems.add(`${label}\n  the edits are gone`);
        if (
          [...files].some(
            ([path, { id: version, bytes }]) =>
              version !== 'base' && path !== '/other' && bytes.toString() !== edits,
          )
        )
          problems.add(`${label}\n  published different bytes`);
      }
      expect([...problems].slice(0, 20)).toEqual([]);
      expect(published).toBeGreaterThan(0);
    },
  );
});
