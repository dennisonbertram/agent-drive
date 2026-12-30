import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Drainer, Spool, SpoolFullError, type UploadClient } from './capture-spool.js';
import { AgentDriveApiError } from './client.js';
import { configPath } from './config.js';
import { DriveCryptoError } from './crypto.js';
import { DriveKeyMismatchError } from './drive-key-check.js';
import { ensurePrivateStateDirectory } from './sync.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tempDir() {
  const parent = await mkdtemp(join(tmpdir(), 'spool-test-'));
  dirs.push(parent);
  const dir = join(parent, 'spool');
  await ensurePrivateStateDirectory(dir);
  return dir;
}
const meta = (path: string) => ({ path, wrappedKey: 'w', ciphertextSize: 3, tags: ['trace'] });
const bytes = new Uint8Array([1, 2, 3]);
const names = async (dir: string) => (await readdir(dir)).sort();

function drainer(spool: Spool, put: UploadClient['putEncrypted'], logs: string[] = []) {
  return new Drainer(spool, { putEncrypted: put }, 'd', {
    log: (l) => logs.push(l),
    minBackoffMs: 2,
    maxBackoffMs: 4,
  });
}
const apiError = (code: string, status: number) => new AgentDriveApiError(code, status, code);

describe('spool', () => {
  it('uploads in name order and deletes on success and on 409 exists', async () => {
    const spool = await Spool.open(await tempDir());
    for (const id of ['2', '1', '3']) await spool.add(id, bytes, meta(`/p${id}`));
    const order: string[] = [];
    const d = drainer(spool, async (_d, path) => {
      order.push(path);
      if (path === '/p2')
        throw new AgentDriveApiError('conflict', 409, 'exists', { state: 'exists' });
    });
    await d.finish(Date.now() + 2000);
    expect(order).toEqual(['/p1', '/p2', '/p3']);
    expect(d.uploaded).toBe(2);
    expect((await names(spool.dir)).filter((n) => /\.(json|adrv)$/u.test(n))).toEqual([]);
  });

  it('retries a network error until it succeeds and keeps files while offline', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    let calls = 0;
    await drainer(spool, async () => {
      if (++calls < 3) throw new TypeError('fetch failed');
    }).finish(Date.now() + 2000);
    expect(calls).toBe(3);
    const offline = await Spool.open(await tempDir());
    await offline.add('1', bytes, meta('/p'));
    await drainer(offline, async () => Promise.reject(apiError('internal_error', 503))).finish(
      Date.now() + 50,
    );
    expect(await names(offline.dir)).toEqual(expect.arrayContaining(['1.adrv', '1.json']));
  });

  it('moves a validation_error entry to invalid/ and still uploads the next one', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/bad'));
    await spool.add('2', bytes, meta('/good'));
    const logs: string[] = [];
    const uploaded: string[] = [];
    await drainer(
      spool,
      async (_d, path) => {
        if (path === '/bad') throw apiError('validation_error', 400);
        uploaded.push(path);
      },
      logs,
    ).finish(Date.now() + 2000);
    expect(uploaded).toEqual(['/good']);
    expect(await names(join(spool.dir, 'invalid'))).toEqual(['1.adrv', '1.json']);
    expect(logs.length).toBe(1);
    expect(await spool.invalidCount()).toBe(1);
  });

  it.each([
    ['unauthorized', 401],
    ['quota_exceeded', 413],
    ['payment_required', 402],
    ['permission_denied', 403],
  ])('%s stops the drain with one message and keeps the files', async (code, status) => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/a'));
    await spool.add('2', bytes, meta('/b'));
    const logs: string[] = [];
    let calls = 0;
    await drainer(
      spool,
      async () => {
        calls++;
        throw apiError(code, status);
      },
      logs,
    ).finish(Date.now() + 2000);
    expect(calls).toBe(1);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain(code);
    expect((await names(spool.dir)).filter((n) => n.endsWith('.json'))).toEqual([
      '1.json',
      '2.json',
    ]);
  });

  it('keeps every trace when a drive key is wrong', async () => {
    const queued = await Spool.open(await tempDir());
    await queued.add('1', bytes, meta('/p1'));
    const logs: string[] = [];
    await drainer(queued, async () => Promise.reject(new DriveKeyMismatchError('d')), logs).finish(
      Date.now() + 2000,
    );
    expect(await names(queued.dir)).toEqual(expect.arrayContaining(['1.adrv', '1.json']));
    expect(logs[0]).toContain('invalid_drive_key');

    // The drive's key was fixed, but this trace was made with the old one.
    const mixed = await Spool.open(await tempDir());
    await mixed.add('1', bytes, meta('/old'));
    await mixed.add('2', bytes, meta('/new'));
    const uploaded: string[] = [];
    await drainer(mixed, async (_d, path) => {
      if (path === '/old') throw new DriveCryptoError('decryption_failed', 'other key');
      uploaded.push(path);
    }).finish(Date.now() + 2000);
    expect(uploaded).toEqual(['/new']);
    expect(await names(join(mixed.dir, 'invalid'))).toEqual(['1.adrv', '1.json']);
  });

  it('removes stale incomplete entries at startup but not fresh ones', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'old.adrv'), 'x');
    await writeFile(join(dir, '.old.json.1.2.tmp'), 'x');
    await writeFile(join(dir, 'fresh.adrv'), 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    await utimes(join(dir, 'old.adrv'), old, old);
    await utimes(join(dir, '.old.json.1.2.tmp'), old, old);
    await Spool.open(dir);
    expect(await names(dir)).toEqual(['fresh.adrv', 'invalid']);
  });

  it('leaves no sidecar when the publish fails after the ciphertext write', async () => {
    const dir = await tempDir();
    const spool = await Spool.open(dir, {
      beforePublish: () => {
        throw new Error('crash');
      },
    });
    await expect(spool.add('1', bytes, meta('/p'))).rejects.toThrow('crash');
    expect((await names(dir)).filter((n) => n.endsWith('.json'))).toEqual([]);
  });

  it('does not drain when another live process holds the lock, and retakes a stale lock', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    const lock = join(spool.dir, 'drain.lock');
    await mkdir(lock);
    await writeFile(
      join(lock, 'owner'),
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now() - 2 * 600_000,
        token: 'live-owner',
      }),
    );
    let calls = 0;
    const put = async () => void calls++;
    await drainer(spool, put).finish(Date.now() + 500);
    expect(calls).toBe(0);
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(
      join(lock, 'owner'),
      JSON.stringify({ pid: dead, startedAt: Date.now(), token: 'dead-owner' }),
    );
    await drainer(spool, put).finish(Date.now() + 500);
    expect(calls).toBe(1);
  });

  it('consumes a kick received while releasing the drain lock', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/first'));
    let enterRelease!: () => void;
    const releaseEntered = new Promise<void>((resolve) => (enterRelease = resolve));
    let allowRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => (allowRelease = resolve));
    let secondUpload!: () => void;
    const secondUploaded = new Promise<void>((resolve) => (secondUpload = resolve));
    class PausedReleaseDrainer extends Drainer {
      private pause = true;

      protected override async releaseLock(release: () => Promise<void>) {
        if (this.pause) {
          this.pause = false;
          enterRelease();
          await releaseGate;
        }
        await release();
      }
    }
    const d = new PausedReleaseDrainer(
      spool,
      {
        putEncrypted: async (_drive, path) => {
          if (path === '/second') secondUpload();
        },
      },
      'd',
      { log: () => undefined, minBackoffMs: 2, maxBackoffMs: 4 },
    );
    d.kick();
    await releaseEntered;
    await spool.add('2', bytes, meta('/second'));
    d.kick();
    allowRelease();
    await secondUploaded;
    await d.finish(Date.now() + 1000);

    expect((await names(spool.dir)).filter((name) => name.endsWith('.json'))).toEqual([]);
  });

  it('restarts when a kick arrives before the run finalizer', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/first'));
    const uploaded: string[] = [];
    class KickBeforeFinalizeDrainer extends Drainer {
      private injected = false;

      protected override loop() {
        const run = super.loop();
        if (this.injected) return run;
        this.injected = true;
        return run.then(async () => {
          await spool.add('2', bytes, meta('/second'));
          this.kick();
        });
      }
    }
    const d = new KickBeforeFinalizeDrainer(
      spool,
      { putEncrypted: async (_drive, path) => void uploaded.push(path) },
      'd',
      { log: () => undefined, minBackoffMs: 2, maxBackoffMs: 4 },
    );

    d.kick();
    await d.finish(Date.now() + 1000);

    expect(uploaded).toEqual(['/first', '/second']);
  });

  it('counts invalid/ against the cap and never deletes queued entries', async () => {
    const dir = await tempDir();
    const spool = await Spool.open(dir, { capBytes: 5 });
    await writeFile(join(dir, 'invalid', 'x.adrv'), new Uint8Array(3));
    await expect(spool.add('1', bytes, meta('/p'))).rejects.toBeInstanceOf(SpoolFullError);
    expect(await spool.usedBytes()).toBe(3);
    const roomy = await Spool.open(dir, { capBytes: 6 });
    await roomy.add('1', bytes, meta('/p'));
    await expect(roomy.add('2', bytes, meta('/q'))).rejects.toBeInstanceOf(SpoolFullError);
    expect((await names(dir)).filter((n) => n.endsWith('.json'))).toEqual(['1.json']);
  });

  it('does not delete a lock another drainer took over, and releases only its own', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    const lock = join(spool.dir, 'drain.lock');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = drainer(spool, async () => {
      // While uploading, another process replaces our lock (as if ours had been judged stale).
      await rm(lock, { recursive: true, force: true });
      await mkdir(lock);
      await writeFile(
        join(lock, 'owner'),
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: 'other' }),
      );
      release();
    });
    first.kick();
    await gate;
    await first.finish(Date.now() + 2000);
    expect(JSON.parse(await readFile(join(lock, 'owner'), 'utf8')).token).toBe('other');
  });

  it('returns at the deadline even if the upload ignores the abort signal', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    const started = Date.now();
    await drainer(spool, () => new Promise(() => {})).finish(Date.now() + 100);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await names(spool.dir)).toContain('1.json');
  });

  it('does not mutate queued files or upload more work when an ignored upload resolves late', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/first'));
    await spool.add('2', bytes, meta('/second'));
    let uploadStarted!: () => void;
    const started = new Promise<void>((resolve) => (uploadStarted = resolve));
    let finishUpload!: () => void;
    const upload = new Promise<void>((resolve) => (finishUpload = resolve));
    let calls = 0;
    const d = drainer(spool, async () => {
      calls++;
      uploadStarted();
      await upload;
    });

    d.kick();
    await started;
    await d.finish(Date.now() + 30);
    finishUpload();
    await new Promise((resolve) => setImmediate(resolve));
    d.kick();
    await d.finish(Date.now() + 1000);

    expect(calls).toBe(1);
    expect(d.uploaded).toBe(0);
    expect((await names(spool.dir)).filter((name) => /\.(json|adrv)$/u.test(name))).toEqual([
      '1.adrv',
      '1.json',
      '2.adrv',
      '2.json',
    ]);
  });

  it('makes finish terminal even when no drain is running', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    let calls = 0;
    const d = drainer(spool, async () => void calls++);

    await d.finish(Date.now() - 1);
    d.kick();
    await d.finish(Date.now() + 1000);

    expect(calls).toBe(0);
    expect((await names(spool.dir)).filter((name) => name.endsWith('.json'))).toEqual(['1.json']);
  });

  it('secures the shared parent state directory when opening a nested capture spool', async () => {
    const root = await tempDir();
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(root, 'config.json'));
    const stateRoot = `${configPath()}.state`;
    const nestedSpool = join(stateRoot, 'capture', 'drive-1');
    await Spool.open(nestedSpool);
    // Sync, backup, and account-seal share `stateRoot` with verify-only semantics;
    // it must already be private after Spool.open creates the nested spool.
    await expect(ensurePrivateStateDirectory(stateRoot)).resolves.toBeUndefined();
    if (process.platform !== 'win32') {
      expect((await stat(stateRoot)).mode & 0o777).toBe(0o700);
      expect((await stat(join(stateRoot, 'capture'))).mode & 0o777).toBe(0o700);
      expect((await stat(nestedSpool)).mode & 0o777).toBe(0o700);
    }
  });

  it('passes the abort signal to the upload', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    let seen: AbortSignal | undefined;
    await drainer(spool, async (_d, _p, _c, _w, options) => void (seen = options?.signal)).finish(
      Date.now() + 1000,
    );
    expect(seen).toBeInstanceOf(AbortSignal);
  });
});

describe('a spool left by a crash or a reboot', () => {
  it.each([
    ['retakes a lock whose pid now belongs to an unrelated live process', { refreshed: true }],
    ['leaves an old lock of a live older release, which never refreshes it', {}],
  ])('%s', async (_name, mark) => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    const lock = join(spool.dir, 'drain.lock');
    await mkdir(lock);
    const yesterday = new Date(Date.now() - 86_400_000);
    await writeFile(
      join(lock, 'owner'),
      JSON.stringify({
        pid: process.pid,
        startedAt: yesterday.getTime(),
        token: 'crashed',
        ...mark,
      }),
    );
    await utimes(lock, yesterday, yesterday);
    const uploaded: string[] = [];
    await drainer(spool, async (_d, path) => void uploaded.push(path)).finish(Date.now() + 500);
    expect(uploaded).toEqual('refreshed' in mark ? ['/p'] : []);
  });

  it('keeps the lock fresh while it drains, so a long upload is not taken over', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    const lock = join(spool.dir, 'drain.lock');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let started!: () => void;
      const uploading = new Promise<void>((resolve) => (started = resolve));
      const slow = drainer(spool, async () => {
        started();
        await gate;
      });
      slow.kick();
      await uploading;
      const old = new Date(Date.now() - 700_000);
      await utimes(lock, old, old);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () =>
        expect(Date.now() - (await stat(lock)).mtimeMs).toBeLessThan(60_000),
      );
      release();
      await slow.finish(Date.now() + 1000);
      expect(await names(spool.dir)).toEqual(['invalid']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a saved trace whose ciphertext is damaged or unreadable', () => {
  it('sets a cut-off ciphertext aside instead of uploading it as the trace', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    await truncate(join(spool.dir, '1.adrv'), 1);
    let uploads = 0;
    await drainer(spool, async () => void uploads++).finish(Date.now() + 500);
    expect(uploads).toBe(0);
    expect(await spool.invalidCount()).toBe(1);
  });

  it('keeps a trace queued when reading it fails for a passing reason', async () => {
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    // A directory in place of the file gives EISDIR, an I/O error that is not ENOENT.
    const path = join(spool.dir, '1.adrv');
    await rename(path, `${path}.saved`);
    await mkdir(path);
    const logs: string[] = [];
    await drainer(spool, async () => undefined, logs).finish(Date.now() + 500);
    expect(await spool.invalidCount()).toBe(0);
    expect((await spool.queued()).count).toBe(1);
    expect(logs.join()).toContain('EISDIR');
    await rm(path, { recursive: true });
    await rename(`${path}.saved`, path);
    let uploads = 0;
    await drainer(spool, async () => void uploads++).finish(Date.now() + 500);
    expect(uploads).toBe(1);
  });
});

describe('the drain lock', () => {
  it('never exists without its owner, which would block uploads for ten minutes', async () => {
    // A rival that finds the lock half made can move it aside; the owner file is then never
    // written and the moved-back directory blocks every drainer until it is ten minutes old.
    const spool = await Spool.open(await tempDir());
    await spool.add('1', bytes, meta('/p'));
    const lock = join(spool.dir, 'drain.lock');
    const now = Date.now.bind(Date);
    let halfMade = 0;
    // takeLock reads the clock for the owner record, so this looks at the disk at that moment.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      if (existsSync(lock) && !existsSync(join(lock, 'owner'))) halfMade++;
      return now();
    });
    let uploads = 0;
    try {
      await drainer(spool, async () => void uploads++).finish(now() + 1000);
    } finally {
      clock.mockRestore();
    }
    expect(uploads).toBe(1);
    expect(halfMade).toBe(0);
    expect(await names(spool.dir)).toEqual(['invalid']);
  });
});
