// Local state under crashes, contention and hostile servers: the config and mount registry files,
// the jobs worker, Finder folder names and routing, the LaunchAgent plist, device login and the MCP
// tools. Every random value comes from a seeded generator, so a failure repeats. FUZZ_SCALE runs
// more cases than the default, which finishes in a few seconds.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDriveApiError, AgentDriveClient, type FetchLike } from './client.js';
import type { FileEntry, RecentEvent, Version } from './client.js';
import { readConfig, writeConfig } from './config.js';
import { encryptedSize } from './crypto-format.js';
import { generateDriveKey } from './crypto.js';
import { deviceLogin } from './device.js';
import { makeJobHandler } from './job-command.js';
import { runJobs, type RunJobsClient } from './jobs.js';
import { createMcpServer } from './mcp-server.js';
import type { MountCapabilities } from './mount.js';
import { assignDriveFolderNames, createDriveRouter, type MountDrive } from './mount-drives.js';
import {
  inspectMountJob,
  mountJobPaths,
  renderMountJob,
  restartMountJob,
  type MountJobDeps,
} from './mount-mac-service.js';
import { readMountRegistry, registerLiveWorkspace } from './mount-registry.js';

const SCALE = Number(process.env.FUZZ_SCALE ?? 1);
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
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
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: ArrayLike<T>): T => items[int(items.length)]!;
  const chance = (percent: number) => int(100) < percent;
  return { int, pick, chance };
}
type Random = ReturnType<typeof random>;

const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function tempDir() {
  const directory = await mkdtemp(join(tmpdir(), 'agent-drive-state-fuzz-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function tempConfig() {
  const path = join(await tempDir(), 'config.json');
  vi.stubEnv('AGENT_DRIVE_CONFIG', path);
  return path;
}

// Child processes run these TypeScript sources directly. With CRASH_AT=n the process kills itself
// just before its n-th file system call, so every step of a write is a crash point.
const LOADER = `
import { registerHooks } from 'node:module';
const names = ['chmod', 'link', 'lstat', 'mkdir', 'open', 'readFile', 'rename', 'rm', 'unlink'];
const crashing = 'data:text/javascript,' + encodeURIComponent(
  "import * as real from 'node:fs/promises?real';export * from 'node:fs/promises?real';" +
  "const step=()=>{if(globalThis.armed&&++globalThis.calls===Number(process.env.CRASH_AT))" +
  "process.kill(process.pid,'SIGKILL')};" +
  names.map((name) => 'export const ' + name + '=(...a)=>{step();return real.' + name + '(...a)};').join('')
);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:fs/promises?real') return next('node:fs/promises', context);
    if (specifier === 'node:fs/promises' && process.env.CRASH_AT && context.parentURL?.endsWith('.ts'))
      return { url: crashing, shortCircuit: true };
    if (/^\\.\\.?\\/.*\\.js$/.test(specifier) && context.parentURL?.endsWith('.ts'))
      return next(specifier.slice(0, -3) + '.ts', context);
    return next(specifier, context);
  },
});
globalThis.calls = 0;
`;

function child(script: string, env: Record<string, string>) {
  const started = spawn(
    process.execPath,
    [
      '--no-warnings',
      '--experimental-transform-types',
      '--import',
      `data:text/javascript,${encodeURIComponent(LOADER)}`,
      '--input-type=module',
      '-e',
      script,
    ],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  started.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  started.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const exit = new Promise<{ signal: string | null; code: number | null }>((resolve) =>
    started.once('close', (code, signal) => resolve({ code, signal })),
  );
  return {
    process: started,
    exit,
    lines: () => stdout.split('\n').slice(0, -1),
    errors: () => stderr,
  };
}

const source = (name: string) => JSON.stringify(new URL(`./${name}.ts`, import.meta.url).href);
/** Saves numbered drive keys and prints each one's number only after writeConfig returned. */
const WRITE_KEYS = `
  const { writeConfig } = await import(${source('config')});
  globalThis.armed = true;
  for (let n = Number(process.env.FROM); n < Number(process.env.TO); n += 1) {
    const id = n.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000';
    await writeConfig({
      driveKeys: { [id]: Buffer.alloc(32, n % 251).toString('base64url') },
      driveKeyOrigins: { [id]: 'https://x.test' },
    });
    process.stdout.write(n + '\\n');
  }
  process.stdout.write('calls ' + globalThis.calls + '\\n');
`;
const REGISTER = `
  const { registerLiveWorkspace } = await import(${source('mount-registry')});
  globalThis.armed = true;
  for (let n = Number(process.env.FROM); n < Number(process.env.TO); n += 1) {
    await registerLiveWorkspace({
      name: 'm' + n, mountpoint: '/mnt/m' + n, sandboxId: 'm_' + n, root: '/',
    });
    process.stdout.write(n + '\\n');
  }
  process.stdout.write('calls ' + globalThis.calls + '\\n');
`;

async function inBatches(count: number, size: number, work: (index: number) => Promise<void>) {
  for (let from = 0; from < count; from += size)
    await Promise.all(
      Array.from({ length: Math.min(size, count - from) }, (_, index) => work(from + index)),
    );
}

const savedKeyNumbers = async () =>
  new Set(
    Object.entries((await readConfig()).driveKeys ?? {}).map(([id, key]) => {
      const n = Number.parseInt(id.slice(0, 8), 16);
      expect(key, id).toBe(Buffer.alloc(32, n % 251).toString('base64url'));
      return n;
    }),
  );
const registeredNumbers = async () =>
  new Set((await readMountRegistry()).map((entry) => Number(entry.name.slice(1))));

const stores = [
  {
    name: 'config',
    script: WRITE_KEYS,
    read: savedKeyNumbers,
    write: (n: number) =>
      writeConfig({ driveKeys: { [uuid(n)]: Buffer.alloc(32, n % 251).toString('base64url') } }),
  },
  {
    name: 'mount registry',
    script: REGISTER,
    read: registeredNumbers,
    write: (n: number) =>
      registerLiveWorkspace({
        name: `m${n}`,
        mountpoint: `/mnt/m${n}`,
        sandboxId: `m_${n}`,
        root: '/',
      }),
  },
];

describe.each(stores)('$name file across processes', ({ script, read, write }) => {
  it('keeps every earlier entry when a process dies before any file system call', async () => {
    const root = await tempDir();
    const probe = child(script, {
      AGENT_DRIVE_CONFIG: join(root, 'probe', 'config.json'),
      FROM: '0',
      TO: '1',
      CRASH_AT: '100000',
    });
    expect(await probe.exit, probe.errors()).toEqual({ code: 0, signal: null });
    const steps = Number(probe.lines().at(-1)!.split(' ')[1]);
    expect(steps).toBeGreaterThan(8);
    const crashed: Array<{ step: number; path: string }> = [];
    await inBatches(steps, 6, async (index) => {
      const path = join(root, String(index), 'config.json');
      const first = child(script, { AGENT_DRIVE_CONFIG: path, FROM: '0', TO: '1' });
      expect(await first.exit, first.errors()).toEqual({ code: 0, signal: null });
      const second = child(script, {
        AGENT_DRIVE_CONFIG: path,
        FROM: '1',
        TO: '2',
        CRASH_AT: String(index + 1),
      });
      // The second write can need fewer calls than the first, which created the files.
      const { signal } = await second.exit;
      if (signal === null) expect(second.lines()[0], second.errors()).toBe('1');
      crashed.push({ step: index + 1, path });
    });
    for (const { step, path } of crashed) {
      vi.stubEnv('AGENT_DRIVE_CONFIG', path);
      expect([...(await read())], `step ${step}`).toContain(0);
      await write(2);
      const after = await read();
      expect(after.has(0) && after.has(2), `step ${step}`).toBe(true);
    }
  }, 60_000);

  it('keeps every acknowledged entry when several writers are killed at random', async () => {
    const rng = random(0x51a7e);
    await tempConfig();
    const path = process.env.AGENT_DRIVE_CONFIG!;
    const acknowledged = new Set<number>();
    let from = 1;
    for (let round = 0; round < 2 * SCALE; round += 1) {
      const writers = Array.from({ length: 4 }, () => {
        const writer = child(script, {
          AGENT_DRIVE_CONFIG: path,
          FROM: String(from),
          TO: String(from + 1000),
        });
        from += 1000;
        return writer;
      });
      await vi.waitFor(
        () => expect(writers.some((writer) => writer.lines().length > 2)).toBe(true),
        { timeout: 20_000, interval: 5 },
      );
      for (const writer of writers) {
        await new Promise((resolve) => setTimeout(resolve, rng.int(40)));
        writer.process.kill('SIGKILL');
      }
      for (const writer of writers) {
        await writer.exit;
        expect(writer.errors()).toBe('');
        for (const line of writer.lines()) acknowledged.add(Number(line));
      }
      const saved = await read();
      expect([...acknowledged].filter((n) => !saved.has(n))).toEqual([]);
    }
    expect(acknowledged.size).toBeGreaterThan(4);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------

type Stored = { versionId: string; path: string; bytes: Uint8Array };

/** The server's rules the worker depends on: create-only and guarded puts, pinned reads, moves. */
class JobServer {
  readonly live = new Map<string, Stored>();
  readonly versions = new Map<string, Stored>();
  readonly events: RecentEvent[] = [];
  private readonly intents = new Map<string, { path: string; bytes: Uint8Array; done?: Stored }>();
  private count = 0;

  id() {
    this.count += 1;
    return uuid(this.count);
  }

  commit(path: string, bytes: Uint8Array) {
    const file = { versionId: this.id(), path, bytes };
    this.live.set(path, file);
    this.versions.set(file.versionId, file);
    return file;
  }

  submit(id: string, request: string) {
    const file = this.commit(`/jobs/${id}/submitted.md`, new TextEncoder().encode(request));
    this.events.push({
      operation: 'move',
      path: file.path,
      previousPath: `/jobs/${id}/request.md`,
      versionId: file.versionId,
    } as RecentEvent);
  }

  json(path: string) {
    const file = this.live.get(path);
    return file
      ? (JSON.parse(new TextDecoder().decode(file.bytes)) as Record<string, unknown>)
      : undefined;
  }

  private version = (file: Stored) =>
    ({
      id: file.versionId,
      path: file.path,
      ciphertextSize: encryptedSize(file.bytes.byteLength),
      agentId: 'agent',
    }) as Version;

  private create(path: string, bytes: Uint8Array) {
    const current = this.live.get(path);
    if (current)
      throw new AgentDriveApiError('conflict', 409, 'exists', {
        state: 'exists',
        currentVersionId: current.versionId,
      });
    return this.commit(path, bytes);
  }

  private approval(id: string) {
    const file = this.live.get(`/jobs/${id}/submitted.md`);
    if (!file) throw new AgentDriveApiError('not_found', 404, 'missing');
    return file;
  }

  /** `around` wraps every call: it can delay it, fail it, or lose its answer. */
  client(around: <T>(call: string, run: () => T) => Promise<T>) {
    const page = (cursor: string | undefined, limit: number, pending: boolean) => {
      const start = Number(cursor ?? 0);
      const items: RecentEvent[] = [];
      let index = start;
      for (; index < this.events.length && items.length < limit; index += 1) {
        const event = this.events[index]!;
        const claim = `/jobs/.agent-drive/claims/${event.path.split('/')[2]}.json`;
        if (!pending || !this.live.has(claim)) items.push(event);
      }
      return {
        items,
        nextCursor: index < this.events.length ? String(index) : null,
        latestCursor: String(index),
      };
    };
    const client = {
      getJobApproval: (_: string, id: string) =>
        around('approval', () => this.version(this.approval(id))),
      get: (_: string, path: string, options: { versionId?: string }) =>
        around('get', () => {
          const file = options.versionId
            ? this.versions.get(options.versionId)
            : this.live.get(path);
          if (!file) throw new AgentDriveApiError('not_found', 404, 'missing');
          return { bytes: file.bytes, version: this.version(file) };
        }),
      put: (
        _: string,
        path: string,
        bytes: Uint8Array,
        options: { mode?: string; ifVersionId?: string; ifJobApprovalVersionId?: string },
      ) =>
        around(path.includes('claims') ? 'put receipt' : 'put status', () => {
          if (options.ifJobApprovalVersionId !== undefined) {
            const id = path.split('/').at(-1)!.slice(0, -'.json'.length);
            if (this.approval(id).versionId !== options.ifJobApprovalVersionId)
              throw new AgentDriveApiError('job_approval_changed', 409, 'changed');
          }
          if (options.ifVersionId !== undefined) {
            const current = this.live.get(path);
            if (current?.versionId !== options.ifVersionId)
              throw new AgentDriveApiError('conflict', 409, 'changed', { state: 'changed' });
            return this.version(this.commit(path, bytes));
          }
          return this.version(this.create(path, bytes));
        }),
      putStream: async (
        drive: string,
        path: string,
        plaintext: AsyncIterable<Uint8Array>,
        _size: number,
        options: { onIntent(id: string): void; onUploadComplete(id: string): void },
      ) => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of plaintext) chunks.push(chunk);
        const intent = await around('intent', () => {
          const id = this.id();
          this.intents.set(id, { path, bytes: Buffer.concat(chunks) });
          return id;
        });
        options.onIntent(intent);
        await around('upload', () => undefined);
        options.onUploadComplete(intent);
        return client.replayCommit(drive, intent);
      },
      replayCommit: (_: string, id: string) =>
        around('commit', () => {
          const intent = this.intents.get(id)!;
          intent.done ??= this.create(intent.path, intent.bytes);
          return this.version(intent.done);
        }),
      list: (_: string, prefix: string) =>
        around('list', () => ({
          items: [...this.live.values()]
            .filter((file) => file.path.startsWith(prefix))
            .map(
              (file) =>
                ({ ...this.version(file), versionId: file.versionId }) as unknown as FileEntry,
            ),
          nextCursor: null,
        })),
      recentHead: () => around('head', () => String(this.events.length)),
      recent: (_: string, _since: unknown, limit: number, cursor?: string) =>
        around('recent', () => page(cursor, limit, false)),
      pendingJobSubmissions: (_: string, limit: number, cursor?: string) =>
        around('pending', () => page(cursor, limit, true)),
    };
    return client as unknown as RunJobsClient;
  }
}

describe('jobs worker under faults', () => {
  it('runs each job at most once and never reports a result that is not stored', async () => {
    let handled = 0;
    let finished = 0;
    for (let seed = 1; seed <= 300 * SCALE; seed += 1) {
      const rng = random(seed);
      const server = new JobServer();
      const jobs = Array.from({ length: 1 + rng.int(4) }, (_, index) => `job-${index}`);
      const runs = new Map<string, number>();
      const faults = rng.pick([0, 3, 10, 30]);
      const early = jobs.filter(() => rng.chance(70));
      for (const id of early) server.submit(id, `request ${id}`);

      const worker = async (once: boolean, faulty: boolean) => {
        const controller = new AbortController();
        let calls = 0;
        const crashAt = faulty && rng.chance(40) ? 1 + rng.int(40) : Infinity;
        const around = async <T>(_call: string, run: () => T): Promise<T> => {
          for (let turns = rng.int(4); turns > 0; turns -= 1) await tick();
          calls += 1;
          if (calls === crashAt || calls > 250) controller.abort();
          if (controller.signal.aborted && rng.chance(50)) throw controller.signal.reason;
          if (faulty && rng.chance(faults)) {
            // Half of the failures lose the answer after the server did the work.
            if (rng.chance(50)) run();
            throw rng.pick([
              new AgentDriveApiError('internal_error', 503, 'outage'),
              new TypeError('fetch failed'),
              new AgentDriveApiError('rate_limited', 429, 'slow'),
            ]);
          }
          return run();
        };
        const client = server.client(around);
        await runJobs(
          client,
          'drive',
          async (job) => {
            handled += 1;
            runs.set(job.id, (runs.get(job.id) ?? 0) + 1);
            expect(new TextDecoder().decode(job.request)).toBe(`request ${job.id}`);
            await tick();
            if (rng.chance(10)) throw new Error('handler failed');
            return Array.from({ length: rng.int(3) }, (_, index) => ({
              name: `out-${index}`,
              bytes: new TextEncoder().encode(`${job.id} ${index}`),
            }));
          },
          {
            once,
            signal: controller.signal,
            pollMs: 0,
            pollMaxMs: 0,
            retryMs: 0,
            rescanMs: 0,
            sleep: async () => {
              await tick();
              if (controller.signal.aborted) return;
              const late = jobs.find((id) => !early.includes(id));
              if (late) {
                early.push(late);
                server.submit(late, `request ${late}`);
              }
            },
          },
        ).catch((error: unknown) => {
          // Only documented reports may escape, never an internal TypeError or a failed check.
          expect(String((error as Error).message), `seed ${seed}`).toMatch(
            /^(outage|fetch failed|slow|Job "job-\d": )/u,
          );
        });
      };
      await Promise.all([worker(rng.chance(50), true), worker(rng.chance(50), true)]);
      for (const id of jobs) if (!early.includes(id)) server.submit(id, `request ${id}`);
      await worker(true, false);

      for (const id of jobs) {
        const at = `seed ${seed} ${id}`;
        expect(runs.get(id) ?? 0, at).toBeLessThanOrEqual(1);
        const receipt = server.json(`/jobs/.agent-drive/claims/${id}.json`);
        const status = server.json(`/jobs/${id}/status.json`);
        // A healthy pass leaves no submission unclaimed.
        expect(receipt, at).toBeDefined();
        if (receipt!.state !== 'running') finished += 1;
        if (status && status.state !== 'running') expect(receipt!.state, at).toBe(status.state);
        if (!runs.has(id)) expect(receipt!.state, at).not.toBe('done');
        for (const output of (receipt!.outputs ?? []) as { name: string; versionId: string }[])
          expect(server.live.get(`/jobs/${id}/outputs/${output.name}`)?.versionId, at).toBe(
            output.versionId,
          );
        if (receipt!.state === 'done')
          expect((receipt!.outputs as unknown[]).length, at).toBe(
            [...server.live.keys()].filter((path) => path.startsWith(`/jobs/${id}/outputs/`))
              .length,
          );
      }
    }
    expect(handled).toBeGreaterThan(300);
    expect(finished).toBeGreaterThan(200);
  }, 120_000);
});

describe('job command', () => {
  it('collects only plain bounded files, hides secrets and always removes the workspace', async () => {
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'adk_secret');
    vi.stubEnv('AGENT_DRIVE_KEY', 'drive-secret');
    vi.stubEnv('TMPDIR', await tempDir());
    // Each step leaves one kind of entry in outputs/; `bad` ones must fail the whole job.
    const steps = {
      file: "fs.writeFileSync('outputs/f' + i, 'data' + i)",
      empty: "fs.writeFileSync('outputs/e' + i, '')",
      unicode: "fs.writeFileSync('outputs/é\\u202e' + i, 'x')",
      readonly: "fs.writeFileSync('outputs/r' + i, 'x', { mode: 0o444 })",
      cache:
        "fs.mkdirSync('home/c' + i + '/d', { recursive: true }); fs.writeFileSync('home/c' + i + '/d/f', ''); fs.chmodSync('home/c' + i + '/d', 0o555)",
      badLink: "fs.symlinkSync('/etc/passwd', 'outputs/l' + i)",
      badHard: "fs.linkSync('request.md', 'outputs/h' + i)",
      badDir: "fs.mkdirSync('outputs/d' + i)",
      badBig:
        "fs.writeFileSync('outputs/b' + i, ''); fs.truncateSync('outputs/b' + i, 8 * 1024 * 1024 + 1)",
      badGone: "fs.renameSync('outputs', 'gone' + i); fs.symlinkSync('gone' + i, 'outputs')",
    } as const;
    await inBatches(24 * SCALE, 6, async (index) => {
      const rng = random(0xc0de + index);
      const good = ['file', 'empty', 'unicode', 'readonly', 'cache'] as const;
      const bad = ['badLink', 'badHard', 'badDir', 'badBig', 'badGone'] as const;
      const plan: Array<keyof typeof steps> = Array.from({ length: rng.int(6) }, () =>
        rng.pick(good),
      );
      const fails = rng.chance(40);
      if (fails) plan.push(rng.pick(bad));
      const script = `const fs = require('fs'); let i = 0;
        ${plan.map((step) => `${steps[step]}; i += 1;`).join('\n')}
        process.stdout.write(JSON.stringify(process.env));`;
      const result = await makeJobHandler([process.execPath, '-e', script])(
        { id: 'job', request: new Uint8Array([1]), inputs: [] },
        new AbortController().signal,
      ).catch((error: unknown) => error);
      const at = `case ${index}: ${plan.join(' ')}`;
      if (fails) {
        expect(result, at).toBeInstanceOf(Error);
        expect((result as Error).name, at).toBe('Error');
        return;
      }
      expect(result, `${at} ${String(result)}`).toBeInstanceOf(Array);
      const outputs = result as { name: string; bytes: Uint8Array }[];
      expect(outputs, at).toHaveLength(plan.filter((step) => step !== 'cache').length + 1);
      const printed = outputs.find((output) => output.name === 'result.md')!;
      expect(Buffer.from(printed.bytes).toString(), at).not.toMatch(/AGENT_DRIVE|secret/u);
    });
    expect(await readdir(process.env.TMPDIR!)).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------

const NAME_PARTS = [
  ...['Notes', 'notes', 'NOTES', 'Straße', 'STRASSE', 'é', 'e\u0301', 'İ', 'ı', 'ﬁ', '駅', '😀'],
  ...['.', '..', ' ', '\t', '/', ':', '\\', '\0', '\n', '\u007f', '\u00a0', '\u200b', '\ufeff'],
  ...[' (aaaa)', ' (aaaaaaaa)', '(', 'x'.repeat(99), '駅'.repeat(84), 'é'.repeat(120)],
];
const finderKey = (name: string) =>
  name.normalize('NFD').toUpperCase().toLowerCase().normalize('NFD');

describe('Finder folder names', () => {
  it('gives every drive one valid, unique and stable folder', () => {
    for (let seed = 1; seed <= 3000 * SCALE; seed += 1) {
      const rng = random(seed);
      // Ids share prefixes, so the short suffixes collide too.
      const id = () => `aaaa${rng.pick(['aaaa', 'aaab'])}-0000-4000-8000-00000000000${rng.int(10)}`;
      const drives = [...new Set(Array.from({ length: 1 + rng.int(8) }, id))].map((id) => ({
        id,
        name: Array.from({ length: rng.int(4) }, () => rng.pick(NAME_PARTS)).join(''),
      }));
      // Some drives are named like another drive's generated folder.
      for (const drive of drives)
        if (rng.chance(30)) {
          const target = rng.pick(drives);
          drive.name = `${rng.pick(['Notes', 'Drive'])} (${target.id}${rng.pick(['', ' 2', ' 3'])})`;
        }
      const names = assignDriveFolderNames(drives);
      const at = `seed ${seed} ${JSON.stringify(drives)}`;
      const values = Object.values(names);
      expect(values, at).toHaveLength(drives.length);
      expect(new Set(values.map(finderKey)).size, at).toBe(drives.length);
      for (const name of values) {
        expect(name, at).toMatch(/^[^./:\\\u0000-\u001f\u007f\s][^/:\\\u0000-\u001f\u007f]*$/u);
        expect(name.trimEnd(), at).toBe(name);
        expect(Buffer.byteLength(name), at).toBeLessThanOrEqual(255);
        expect(name, at).not.toMatch(/\p{Surrogate}/u);
      }
      // Nothing moves when nothing changed, or when other drives disappear.
      expect(assignDriveFolderNames(drives, names), at).toEqual(names);
      const left = drives.filter(() => rng.chance(60));
      const after = assignDriveFolderNames(left, names);
      for (const drive of left) expect(after[drive.id], at).toBe(names[drive.id]);
    }
  });
});

const CAPABILITIES: MountCapabilities = {
  readOnly: false,
  write: true,
  delete: true,
  writePaths: [],
  maxReadBytes: 1024,
  maxWriteBytes: 1024,
  ops: ['capabilities', 'stat', 'list', 'read', 'openWrite', 'rename'],
};

describe('Finder drive router', () => {
  it('keeps one bridge per drive and never drops the key of a shown drive', async () => {
    for (let seed = 1; seed <= 400 * SCALE; seed += 1) {
      const rng = random(seed);
      const at = `seed ${seed}`;
      const all = [1, 2, 3].map((n): MountDrive => ({ id: uuid(n), name: `D${n}` }));
      let shown = all;
      let clock = 0;
      let handles = 0;
      const open = new Map<string, number>();
      const keys = new Set<string>();
      const pause = async () => {
        for (let turns = rng.int(5); turns > 0; turns -= 1) await tick();
      };
      const router = createDriveRouter({
        loadDrives: async () => {
          await pause();
          for (const drive of shown) keys.add(drive.id);
          return shown;
        },
        openBridge: async (id) => {
          await pause();
          if (rng.chance(10)) throw new Error('cannot open');
          open.set(id, (open.get(id) ?? 0) + 1);
          expect(open.get(id), at).toBe(1);
          let closed = false;
          return {
            async request(input) {
              await pause();
              const rpc = input as Record<string, unknown>;
              if (closed) return { id: rpc.id, ok: false, errno: 'EIO' };
              return { id: rpc.id, ok: true, handleId: `h${(handles += 1)}` };
            },
            async close() {
              await pause();
              closed = true;
              open.set(id, open.get(id)! - 1);
            },
          };
        },
        capabilities: CAPABILITIES,
        now: () => clock,
        onDropped: (id) => keys.delete(id),
      });
      await router.drives();
      router.activate();
      const held: string[] = [];
      const cannotOpen = (error: Error) => expect(error.message, at).toBe('cannot open');
      const work: Promise<unknown>[] = [];
      for (let step = 0; step < 30; step += 1) {
        const drive = rng.pick(all);
        const op = rng.int(5);
        if (op === 0) shown = all.filter(() => rng.chance(60));
        else if (op === 1) {
          clock += 60_000;
          work.push(router.drives());
        } else if (op === 2)
          work.push(
            router
              .request({ id: step, op: 'openWrite', path: `/${drive.id}/a` })
              .then((result) => {
                const { ok, handleId } = result as { ok: boolean; handleId?: string };
                if (ok) held.push(handleId!);
              })
              .catch(cannotOpen),
          );
        else if (op === 3 && held.length)
          work.push(
            router.request({ id: step, op: 'closeWrite', handleId: held.pop()! }).catch(cannotOpen),
          );
        else await pause();
      }
      await Promise.all(work);
      for (const handleId of held)
        await router.request({ id: 0, op: 'release', handleId }).catch(cannotOpen);
      clock += 60_000;
      const current = await router.drives();
      for (let turns = 0; turns < 40; turns += 1) await tick();
      for (const drive of current) expect(keys.has(drive.id), at).toBe(true);
      for (const [id, count] of open)
        if (!current.some((drive) => drive.id === id)) expect(count, `${at} ${id}`).toBe(0);
      await router.close();
      expect(
        [...open.values()].every((count) => count === 0),
        at,
      ).toBe(true);
    }
  }, 60_000);
});

describe('LaunchAgent plist', () => {
  it('reads back exactly the arguments it was written with', async () => {
    const home = await tempDir();
    const paths = mountJobPaths(home);
    await mkdir(dirname(paths.plist), { recursive: true });
    const parts = [
      ...['a', ' ', '&', '&amp;', '&amp;lt;', '<', '>', '"', "'", '</string>', '</array>', ']]>'],
      ...['<!--', '$1', '$&', 'é', '😀', '{', '}', '=', '--drive', '--api', 'mount', '%n', '\\'],
    ];
    for (let seed = 1; seed <= 300 * SCALE; seed += 1) {
      const rng = random(seed);
      const text = () => Array.from({ length: 1 + rng.int(6) }, () => rng.pick(parts)).join('');
      const programArguments = [
        ...[`/${text()}`, `/${text()}`, 'mount', `/${text()}`],
        ...['--drive', `d${text()}`, '--api', `h${text()}`, '--foreground'],
      ];
      const spec = { programArguments, configPath: `/${text()}` };
      await writeFile(paths.plist, renderMountJob({ ...spec, logPath: paths.log }));
      const deps: MountJobDeps = {
        home,
        uid: process.getuid!(),
        exec: async (_file, args) =>
          args[0] === 'print'
            ? {
                code: 0,
                stdout: `x = {\n\targuments = {\n${programArguments.map((arg) => `\t\t${arg}\n`).join('')}\t}\n\n\tstate = waiting\n}\n`,
                stderr: '',
              }
            : { code: 0, stdout: '', stderr: '' },
        sleep: async () => {},
        now: () => 0,
        progress: () => {},
        isAlive: () => true,
      };
      const { job } = await inspectMountJob(deps);
      const at = `seed ${seed} ${JSON.stringify(programArguments)}`;
      expect(job, at).toEqual({
        ...spec,
        mountpoint: programArguments[3],
        driveId: programArguments[5],
        apiUrl: programArguments[7],
      });
      await expect(
        restartMountJob(deps, () => true),
        at,
      ).resolves.toBe(0);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------

const ODD: unknown[] = [
  ...[null, true, false, 0, -1, 1e308, 2 ** 53, 0.5, '', ' ', 'x', '__proto__', '\u001b[2J', '\0'],
  ...[[], {}, [null], [[]], { items: null }, { length: 5 }, 'y'.repeat(70_000), '\ud800'],
];
/** The value with a few of its parts replaced, removed or duplicated. */
function mutate(value: unknown, rng: Random): unknown {
  if (rng.chance(12)) return rng.pick(ODD);
  if (Array.isArray(value))
    return value.flatMap((item) =>
      rng.chance(8) ? [] : rng.chance(8) ? [item, item] : [mutate(item, rng)],
    );
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) =>
        rng.chance(6) ? [] : [[rng.chance(3) ? key.toUpperCase() : key, mutate(item, rng)]],
      ),
    );
  return value;
}

describe('device login against a hostile server', () => {
  it('changes the config only for a valid login, and fails with a readable message', async () => {
    const path = await tempConfig();
    const saved = generateDriveKey();
    await writeConfig({
      apiUrl: 'https://x.test/api',
      apiKey: 'adk_saved',
      driveKeys: { [uuid(1)]: saved },
      driveKeyOrigins: { [uuid(1)]: 'https://x.test' },
    });
    const original = await readFile(path, 'utf8');
    let accepted = 0;
    for (let seed = 1; seed <= 600 * SCALE; seed += 1) {
      const rng = random(seed);
      const reply = (body: unknown) =>
        rng.chance(4)
          ? new Response(rng.pick(['', '<html>', '{', '\0', '[']), {
              status: rng.pick([200, 400, 502]),
            })
          : new Response(JSON.stringify(body), {
              status: rng.chance(10) ? rng.pick([400, 401, 403, 404, 429, 500, 503]) : 200,
            });
      const start = { device_code: 'd', user_code: 'BCDF-GHJK', expires_in: 600, interval: 5 };
      const token = {
        access_token: 'adk_new',
        scope: 'read write',
        write_paths: ['/a'],
        api_url: 'https://x.test/api',
        agent_name: 'bot',
        drive_ids: [uuid(1), uuid(2)],
        new_drive_id: uuid(2),
        sealed_drive_keys: { [uuid(1)]: { epk: 'a', iv: 'b', ct: 'c' } },
      };
      const lines: string[] = [];
      const calls: string[] = [];
      const error = await deviceLogin({
        apiUrl: 'https://x.test/api',
        name: 'bot',
        machine: 'box',
        fetch: (async (url: unknown) => {
          calls.push(String(url));
          return reply(mutate(calls.length === 1 ? start : token, rng));
        }) as unknown as typeof fetch,
        sleep: async () => {},
        log: (line) => lines.push(line),
        openBrowser: false,
      }).then(
        () => undefined,
        (failure: Error) => failure,
      );
      const at = `seed ${seed}: ${error?.stack}`;
      expect(calls.length, at).toBeLessThan(130);
      for (const line of lines) expect(line, at).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
      expect(lines.join('\n'), at).not.toContain(saved);
      const now = await readConfig();
      expect(now.driveKeys?.[uuid(1)], at).toBe(saved);
      if (error) {
        expect(error.constructor, at).toBe(Error);
        expect(error.message, at).toMatch(/Agent Drive|[Ll]ogin|denied|drive/u);
        expect(error.message, at).not.toMatch(/undefined|\[object|not a function|adk_/u);
        if (!/^Login finished/u.test(error.message))
          expect(await readFile(path, 'utf8'), at).toBe(original);
      } else accepted += 1;
      await writeFile(path, original);
    }
    expect(accepted).toBeGreaterThan(20);
  }, 60_000);

  it('sends no credentials to a redirect target and stops reading an endless body', async () => {
    await tempConfig();
    const seen: string[] = [];
    const serve = async (listener: RequestListener) => {
      const server = createServer(listener);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    };
    const target = await serve((request, response) => {
      seen.push(String(request.headers.authorization));
      response.end('{}');
    });
    const redirect = await serve((_request, response) =>
      response.writeHead(307, { location: `${target}/oauth/device_authorization` }).end(),
    );
    let sent = 0;
    const endless = await serve((_request, response) => {
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      const more = () => {
        while (!response.destroyed && response.write(chunk)) sent += chunk.length;
      };
      response.on('drain', more);
      more();
    });
    for (const [apiUrl, message] of [
      [redirect, /Could not reach/u],
      [endless, /exceeds the 524288-byte limit/u],
    ] as const) {
      await writeConfig({ apiUrl, apiKey: 'adk_saved' });
      await expect(
        deviceLogin({ apiUrl, name: 'bot', machine: 'box', log: () => {}, openBrowser: false }),
      ).rejects.toThrow(message);
    }
    expect(seen).toEqual([]);
    expect(sent).toBeLessThan(32 * 1024 * 1024);
  }, 30_000);
});

describe('MCP tools against a hostile server', () => {
  it('always answers with a tool result that holds no key', async () => {
    const driveKey = generateDriveKey();
    const version = {
      id: uuid(9),
      path: '/a.txt',
      ciphertextSize: 100,
      wrappedKey: 'WRAPPED-SECRET',
      agentId: 'a',
      machineId: null,
      userId: null,
      tags: [],
      description: null,
      createdAt: '2026-01-01T00:00:00Z',
      downloadUrl: 'https://s.test/x',
    };
    const page = { items: [version], nextCursor: null, latestCursor: 'c' };
    const usage = {
      plan: 'free',
      limits: { drives: 1, storageBytes: 2, operations: 3, downloadBytes: 4 },
      drives: [{ id: uuid(1), name: 'n', storageBytes: 1, liveFiles: 1, quotaBytes: 5 }],
    };
    const error = { error: { code: 'conflict', message: 'm', state: 'exists', retryAfter: 3 } };
    let rng = random(0);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(async () => process.off('unhandledRejection', onUnhandled));
    const fetch: FetchLike = async () => {
      if (rng.chance(5)) throw new TypeError('fetch failed');
      const status = rng.pick([200, 200, 200, 200, 400, 402, 409, 429, 500]);
      const body = mutate(status === 200 ? rng.pick([version, page, usage]) : error, rng);
      return new Response(rng.chance(5) ? '<html>' : JSON.stringify(body), { status });
    };
    const client = new AgentDriveClient({
      apiUrl: 'https://x.test/api',
      apiKey: 'adk_topsecret',
      driveKey,
      fetch,
    });
    const server = createMcpServer(client, () => uuid(1));
    const [near, far] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'fuzz', version: '0' });
    await Promise.all([server.connect(far), mcp.connect(near)]);
    cleanups.push(() => mcp.close());
    const directory = await tempDir();
    const calls: Array<[string, () => Record<string, unknown>]> = [
      ['whoami', () => ({})],
      ['list_drives', () => ({})],
      ['account', () => ({})],
      ['stat', () => ({ path: '/a.txt' })],
      ['put', () => ({ path: '/a.txt', text: 'hello', overwrite: true })],
      ['put_many', () => ({ files: [1, 2, 3].map((n) => ({ path: `/${n}`, text: 'x' })) })],
      ['get', () => ({ path: '/a.txt' })],
      ['download', () => ({ path: '/a.txt', outputPath: join(directory, randomUUID()) })],
      ['list', () => ({ folder: '/' })],
      ['list', () => ({ prefix: '/' })],
      ['move', () => ({ path: '/a.txt', destinationPath: '/b.txt' })],
      ['copy', () => ({ path: '/a.txt', destinationPath: '/b.txt' })],
      ['delete', () => ({ path: '/a.txt' })],
      ['versions', () => ({ path: '/a.txt' })],
      ['restore', () => ({ path: '/a.txt' })],
      ['search', () => ({ q: 'a' })],
      ['recent', () => ({})],
      ['share', () => ({ path: '/a.txt' })],
      ['share_list', () => ({})],
      ['share_revoke', () => ({ shareId: 'A'.repeat(22) })],
      ['trash', () => ({})],
      ['sandbox_list', () => ({})],
    ];
    for (let seed = 1; seed <= 40 * SCALE; seed += 1)
      for (const [index, [name, args]] of calls.entries()) {
        rng = random(seed * 100 + index);
        const at = `${name} seed ${seed}`;
        const result = (await mcp.callTool({ name, arguments: args() })) as {
          content: { type: string; text: string }[];
        };
        const text = result.content[0]!.text;
        expect(() => JSON.parse(text), at).not.toThrow();
        expect(text.includes(driveKey), at).toBe(false);
        expect(text, at).not.toMatch(/adk_topsecret|"wrappedKey"/u);
      }
    await tick();
    expect(unhandled).toEqual([]);
    // A refused download leaves nothing behind.
    expect(await readdir(directory)).toEqual([]);
  }, 60_000);
});
