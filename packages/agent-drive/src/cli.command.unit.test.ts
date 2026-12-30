import { createRequire } from 'node:module';
import { answerKeyCheck, isKeyCheckRequest } from './test-key-check-fetch.js';
import { randomUUID, webcrypto } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptFile, generateDriveKey } from './crypto.js';
import { readConfig, writeConfig, type DriveKeySource } from './config.js';
import { encodeBundle, issueCredentials } from './credentials.js';
import { unsealDriveKey, type SealedDriveKey } from './seal.js';
import { verificationCode } from './verification.js';
import { accountKeyFingerprint } from './account-seal.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_KEY_ID = '33333333-3333-4333-8333-333333333333';
const dirs: string[] = [];
// Lets a test serve the client's pre-write drive-key check itself instead of the empty-drive stub.
let liveKeyCheck = false;
afterEach(async () => {
  liveKeyCheck = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  process.exitCode = undefined;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

type Saved = {
  keys: Record<string, string>;
  origins: Record<string, string>;
  sources?: Record<string, DriveKeySource>;
  /** `false` writes no keyBackup records — the state before any backup was made. */
  backup?: boolean;
};

/** Runs the real CLI entry point in-process against a stubbed API. */
// Emit stdin only once the CLI is listening, so the first (cold) module load cannot miss it.
function feedStdin(text: string) {
  const before = process.stdin.listenerCount('end');
  const timer = setInterval(() => {
    if (process.stdin.listenerCount('end') <= before) return;
    clearInterval(timer);
    process.stdin.emit('data', text);
    process.stdin.emit('end');
  }, 5);
}

async function cli(
  argv: string[],
  saved: Saved | null,
  respond: (path: string, init?: RequestInit, search?: string) => unknown = (path) =>
    path === 'account-key' ? { accountKey: null } : {},
  env: Record<string, string> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cmd-'));
  dirs.push(dir);
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
  vi.stubEnv('AGENT_DRIVE_API_URL', '');
  vi.stubEnv('AGENT_DRIVE_API_KEY', '');
  vi.stubEnv('AGENT_DRIVE_KEY', '');
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  // A null `saved` is a fresh CLI home: no config file at all.
  if (saved)
    await writeConfig({
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: saved.keys,
      driveKeyOrigins: saved.origins,
      ...(saved.sources ? { driveKeySources: saved.sources } : {}),
      ...(saved.backup === false
        ? {}
        : {
            keyBackup: Object.fromEntries(
              Object.keys(saved.keys).map((id) => [
                id,
                { at: '2024-01-01T00:00:00.000Z', method: 'file' as const },
              ]),
            ),
          }),
    });
  const paths: string[] = [];
  const queries: string[] = [];
  const origins: string[] = [];
  const calls: {
    path: string;
    origin: string;
    method: string;
    authorization: string | null;
    body?: string;
  }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init?: RequestInit) => {
      const parsed = new URL(String(url));
      if (!liveKeyCheck && isKeyCheckRequest(parsed))
        return answerKeyCheck(async () => new Response())(parsed);
      const api = parsed.pathname.startsWith('/api/v1/');
      const path = api ? parsed.pathname.replace('/api/v1/', '') : `storage${parsed.pathname}`;
      paths.push(path);
      queries.push(parsed.search);
      origins.push(parsed.origin);
      if (init?.body instanceof ReadableStream) {
        const reader = init.body.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      }
      calls.push({
        path,
        origin: parsed.origin,
        method: init?.method ?? 'GET',
        authorization: new Headers(init?.headers).get('authorization'),
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      });
      const response = respond(path, init, parsed.search);
      if (response instanceof Response) return response;
      const hasAccountKey =
        response !== null &&
        typeof response === 'object' &&
        ('accountKey' in response || 'keyId' in response);
      const body = path === 'account-key' && !hasAccountKey ? { accountKey: null } : response;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'agent-drive', ...argv]);
  vi.resetModules();
  const mod = (await import('./cli.js')) as { done?: Promise<void> };
  // The CLI entry point runs the command without awaiting it; `done` settles when the whole
  // command (including best-effort account sealing) has finished.
  await mod.done;
  const exitCode = process.exitCode;
  // Getters, not snapshots: best-effort account sealing can write to stderr after the first
  // output line, and tests poll these inside vi.waitFor.
  return {
    get out() {
      return out.join('');
    },
    get err() {
      return err.join('');
    },
    paths,
    queries,
    origins,
    calls,
    exitCode,
  };
}

async function accountKeyPair() {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ]);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString(
    'base64url',
  );
  return { privateKey: pair.privateKey, publicKey };
}

function sealApi(account: Awaited<ReturnType<typeof accountKeyPair>>, driveIds: string[]) {
  return (path: string) => {
    if (path === 'account-key')
      return { keyId: ACCOUNT_KEY_ID, publicKey: account.publicKey, format: 1 };
    if (path === 'drives')
      return {
        items: driveIds.map((id) => ({ id, name: id, agentOnly: false })),
        nextCursor: null,
      };
    if (path.endsWith('/account-key-slot')) return { status: 'created' };
    return {};
  };
}

async function credentialsFile(bundle: Parameters<typeof encodeBundle>[0]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-import-'));
  dirs.push(dir);
  const path = join(dir, 'credentials.bundle');
  await writeFile(path, encodeBundle(bundle));
  return path;
}

async function openedSlots(
  calls: Awaited<ReturnType<typeof cli>>['calls'],
  account: Awaited<ReturnType<typeof accountKeyPair>>,
) {
  const opened = new Map<string, string>();
  for (const call of calls.filter(
    (entry) => entry.method === 'POST' && entry.path.endsWith('/account-key-slot'),
  )) {
    const driveId = /drives\/([^/]+)\/account-key-slot$/u.exec(call.path)?.[1];
    if (!driveId || !call.body) throw new Error('The account-key slot request was incomplete.');
    const body = JSON.parse(call.body) as { keyId: string; sealed: SealedDriveKey };
    expect(body.keyId).toBe(ACCOUNT_KEY_ID);
    opened.set(
      driveId,
      await unsealDriveKey(account.privateKey, driveId, body.sealed, {
        salt: 'agent-drive-account-v1',
        label: `${ACCOUNT_KEY_ID}:${driveId}`,
      }),
    );
  }
  return opened;
}

const one: Saved = { keys: { [A]: generateDriveKey() }, origins: { [A]: 'https://x.test' } };
const version = { id: 'v1', path: '/a.md', wrappedKey: 'WRAPPED', downloadUrl: 'https://s3/x' };

describe('drive default at the command level', () => {
  it('ls uses the only drive key saved for this origin, and hides wrapped keys', async () => {
    const r = await cli(['ls'], one, (path) =>
      path === 'drives' ? { items: [], nextCursor: null } : { items: [version], nextCursor: null },
    );
    expect(r.err).toBe('');
    // paths[0] is the throttled account-seal drive listing; the ls request follows.
    expect(r.paths.some((p) => p.includes(`drives/${A}/list`))).toBe(true);
    expect(r.out).toContain('"/a.md"');
    expect(r.out).not.toContain('WRAPPED');
    expect(r.out).not.toContain('downloadUrl');
  });

  it('ls --folder/--sort send delimiter and sort and print folder rows; plain ls sends neither', async () => {
    const folder = {
      kind: 'folder',
      path: '/reports',
      items: 2,
      ciphertext_size: '12',
      created_at: 't',
    };
    const r = await cli(
      ['ls', '--folder', '/', '--sort', 'modified', '--limit', '5'],
      one,
      (path) =>
        path === 'drives'
          ? { items: [], nextCursor: null }
          : {
              items: [folder, { ...version, id: 'f1', version_id: 'v1', ciphertext_size: 1 }],
              nextCursor: null,
            },
    );
    expect(r.err).toBe('');
    // The throttled account-seal GET drives carries no query; find the ls request instead.
    const list = r.queries.find((q) => q.includes('delimiter'));
    expect(list).toContain('delimiter=%2F');
    expect(list).toContain('prefix=%2F');
    expect(list).toContain('sort=modified');
    expect(list).toContain('limit=5');
    expect(r.out).toContain('"kind":"folder"');
    expect(r.out).toContain('"items":2');
    expect(r.out).not.toContain('WRAPPED');
    const plain = await cli(['ls'], one, () => ({ items: [], nextCursor: null }));
    expect(plain.queries.every((q) => !q.includes('delimiter') && !q.includes('sort='))).toBe(true);
    const flat = await cli(['ls', '--sort', 'modified', '--prefix', '/a'], one, () => ({
      items: [],
      nextCursor: null,
    }));
    const flatList = flat.queries.find((q) => q.includes('sort='));
    expect(flatList).toContain('sort=modified');
    expect(flatList).toContain('prefix=%2Fa');
    expect(flatList).not.toContain('delimiter');
    const explicitPath = await cli(['ls', '--sort', 'path', '--prefix', '/a'], one, () => ({
      items: [],
      nextCursor: null,
    }));
    expect(explicitPath.queries.some((q) => q === '?prefix=%2Fa')).toBe(true);
    const both = await cli(['ls', '--folder', '/a', '--prefix', '/b'], one);
    expect(both.err).toContain('either --folder or --prefix');
    const bad = await cli(['ls', '--sort', 'size'], one);
    expect(bad.err).toContain('--sort must be path or modified');
    // Only the throttled account-seal traffic may have gone out — never the ls list request.
    expect(bad.paths.every((p) => !p.includes('/list'))).toBe(true);
  });

  it('versions hides wrapped keys too', async () => {
    const r = await cli(['versions', '/a.md', '--drive', A], one, () => ({
      items: [version],
      nextCursor: null,
    }));
    expect(r.out).toContain('"v1"');
    expect(r.out).not.toContain('WRAPPED');
  });

  it('lists the configured ids when there are two keys', async () => {
    const two: Saved = {
      keys: { [A]: generateDriveKey(), [B]: generateDriveKey() },
      origins: { [A]: 'https://x.test', [B]: 'https://x.test' },
    };
    const r = await cli(['ls'], two);
    expect(r.err).toContain('--drive ID is required');
    expect(r.err).toContain(A);
    expect(r.err).toContain(B);
    expect(r.paths).toEqual([]);
  });

  it('ignores a key saved for another origin', async () => {
    const r = await cli(['ls'], { keys: one.keys, origins: { [A]: 'https://other.test' } });
    expect(r.err).toContain('--drive ID is required');
    expect(r.paths).toEqual([]);
  });

  it('check keeps its own selection: a key authorized for B is checked, not the saved key for A', async () => {
    vi.stubEnv(
      `AGENT_DRIVE_KEY_${B.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`,
      generateDriveKey(),
    );
    const r = await cli(['check'], one, (path) =>
      path === 'whoami'
        ? { accountId: 'a', agentId: 'g', keyId: 'k', scopes: ['read'], driveIds: [B] }
        : { items: [], nextCursor: null },
    );
    expect(r.err).not.toContain(`drive ${A}`);
    expect(r.paths.some((p) => p.includes(`drives/${B}/`))).toBe(true);
    expect(r.paths.some((p) => p.includes(`drives/${A}/`))).toBe(false);
  });

  it('backup uses the current-origin key and ignores a foreign one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-bk-'));
    dirs.push(dir);
    await writeFile(join(dir, 'f.txt'), 'x');
    const mixed: Saved = {
      keys: { [A]: generateDriveKey(), [B]: generateDriveKey() },
      origins: { [A]: 'https://x.test', [B]: 'https://other.test' },
    };
    const r = await cli(['backup', dir, '--dry-run'], mixed);
    expect(r.err).not.toContain('--drive ID is required');
    const foreign = await cli(['backup', dir, '--dry-run'], {
      keys: { [B]: generateDriveKey() },
      origins: { [B]: 'https://other.test' },
    });
    expect(foreign.err).toContain('--drive ID is required');
  });
});

describe('sync flag validation', () => {
  it('rejects backup-only flags before any key or network lookup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-syncf-'));
    dirs.push(dir);
    await writeFile(join(dir, 'f.txt'), 'x');
    for (const flags of [['--dry-run'], ['--exclude', 'build/**'], ['--gitignore']]) {
      const r = await cli(['sync', dir, ...flags], one);
      expect(r.err).toContain(`sync does not support ${flags[0]}`);
      expect(r.err).toContain('use backup');
      // No connect() ran: no drive key lookup, no API call of any kind.
      expect(r.paths).toEqual([]);
    }
  });

  it('still syncs a folder normally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-syncok-'));
    dirs.push(dir);
    await writeFile(join(dir, 'f.txt'), 'x');
    const r = await cli(['sync', dir], one, (path, init) => {
      if (path === 'whoami')
        return {
          accountId: 'a',
          agentId: 'g',
          keyId: 'k',
          scopes: ['read', 'write'],
          driveIds: [A],
        };
      if (path === 'drives' || path.endsWith('/list')) return { items: [], nextCursor: null };
      if (path.endsWith('/put'))
        return {
          intentId: 'i1',
          uploadUrl: 'https://s3.test/x',
          ciphertextSize: (JSON.parse(String(init?.body)) as { ciphertextSize: number })
            .ciphertextSize,
        };
      if (path.endsWith('/commit')) return { version: { id: randomUUID(), path: '/f.txt' } };
      return {};
    });
    expect(r.err).toBe('');
    expect(r.out).toContain('"uploaded":1');
    expect(r.paths.some((p) => p.includes(`drives/${A}/commit`))).toBe(true);
  });
});

describe('sync interruption handling', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('maps %s to its conventional exit status after sync drains', async (signal, code) => {
    class TestSyncInterruptedError extends Error {
      constructor(readonly signalName: 'SIGINT' | 'SIGTERM') {
        super('sync interrupted');
        this.name = 'SyncInterruptedError';
      }
    }
    let observedSignal: AbortSignal | undefined;
    const syncDirectory = vi.fn(
      async (
        _client: unknown,
        _driveId: string,
        _localRoot: string,
        _prefix: string | undefined,
        options: { signal?: AbortSignal },
      ) => {
        observedSignal = options.signal;
        process.emit(signal);
        if (!options.signal?.aborted) throw new Error('CLI did not abort sync');
        throw new TestSyncInterruptedError(signal);
      },
    );
    vi.doMock('./sync.js', () => ({
      syncDirectory,
      SyncInterruptedError: TestSyncInterruptedError,
    }));
    const listenersBefore = process.listeners(signal);
    try {
      const result = await cli(['sync', '.', '--drive', A], one);
      expect(result.exitCode).toBe(code);
      expect(result.out).toBe('');
      expect(result.err).toContain(`Sync interrupted by ${signal}`);
      expect(observedSignal?.aborted).toBe(true);
      expect(process.listeners(signal)).toEqual(listenersBefore);
    } finally {
      vi.doUnmock('./sync.js');
      vi.resetModules();
    }
  });

  it('forces exit on a second termination signal', async () => {
    class TestSyncInterruptedError extends Error {
      constructor(readonly signalName: 'SIGINT' | 'SIGTERM') {
        super('sync interrupted');
        this.name = 'SyncInterruptedError';
      }
    }
    const syncDirectory = vi.fn(
      async (
        _client: unknown,
        _driveId: string,
        _localRoot: string,
        _prefix: string | undefined,
        options: { signal?: AbortSignal },
      ) => {
        process.emit('SIGINT');
        process.emit('SIGTERM');
        if (!options.signal?.aborted) throw new Error('CLI did not abort sync');
        throw new TestSyncInterruptedError('SIGINT');
      },
    );
    vi.doMock('./sync.js', () => ({
      syncDirectory,
      SyncInterruptedError: TestSyncInterruptedError,
    }));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await cli(['sync', '.', '--drive', A], one);
      expect(exit).toHaveBeenCalledWith(143);
    } finally {
      vi.doUnmock('./sync.js');
      vi.resetModules();
    }
  });
});

describe('download interruption handling', () => {
  it.each([
    ['get', (out: string) => ['get', '/f.bin', join(out, 'f.bin'), '--drive', A]],
    ['get --recursive', (out: string) => ['get', '/', out, '--recursive', '--drive', A]],
    ['pull', (out: string) => ['pull', '/', out, '--drive', A]],
  ])('removes the partial plaintext when %s is interrupted', async (_name, argv) => {
    const out = await mkdtemp(join(tmpdir(), 'agent-drive-interrupt-'));
    dirs.push(out);
    const driveKey = one.keys[A]!;
    const encrypted = await encryptFile(new Uint8Array(2 * 1024 * 1024), driveKey);
    const before = new Set(process.listeners('SIGINT'));
    let staged: string[] = [];
    let downloads = 0;
    const file = (path: string) => ({
      id: randomUUID(),
      version_id: randomUUID(),
      path,
      ciphertextSize: encrypted.ciphertext.byteLength,
      wrappedKey: encrypted.wrappedKey,
      downloadUrl: 'https://s3.test/object',
    });
    const r = await cli(argv(out), one, (path, init) => {
      if (path.endsWith('/list')) return { items: [file('/f.bin'), file('/g.bin')] };
      if (path.endsWith('/get')) return file('/f.bin');
      if (!path.startsWith('storage')) return { accountKey: null };
      downloads++;
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(encrypted.ciphertext.subarray(0, 1024 * 1024 + 100));
              return;
            }
            await vi.waitFor(async () => expect((staged = await readdir(out)).length).toBe(1));
            // Ctrl+C, delivered to the command's own handler and never to the test runner's.
            for (const handler of process.listeners('SIGINT'))
              if (!before.has(handler)) handler('SIGINT');
            controller.error(init?.signal?.reason ?? new Error('the command ignored the signal'));
          },
        }),
      );
    });
    expect(staged[0]).toMatch(/\.tmp$/u);
    expect(r.exitCode).toBe(130);
    expect(r.err).toBe('');
    expect(downloads).toBe(1);
    expect(await readdir(out)).toEqual([]);
    expect(new Set(process.listeners('SIGINT'))).toEqual(before);
  });
});

describe('binary stdin size validation', () => {
  it('rejects invalid or misplaced --size before loading a drive key or making a request', async () => {
    for (const [args, expected] of [
      [['put', '-', '/x', '--size=-1'], 'non-negative safe integer'],
      [['put', 'file.bin', '/x', '--size', '4'], 'only supported by `put -`'],
      [['whoami', '--size', '4'], 'only supported by `put -`'],
    ] as const) {
      const result = await cli([...args], one);
      expect(result.err).toContain(expected);
      expect(result.paths).toEqual([]);
    }
  });
});

describe('mount command validation', () => {
  async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>) {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { configurable: true, value: platform });
    try {
      return await run();
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  }

  const ACTUAL = '/Users/synthetic/Library/CloudStorage/AgentDrive-synthetic';

  function mockMacMount(start: () => Promise<void> = async () => {}) {
    const startMacMount = vi.fn(async (options: { requestedMountpoint: string }) => {
      await start();
      return {
        actualPath: ACTUAL,
        requestedPath: options.requestedMountpoint,
        close: vi.fn(async () => {}),
        waitForExit: vi.fn(async () => ({ code: 0, signal: null })),
      };
    });
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge: vi.fn(async () => ({
        request: vi.fn(async () => ({})),
        close: vi.fn(async () => {}),
      })),
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount: vi.fn(async () => {}),
    }));
    vi.doMock('./mount-mac.js', () => ({ startMacMount }));
    return startMacMount;
  }

  const mountIdentity = (path: string) =>
    path === 'whoami'
      ? { accountId: 'account', agentId: 'agent', keyId: 'key', scopes: ['read'], driveIds: [A] }
      : path === 'drives'
        ? { items: [{ id: A, name: 'Research' }], nextCursor: null }
        : {};

  it('requires a nonempty mountpoint on Linux before connecting to the API', async () => {
    const result = await onPlatform('linux', () => cli(['mount'], one));
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain('Usage: mount MOUNTPOINT [--drive ID] [--read-only]');
    expect(result.calls).toEqual([]);
  });

  it('mounts the only saved drive at ~/AgentDrive on macOS with no arguments', async () => {
    const startMacMount = mockMacMount();
    const result = await onPlatform('darwin', () => cli(['mount'], one, mountIdentity));
    expect(result.exitCode).toBeUndefined();
    expect(startMacMount).toHaveBeenCalledOnce();
    expect(startMacMount.mock.calls[0]![0]).toMatchObject({
      allDrives: true,
      requestedMountpoint: join(homedir(), 'AgentDrive'),
    });
    expect(result.out).toBe('Mounted 1 drive at ~/AgentDrive: Research.\n');
  });

  const two: Saved = {
    keys: { [A]: generateDriveKey(), [B]: generateDriveKey() },
    origins: { [A]: 'https://x.test', [B]: 'https://x.test' },
  };
  const twoIdentity = (path: string) =>
    path === 'whoami'
      ? { accountId: 'account', agentId: 'agent', keyId: 'key', scopes: ['read'], driveIds: [A, B] }
      : path === 'drives'
        ? {
            items: [
              { id: A, name: 'Research' },
              { id: B, name: 'free-pi Claude Code' },
            ],
            nextCursor: null,
          }
        : {};

  it('uses the supplied key for the one saved drive, never the saved key', async () => {
    const supplied = generateDriveKey();
    const startMacMount = mockMacMount();
    const { createMountBridge } = (await import('./mount.js')) as unknown as {
      createMountBridge: ReturnType<typeof vi.fn>;
    };
    const result = await onPlatform('darwin', () =>
      cli(['mount'], one, mountIdentity, { AGENT_DRIVE_KEY: supplied }),
    );
    expect(result.exitCode).toBeUndefined();
    expect(startMacMount).toHaveBeenCalledOnce();
    const [client] = createMountBridge.mock.calls[0] as [
      { options: { driveKey: (id: string) => string | undefined } },
    ];
    expect(client.options.driveKey(A)).toBe(supplied);
    expect(client.options.driveKey(A)).not.toBe(one.keys[A]);
  });

  it('refuses a supplied key when several drives have saved keys', async () => {
    const startMacMount = mockMacMount();
    const result = await onPlatform('darwin', () =>
      cli(['mount'], two, twoIdentity, { AGENT_DRIVE_KEY: generateDriveKey() }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain(
      '--key-file and AGENT_DRIVE_KEY hold the key of one drive; add --drive ID to say which drive.',
    );
    expect(startMacMount).not.toHaveBeenCalled();
  });

  it('unmounts with one sentence when the API key is revoked while mounted', async () => {
    let revoke = false;
    let refresh: (() => Promise<unknown>) | undefined;
    const startMacMount = vi.fn(
      async (options: {
        requestedMountpoint: string;
        dispatch: (r: unknown) => Promise<unknown>;
      }) => {
        refresh = () => options.dispatch({ id: 'r', op: 'list', path: '/' });
        let exited: () => void = () => {};
        const exit = new Promise<void>((resolveExit) => (exited = resolveExit));
        return {
          actualPath: ACTUAL,
          requestedPath: options.requestedMountpoint,
          refreshFinder: vi.fn(),
          close: vi.fn(async () => exited()),
          waitForExit: vi.fn(async () => {
            revoke = true;
            await refresh!();
            await exit;
            return { code: 0, signal: null };
          }),
        };
      },
    );
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge: vi.fn(async () => ({
        request: vi.fn(async () => ({})),
        close: vi.fn(async () => {}),
      })),
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount: vi.fn(async () => {}),
    }));
    vi.doMock('./mount-mac.js', () => ({ startMacMount }));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (revoke ? now + 3_600_000 : now));
    try {
      const result = await onPlatform('darwin', () =>
        cli(['mount'], one, (path) =>
          revoke && path === 'whoami'
            ? new Response(JSON.stringify({ error: 'unauthorized', message: 'API key revoked.' }), {
                status: 401,
                headers: { 'content-type': 'application/json' },
              })
            : mountIdentity(path),
        ),
      );
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain('The API key no longer has access to these drives');
    } finally {
      clock.mockRestore();
    }
  });

  it('mounts every drive with a saved key as folders of one Finder location', async () => {
    const startMacMount = mockMacMount();
    const result = await onPlatform('darwin', () => cli(['mount'], two, twoIdentity));
    expect(result.exitCode).toBeUndefined();
    expect(startMacMount).toHaveBeenCalledOnce();
    expect(startMacMount.mock.calls[0]![0]).toMatchObject({ allDrives: true });
    expect(result.out).toBe('Mounted 2 drives at ~/AgentDrive: free-pi Claude Code, Research.\n');
  });

  it('falls back to one drive per location with one sentence when Agent Drive.app is older', async () => {
    const startMacMount = mockMacMount();
    startMacMount.mockRejectedValueOnce(
      Object.assign(new Error('Agent Drive.app is too old.'), { code: 'EFINDERAPPOLD' }),
    );
    const result = await onPlatform('darwin', () => cli(['mount'], one, mountIdentity));
    expect(result.exitCode).toBeUndefined();
    expect(startMacMount).toHaveBeenCalledTimes(2);
    expect(startMacMount.mock.calls[1]![0]).toMatchObject({ driveId: A });
    expect(result.err).toBe(
      'Agent Drive.app is older than 0.4.0, so it shows each drive as its own Finder location; update the app to see every drive in one place.\n',
    );
    expect(result.out).toBe('Mounted Research at ~/AgentDrive\n');
  });

  it('asks for --drive when Agent Drive.app is older and several drives have keys', async () => {
    const startMacMount = mockMacMount();
    startMacMount.mockRejectedValueOnce(
      Object.assign(new Error('Agent Drive.app is too old.'), { code: 'EFINDERAPPOLD' }),
    );
    const result = await onPlatform('darwin', () => cli(['mount'], two, twoIdentity));
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain(
      `update the app to see every drive in one place, or add --drive with one of: ${A} (Research), ${B} (free-pi Claude Code).`,
    );
  });

  it('ends quietly with status 130 when Ctrl-C interrupts Finder setup', async () => {
    mockMacMount(async () => {
      process.emit('SIGINT');
      throw new Error('Finder helper exited before reporting its mount path (code 1)');
    });
    const result = await onPlatform('darwin', () => cli(['mount'], one, mountIdentity));
    expect(result.exitCode).toBe(130);
    expect(result.err).not.toContain('Finder helper');
    expect(result.out).toBe('');
  });

  it('opens the helper-reported Finder path, not the requested alias', async () => {
    mockMacMount();
    const revealInFinder = vi.fn(async () => {});
    vi.doMock('./mount-mac-install.js', () => ({ revealInFinder }));
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    try {
      await onPlatform('darwin', () =>
        cli(['mount', '--foreground'], one, mountIdentity, { CI: '' }),
      );
    } finally {
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      vi.doUnmock('./mount-mac-install.js');
    }
    expect(revealInFinder).toHaveBeenCalledExactlyOnceWith(ACTUAL);
  });

  it('falls back to the drive ID when the drive list stalls', async () => {
    mockMacMount();
    const started = Date.now();
    const result = await onPlatform('darwin', () =>
      cli(['mount'], one, (path, _init, search) =>
        // Only the mount's name lookup (limit=100) stalls; account sealing lists drives too.
        path === 'drives' && search?.includes('limit=100')
          ? new Response(new ReadableStream())
          : mountIdentity(path),
      ),
    );
    // Without a name the folder is named from the drive id, and renamed once the name loads.
    expect(result.out).toBe(`Mounted 1 drive at ~/AgentDrive: Drive (${A.slice(0, 4)}).\n`);
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 15_000);

  it('prints nothing once the mount is interrupted while naming the drive', async () => {
    mockMacMount();
    const result = await onPlatform('darwin', () =>
      cli(['mount'], one, (path) => {
        if (path === 'drives') process.emit('SIGINT');
        return mountIdentity(path);
      }),
    );
    expect(result.out).toBe('');
    expect(result.exitCode).toBe(130);
  });

  describe('macOS background mount', () => {
    async function inTerminal<T>(run: () => Promise<T>) {
      const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
      vi.stubEnv('CI', '');
      try {
        return await run();
      } finally {
        if (original) Object.defineProperty(process.stdout, 'isTTY', original);
        else delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    }

    function mockService(
      start: unknown = {
        state: 'mounted',
        driveName: 'Research',
        summary: 'Mounted Research at ~/AgentDrive.',
      },
      status: Record<string, unknown> = { installed: true, state: 'running', mounted: true },
    ) {
      const service = {
        MOUNT_JOB_ENV: 'AGENT_DRIVE_MOUNT_JOB',
        startMountJob: vi.fn(async () => start),
        temporaryInstallReason: vi.fn(async () => undefined as string | undefined),
        recordMountState: vi.fn(async () => {}),
        stableNodePath: vi.fn(async () => '/opt/homebrew/bin/node'),
        defaultMountJobDeps: vi.fn(() => ({})),
        mountJobStatus: vi.fn(async () => status),
        describeMountJobStatus: vi.fn(() => 'Running: Research is mounted at ~/AgentDrive.'),
        unmountJob: vi.fn(async () => 'Unmounted ~/AgentDrive.'),
        beginMountJobRun: vi.fn(async () => {}),
      };
      vi.doMock('./mount-mac-service.js', async () => ({
        ...(await vi.importActual<object>('./mount-mac-service.js')),
        ...service,
      }));
      const install = { ensureFinderHelper: vi.fn(async () => '/x'), revealInFinder: vi.fn() };
      vi.doMock('./mount-mac-install.js', () => install);
      return { service, install };
    }

    it('hands the mount to a login item and returns with one sentence', async () => {
      const startMacMount = mockMacMount();
      const { service, install } = mockService();
      const result = await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount'], one, mountIdentity)),
      );
      expect(result.exitCode).toBeUndefined();
      expect(result.out).toBe(
        'Mounted Research at ~/AgentDrive. It stays mounted after you close this terminal and at login.\n',
      );
      expect(startMacMount).not.toHaveBeenCalled();
      expect(install.ensureFinderHelper).toHaveBeenCalledOnce();
      const [spec] = service.startMountJob.mock.calls[0] as unknown as [
        { programArguments: string[]; configPath: string },
      ];
      expect(spec.programArguments.slice(0, 1)).toEqual(['/opt/homebrew/bin/node']);
      expect(spec.programArguments.slice(2)).toEqual([
        'mount',
        join(homedir(), 'AgentDrive'),
        // No --drive: the job shows every drive, including ones added later.
        '--api',
        'https://x.test',
        '--foreground',
      ]);
      expect(JSON.stringify(spec)).not.toContain('tok');
      expect(JSON.stringify(spec)).not.toContain(one.keys[A]);
    });

    it('passes the upload cap to the login item, which does not inherit the environment', async () => {
      mockMacMount();
      const { service } = mockService();
      await onPlatform('darwin', () =>
        inTerminal(() =>
          cli(['mount', '--limit-rate', '2m'], one, mountIdentity, {
            AGENT_DRIVE_LIMIT_RATE: '1m',
          }),
        ),
      );
      const [spec] = service.startMountJob.mock.calls[0] as unknown as [
        { programArguments: string[] },
      ];
      expect(spec.programArguments.slice(-3)).toEqual([
        '--limit-rate',
        String(2 * 1024 * 1024),
        '--foreground',
      ]);
    });

    it('ends quietly when Ctrl-C arrives during Finder app setup', async () => {
      mockMacMount();
      const { service, install } = mockService();
      const listeners = process.listenerCount('SIGINT');
      install.ensureFinderHelper.mockImplementationOnce(async (...args: unknown[]) => {
        const signal = args[1] as AbortSignal;
        process.emit('SIGINT');
        expect(signal.aborted).toBe(true);
        throw Object.assign(new Error('Agent Drive mount was cancelled.'), { name: 'AbortError' });
      });
      const result = await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount'], one, mountIdentity)),
      );
      expect(result.exitCode).toBe(130);
      expect(result.out).toBe('');
      expect(service.startMountJob).not.toHaveBeenCalled();
      expect(process.listenerCount('SIGINT')).toBe(listeners);
    });

    it('keeps the blocking mount with --foreground', async () => {
      const startMacMount = mockMacMount();
      const { service } = mockService();
      await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount', '--foreground'], one, mountIdentity)),
      );
      expect(startMacMount).toHaveBeenCalledOnce();
      expect(service.startMountJob).not.toHaveBeenCalled();
    });

    it('stays in the foreground with one sentence when the drive key is not saved', async () => {
      const startMacMount = mockMacMount();
      const { service } = mockService();
      const result = await onPlatform('darwin', () =>
        inTerminal(() =>
          cli(['mount', '--drive', A], { keys: {}, origins: {} }, mountIdentity, {
            AGENT_DRIVE_KEY: generateDriveKey(),
          }),
        ),
      );
      expect(result.err).toContain(
        'Running in this terminal because the API key or drive key is not saved on this Mac',
      );
      expect(service.startMountJob).not.toHaveBeenCalled();
      expect(startMacMount).toHaveBeenCalledOnce();
    });

    it('exits non-zero but leaves the job when it waits for the Finder Enable click', async () => {
      mockMacMount();
      mockService({ state: 'waiting-for-enable' });
      const result = await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount'], one, mountIdentity)),
      );
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain('Agent Drive will mount by itself once you choose Enable.');
    });

    it.each([
      [401, 0],
      [503, 1],
    ])(
      'as the background job, exits %s-status API failures with %s so launchd retries only transient errors',
      async (status, exitCode) => {
        mockMacMount();
        const { service } = mockService();
        const result = await onPlatform('darwin', () =>
          inTerminal(() =>
            cli(
              ['mount', join(homedir(), 'AgentDrive'), '--drive', A, '--foreground'],
              one,
              (path) =>
                path === 'whoami'
                  ? new Response(JSON.stringify({ error: 'nope', message: 'API key revoked.' }), {
                      status,
                      headers: { 'content-type': 'application/json' },
                    })
                  : mountIdentity(path),
              { AGENT_DRIVE_MOUNT_JOB: '1' },
            ),
          ),
        );
        expect(result.exitCode).toBe(exitCode);
        expect(service.beginMountJobRun).toHaveBeenCalledOnce();
        expect(service.startMountJob).not.toHaveBeenCalled();
      },
    );

    it('restarts the job after a network failure', async () => {
      mockMacMount();
      mockService();
      vi.stubEnv('AGENT_DRIVE_MOUNT_JOB', '1');
      const result = await onPlatform('darwin', () =>
        cli(
          ['mount', join(homedir(), 'AgentDrive'), '--drive', A, '--foreground'],
          one,
          () => {
            throw new TypeError('fetch failed');
          },
          { AGENT_DRIVE_MOUNT_JOB: '1' },
        ),
      );
      expect(result.exitCode).toBe(1);
    });

    it.each([
      [true, 0],
      [false, 1],
    ])('mount status reports mounted=%s with exit code %s', async (mounted, exitCode) => {
      const { service } = mockService(undefined, { installed: true, state: 'running', mounted });
      const text = await onPlatform('darwin', () => cli(['mount', 'status'], one));
      expect(text.exitCode ?? 0).toBe(exitCode);
      expect(text.out).toBe('Running: Research is mounted at ~/AgentDrive.\n');
      const json = await onPlatform('darwin', () => cli(['mount', 'status', '--json'], one));
      expect(JSON.parse(json.out)).toMatchObject({ mounted });
      expect(service.mountJobStatus).toHaveBeenCalled();
    });

    it('unmount stops the background mount on macOS and explains itself on Linux', async () => {
      const { service } = mockService();
      const mac = await onPlatform('darwin', () => cli(['unmount'], one));
      expect(mac.out).toBe('Unmounted ~/AgentDrive.\n');
      expect(service.unmountJob).toHaveBeenCalledWith(undefined, {});
      const linux = await onPlatform('linux', () => cli(['unmount'], one));
      expect(linux.exitCode).toBe(1);
      expect(linux.err).toContain('on Linux, stop `agent-drive mount` with Ctrl-C');
    });

    it('writes only the API origin into the login item, never a query string', async () => {
      mockMacMount();
      const { service } = mockService();
      const result = await onPlatform('darwin', () =>
        inTerminal(() =>
          cli(['mount', '--api', 'https://x.test/api?token=abc'], one, mountIdentity),
        ),
      );
      expect(result.err).toBe('');
      const [spec] = service.startMountJob.mock.calls[0] as unknown as [
        { programArguments: string[] },
      ];
      expect(spec.programArguments).toContain('https://x.test');
      expect(JSON.stringify(spec)).not.toMatch(/token/u);
    });

    it('refuses a relative mountpoint instead of installing a login item under this folder', async () => {
      mockMacMount();
      const { service } = mockService();
      const result = await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount', 'relative/drive'], one, mountIdentity)),
      );
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain('Requested mountpoint must be absolute');
      expect(service.startMountJob).not.toHaveBeenCalled();
    });

    it('runs the foreground fallback with a relative mountpoint resolved in this terminal', async () => {
      const startMacMount = mockMacMount();
      const { service } = mockService();
      service.temporaryInstallReason.mockImplementation(
        async () =>
          'Running in this terminal because the API key or drive key is not saved on this Mac; keep this terminal open.',
      );
      const result = await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount', 'relative/drive'], one, mountIdentity)),
      );
      expect(result.exitCode).toBeUndefined();
      expect(result.err).toContain('keep this terminal open');
      expect(startMacMount).toHaveBeenCalledOnce();
      expect(startMacMount.mock.calls[0]![0]).toMatchObject({
        allDrives: true,
        requestedMountpoint: resolve('relative/drive'),
      });
      expect(result.out).toContain('Mounted 1 drive at');
    });

    it('mount status on Linux prints the macOS-only message and never mounts a path called status', async () => {
      const runLinuxMount = vi.fn(async () => {});
      vi.doMock('./mount.js', () => ({
        MOUNT_MAX_READ_BYTES: 1024 * 1024,
        MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
        createMountBridge: vi.fn(),
        resolveMountHelper: () => '/synthetic/agent-drive-mount',
        runLinuxMount,
      }));
      mockService();
      const result = await onPlatform('linux', () => cli(['mount', 'status'], one, mountIdentity));
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain('only on macOS');
      expect(runLinuxMount).not.toHaveBeenCalled();
      expect(result.calls).toEqual([]);
    });

    function jobMount(exit: { code: number | null; signal: NodeJS.Signals | null }) {
      const startMacMount = vi.fn(async (options: { requestedMountpoint: string }) => ({
        actualPath: '/Users/x/Library/CloudStorage/AgentDrive-Research',
        requestedPath: options.requestedMountpoint,
        createdAlias: { dev: 1, ino: 2 },
        close: vi.fn(async () => {}),
        waitForExit: vi.fn(async () => exit),
      }));
      vi.doMock('./mount.js', () => ({
        MOUNT_MAX_READ_BYTES: 1024 * 1024,
        MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
        createMountBridge: vi.fn(async () => ({
          request: vi.fn(async () => ({})),
          close: vi.fn(async () => {}),
        })),
        resolveMountHelper: () => '/synthetic/agent-drive-mount',
        runLinuxMount: vi.fn(async () => {}),
      }));
      vi.doMock('./mount-mac.js', () => ({ startMacMount }));
      return startMacMount;
    }
    const jobArgs = ['mount', join(homedir(), 'AgentDrive'), '--drive', A, '--foreground'];

    it.each([
      [{ code: 1, signal: null }, 1],
      [{ code: null, signal: 'SIGKILL' as NodeJS.Signals }, 1],
      [{ code: 0, signal: null }, undefined],
    ])(
      'as the background job, a Finder helper exit %o after readiness exits %s so launchd restarts crashes',
      async (exit, exitCode) => {
        jobMount(exit);
        const { service } = mockService();
        const result = await onPlatform('darwin', () =>
          cli(jobArgs, one, mountIdentity, { AGENT_DRIVE_MOUNT_JOB: '1' }),
        );
        expect(result.exitCode).toBe(exitCode);
        if (exitCode) expect(result.err).toContain('The Finder helper stopped unexpectedly');
        expect(service.recordMountState).toHaveBeenCalledWith(homedir(), {
          mountpoint: join(homedir(), 'AgentDrive'),
          actualPath: '/Users/x/Library/CloudStorage/AgentDrive-Research',
          created: { dev: 1, ino: 2 },
          drives: [{ id: A, name: 'Research', path: join(homedir(), 'AgentDrive', 'Research') }],
        });
      },
    );

    it('as the background job, an occupied mountpoint stops restarts', async () => {
      const startMacMount = jobMount({ code: 0, signal: null });
      startMacMount.mockRejectedValueOnce(
        Object.assign(new Error('Requested mountpoint is already occupied'), { permanent: true }),
      );
      mockService();
      const result = await onPlatform('darwin', () =>
        cli(jobArgs, one, mountIdentity, { AGENT_DRIVE_MOUNT_JOB: '1' }),
      );
      expect(result.err).toContain('already occupied');
      expect(result.exitCode).toBe(0);
    });

    it('points a failed Finder setup at doctor, but not a credential error', async () => {
      mockMacMount();
      const { install } = mockService();
      install.ensureFinderHelper.mockRejectedValueOnce(
        new Error('Could not download Agent Drive for Finder.'),
      );
      const setup = await onPlatform('darwin', () =>
        inTerminal(() => cli(['mount'], one, mountIdentity)),
      );
      expect(setup.exitCode).toBe(1);
      expect(setup.err).toBe(
        'Could not download Agent Drive for Finder.\nRun `agent-drive doctor` to fix this.\n',
      );
      const credentials = await onPlatform('darwin', () =>
        inTerminal(() =>
          cli(['mount'], one, (path) =>
            path === 'whoami'
              ? new Response('{"error":{"code":"unauthorized","message":"Invalid API key."}}', {
                  status: 401,
                })
              : mountIdentity(path),
          ),
        ),
      );
      expect(credentials.exitCode).toBe(1);
      expect(credentials.err).not.toContain('doctor');
    });

    it('doctor prints its checklist or JSON and exits 1 on a problem', async () => {
      const report = {
        ok: false,
        checks: [{ id: 'api-key', status: 'problem', detail: 'No API key.', fix: 'Run login.' }],
      };
      const doctor = {
        defaultDoctorDeps: vi.fn(async () => ({})),
        runDoctor: vi.fn(async () => report),
        formatDoctorReport: vi.fn(() => 'problem No API key. Run login.\n'),
      };
      vi.doMock('./doctor.js', () => doctor);
      const text = await cli(['doctor'], one);
      expect(text.out).toBe('problem No API key. Run login.\n');
      expect(text.exitCode).toBe(1);
      expect(doctor.runDoctor).toHaveBeenLastCalledWith({}, { fix: true });
      const json = await cli(['doctor', '--check', '--json'], one);
      expect(JSON.parse(json.out)).toEqual(report);
      expect(doctor.runDoctor).toHaveBeenLastCalledWith({}, { fix: false });
    });

    it('doctor exits explicitly after a stalled probe and keeps that out of the JSON', async () => {
      const report = { ok: false, stalled: true, checks: [] };
      vi.doMock('./doctor.js', () => ({
        defaultDoctorDeps: vi.fn(async () => ({})),
        runDoctor: vi.fn(async () => report),
        formatDoctorReport: vi.fn(() => ''),
      }));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const json = await cli(['doctor', '--json'], one);
      expect(JSON.parse(json.out)).toEqual({ ok: false, checks: [] });
      await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    });

    it('leaves the Linux mount in the foreground even in a terminal', async () => {
      const runLinuxMount = vi.fn(async () => {});
      vi.doMock('./mount.js', () => ({
        MOUNT_MAX_READ_BYTES: 1024 * 1024,
        MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
        createMountBridge: vi.fn(),
        resolveMountHelper: () => '/synthetic/agent-drive-mount',
        runLinuxMount,
      }));
      const { service } = mockService();
      await onPlatform('linux', () =>
        inTerminal(() => cli(['mount', '/mnt/drive', '--drive', A], one, mountIdentity)),
      );
      expect(runLinuxMount).toHaveBeenCalledOnce();
      expect(service.startMountJob).not.toHaveBeenCalled();
    });
  });

  describe('Linux mount access flags', () => {
    const mountWith = async (platform: NodeJS.Platform, ...flags: string[]) => {
      const runLinuxMount = vi.fn(async (...args: unknown[]) => void args);
      vi.doMock('./mount.js', () => ({
        MOUNT_MAX_READ_BYTES: 1024 * 1024,
        MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
        createMountBridge: vi.fn(),
        resolveMountHelper: () => '/synthetic/agent-drive-mount',
        runLinuxMount,
      }));
      const result = await onPlatform(platform, () =>
        cli(['mount', '/drive', '--drive', A, ...flags], one, mountIdentity),
      );
      return { result, options: runLinuxMount.mock.calls[0]?.[3] };
    };

    it('passes them to the mount', async () => {
      const { options } = await mountWith(
        'linux',
        ...['--allow-other', '--uid', '1000', '--gid', '1001'],
        ...['--status-socket', '/run/agent-drive/status.sock'],
      );
      expect(options).toMatchObject({
        allowOther: true,
        uid: 1000,
        gid: 1001,
        statusSocket: '/run/agent-drive/status.sock',
      });
    });

    it('adds nothing when they are absent', async () => {
      const { options } = await mountWith('linux');
      expect(options).toBeDefined();
      for (const name of ['allowOther', 'uid', 'gid', 'statusSocket'])
        expect(options).not.toHaveProperty(name);
    });

    it.each([
      ['linux', ['--uid', 'agent'], '--uid must be a numeric'],
      ['linux', ['--gid', '4294967295'], '--gid must be a numeric'],
      ['linux', ['--status-socket', 'status.sock'], 'must be an absolute path'],
      ['darwin', ['--allow-other'], 'only on Linux'],
    ] as const)('refuses on %s: %j', async (platform, flags, message) => {
      const { result, options } = await mountWith(platform, ...flags);
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain(message);
      expect(options).toBeUndefined();
    });
  });

  it('lists drive IDs with names when several drive keys are saved (Linux mounts one drive)', async () => {
    mockMacMount();
    const result = await onPlatform('linux', () =>
      cli(['mount', '/mnt/drive'], two, mountIdentity),
    );
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain(
      `Several drives have keys on this machine; add --drive with one of: ${A} (Research), ${B}.`,
    );
  });

  it.each([
    {
      label: 'write-only key',
      scopes: ['write'],
      driveIds: [A],
      message: 'read access to the selected drive',
    },
    {
      label: 'key scoped to another drive',
      scopes: ['read', 'write'],
      driveIds: [B],
      message: 'not scoped to the selected drive',
    },
  ])('rejects a mount before startup for a $label', async ({ scopes, driveIds, message }) => {
    const runLinuxMount = vi.fn(async () => {});
    const createMountBridge = vi.fn(async () => ({
      request: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
    }));
    const startMacMount = vi.fn(async () => ({
      close: vi.fn(async () => {}),
      waitForExit: vi.fn(async () => ({ code: 0, signal: null })),
    }));
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge,
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount,
    }));
    vi.doMock('./mount-mac.js', () => ({ startMacMount }));

    const result = await cli(['mount', '/mnt/drive', '--drive', A], one, (path) =>
      path === 'whoami'
        ? { accountId: 'account', agentId: 'agent', keyId: 'key', scopes, driveIds }
        : {},
    );

    expect(result.exitCode).toBe(1);
    expect(result.err).toContain(message);
    expect(result.err).toContain('Use a key with read access to the selected drive.');
    expect(result.paths).toContain('whoami');
    expect(runLinuxMount).not.toHaveBeenCalled();
    expect(createMountBridge).not.toHaveBeenCalled();
    expect(startMacMount).not.toHaveBeenCalled();
  });

  it('accepts the documented null drive list for a management key that also has read access', async () => {
    const runLinuxMount = vi.fn(async () => {});
    const createMountBridge = vi.fn(async () => ({
      request: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
    }));
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge,
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount,
    }));
    vi.doMock('./mount-mac.js', () => ({
      startMacMount: vi.fn(async () => ({
        close: vi.fn(async () => {}),
        waitForExit: vi.fn(async () => ({ code: 0, signal: null })),
      })),
    }));

    const result = await cli(['mount', '/mnt/drive', '--drive', A], one, (path) =>
      path === 'whoami'
        ? {
            accountId: 'account',
            agentId: 'agent',
            keyId: 'management-key',
            scopes: ['read', 'manage'],
            driveIds: null,
          }
        : {},
    );

    expect(result.exitCode).toBeUndefined();
    if (process.platform === 'darwin') expect(createMountBridge).toHaveBeenCalledOnce();
    else expect(runLinuxMount).toHaveBeenCalledOnce();
  });

  it('does not treat a null drive list as global for a non-management key', async () => {
    const runLinuxMount = vi.fn(async () => {});
    const createMountBridge = vi.fn(async () => ({
      request: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
    }));
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge,
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount,
    }));
    vi.doMock('./mount-mac.js', () => ({
      startMacMount: vi.fn(async () => ({
        close: vi.fn(async () => {}),
        waitForExit: vi.fn(async () => ({ code: 0, signal: null })),
      })),
    }));

    const result = await cli(['mount', '/mnt/drive', '--drive', A], one, (path) =>
      path === 'whoami'
        ? {
            accountId: 'account',
            agentId: 'agent',
            keyId: 'read-key',
            scopes: ['read'],
            driveIds: null,
          }
        : {},
    );

    expect(result.exitCode).toBe(1);
    expect(result.err).toContain('mount drive permissions returned by the API are invalid');
    expect(runLinuxMount).not.toHaveBeenCalled();
    expect(createMountBridge).not.toHaveBeenCalled();
  });

  it('uses current API scopes for writable mode and lets --read-only force browse-only', async () => {
    const invocations: unknown[][] = [];
    const runLinuxMount = vi.fn(async (...args: unknown[]) => {
      invocations.push(args);
    });
    const bridgeOptions: unknown[] = [];
    const createMountBridge = vi.fn(
      async (_client: unknown, _driveId: string, options: unknown) => {
        bridgeOptions.push(options);
        return { request: vi.fn(async () => ({})), close: vi.fn(async () => {}) };
      },
    );
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge,
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount,
    }));
    vi.doMock('./mount-mac.js', () => ({
      startMacMount: vi.fn(async () => ({
        close: vi.fn(async () => {}),
        waitForExit: vi.fn(async () => ({ code: 0, signal: null })),
      })),
    }));
    const respond =
      (scopes: string[], writePaths: string[] = [], pinnedRestore = true) =>
      (path: string) =>
        path === 'whoami'
          ? {
              accountId: 'account',
              agentId: 'agent',
              keyId: 'key',
              scopes,
              writePaths,
              driveIds: [A],
            }
          : path === `drives/${A}/trash`
            ? { items: [], nextCursor: null, ...(pinnedRestore ? { pinnedRestore } : {}) }
            : {};
    try {
      const writable = await cli(
        ['mount', '/mnt/drive', '--drive', A],
        one,
        respond(['read', 'write'], ['/docs']),
      );
      const restricted = await cli(
        ['mount', '/mnt/drive', '--drive', A, '--read-only'],
        one,
        respond(['read', 'write']),
      );
      const readKey = await cli(['mount', '/mnt/drive', '--drive', A], one, respond(['read']));
      const deleteKey = await cli(
        ['mount', '/mnt/drive', '--drive', A],
        one,
        respond(['read', 'write', 'delete']),
      );
      const deleteKeyReadOnly = await cli(
        ['mount', '/mnt/drive', '--drive', A, '--read-only'],
        one,
        respond(['read', 'write', 'delete']),
      );

      // An older server without version-pinned restore leaves Finder's Trash off.
      const oldServer = await cli(
        ['mount', '/mnt/drive', '--drive', A],
        one,
        respond(['read', 'write', 'delete'], [], false),
      );
      expect(oldServer.err).toBe('');
      expect(deleteKey.err).toBe('');
      expect(deleteKeyReadOnly.err).toBe('');
      expect(writable.err).toBe('');
      expect(restricted.err).toBe('');
      expect(readKey.err).toBe('');
      expect(writable.paths.filter((path) => path === 'whoami')).toHaveLength(1);
      expect(restricted.paths.filter((path) => path === 'whoami')).toHaveLength(1);
      expect(readKey.paths.filter((path) => path === 'whoami')).toHaveLength(1);
      const options =
        process.platform === 'darwin' ? bridgeOptions : invocations.map((call) => call[3]);
      const readOnlyOps = ['capabilities', 'stat', 'list', 'read'];
      const sharedWriteOps = ['openWrite', 'write', 'truncate', 'readStaged', 'mkdir', 'rename'];
      const writableOps = [
        ...readOnlyOps,
        ...sharedWriteOps,
        ...(process.platform === 'darwin'
          ? ['finalizeWrite', 'flushStatus', 'closeWrite']
          : ['flush', 'release', 'closeWrite', 'ackWrite']),
      ];
      expect(options).toEqual([
        expect.objectContaining({
          ...(process.platform === 'darwin' ? {} : { readWrite: true }),
          capabilities: expect.objectContaining({
            readOnly: false,
            write: true,
            writePaths: ['/docs'],
            trash: false,
            ops: writableOps,
          }),
        }),
        expect.objectContaining({
          ...(process.platform === 'darwin' ? {} : { readWrite: false }),
          capabilities: expect.objectContaining({
            readOnly: true,
            write: false,
            trash: false,
            ops: readOnlyOps,
          }),
        }),
        expect.objectContaining({
          ...(process.platform === 'darwin' ? {} : { readWrite: false }),
          capabilities: expect.objectContaining({
            readOnly: true,
            write: false,
            trash: false,
            ops: readOnlyOps,
          }),
        }),
        // Finder's Trash (list + Put Back) needs a key that can delete and write; only the macOS
        // File Provider uses it.
        expect.objectContaining({
          capabilities: expect.objectContaining({
            delete: true,
            trash: process.platform === 'darwin',
            ops: [
              ...writableOps,
              'unlink',
              'rmdir',
              ...(process.platform === 'darwin' ? ['trash', 'restore'] : []),
            ],
          }),
        }),
        expect.objectContaining({
          capabilities: expect.objectContaining({
            readOnly: true,
            delete: false,
            trash: false,
            ops: readOnlyOps,
          }),
        }),
        expect.objectContaining({
          capabilities: expect.objectContaining({
            delete: true,
            trash: false,
            ops: [...writableOps, 'unlink', 'rmdir'],
          }),
        }),
      ]);
    } finally {
      vi.doUnmock('./mount.js');
      vi.doUnmock('./mount-mac.js');
      vi.resetModules();
    }
  });

  it('rejects --read-only outside mount before connecting', async () => {
    const result = await cli(['ls', '--read-only'], one);
    expect(result.err).toContain(
      '--read-only is only supported by `mount`, `grant`, `mounts add` and `connect`',
    );
    expect(result.calls).toEqual([]);
  });
});

describe('grant command read-only permission', () => {
  it('preserves read-only offers while rejecting the flag on unrelated commands', async () => {
    const devicePair = await webcrypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    );
    const publicKey = Buffer.from(
      await webcrypto.subtle.exportKey('raw', devicePair.publicKey),
    ).toString('base64url');
    const code = 'ABCD-EFGH';
    const granted = await cli(
      ['grant', code, '--read-only', '--verify', await verificationCode(publicKey)],
      one,
      (path) => {
        if (path === 'whoami')
          return {
            accountId: 'account',
            agentId: 'agent',
            keyId: 'key',
            scopes: ['read', 'write'],
            writePaths: [],
            driveIds: [A],
          };
        if (path === `device/${code}`)
          return {
            user_code: code,
            client_name: 'synthetic-agent',
            machine: null,
            created_at: 'now',
            expires_at: 'later',
            public_key: publicKey,
          };
        if (path === `device/${code}/grant`) return { status: 'offered', revision: 1 };
        return {};
      },
    );

    expect(granted.exitCode).toBeUndefined();
    expect(granted.err).toBe('');
    const request = granted.calls.find((call) => call.path === `device/${code}/grant`);
    expect(request).toBeDefined();
    expect(JSON.parse(request!.body!).scopes).toEqual(['read']);
    const unrelated = await cli(['ls', '--read-only'], one);
    expect(unrelated.err).toContain(
      '--read-only is only supported by `mount`, `grant`, `mounts add` and `connect`',
    );
    expect(unrelated.calls).toEqual([]);
  });
});

describe('pipe command guard validation', () => {
  it('rejects --token-stdin outside login before connecting or consuming put stdin', async () => {
    const input = Readable.from([Buffer.from('synthetic-api-token')]);
    const stdinIterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockReturnValue(input[Symbol.asyncIterator]());
    const result = await cli(
      ['put', '-', '/token.txt', '--drive', A, '--token-stdin'],
      one,
      (path, init) => {
        if (path.endsWith('/put'))
          return {
            intentId: 'i1',
            uploadUrl: 'https://s3.test/x',
            ciphertextSize: (JSON.parse(String(init?.body)) as { ciphertextSize: number })
              .ciphertextSize,
          };
        if (path.endsWith('/commit')) return { version: { id: 'v1', path: '/token.txt' } };
        return {};
      },
    );

    expect(result.err).toContain('--token-stdin is only supported by `login`');
    expect(result.paths).toEqual([]);
    expect(stdinIterator).not.toHaveBeenCalled();

    const whoami = await cli(['whoami', '--token-stdin'], one);
    expect(whoami.err).toContain('--token-stdin is only supported by `login`');
    expect(whoami.paths).toEqual([]);
    expect(stdinIterator).not.toHaveBeenCalled();
  });

  it('rejects --token-stdin for capture before loading the wrapped-command runner', async () => {
    const captureLoaded = vi.fn();
    vi.doMock('./capture.js', () => {
      captureLoaded();
      return { runCapture: vi.fn(async () => 0) };
    });
    try {
      const result = await cli(['capture', '--token-stdin', '--', 'echo', 'ignored'], one);
      expect(result.err).toContain('--token-stdin is only supported by `login`');
      expect(captureLoaded).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('./capture.js');
      vi.resetModules();
    }
  });

  it('prefers the --token-stdin key over AGENT_DRIVE_API_KEY', async () => {
    feedStdin('stdin-key-fixture\n');
    const result = await cli(
      ['login', '--api', 'https://x.test/api', '--token-stdin'],
      one,
      (path) => (path === 'whoami' ? { accountId: 'a', agentId: 'g', keyId: 'k' } : {}),
      { AGENT_DRIVE_API_KEY: 'env-key-fixture' },
    );
    const whoami = result.calls.find(({ path }) => path === 'whoami');
    expect(whoami?.authorization).toBe('Bearer stdin-key-fixture');
  });

  it('keeps --token-stdin available to login', async () => {
    feedStdin('login-token-fixture\n');
    const result = await cli(
      ['login', '--api', 'https://x.test/api', '--token-stdin'],
      one,
      (path) => (path === 'whoami' ? { accountId: 'a', agentId: 'g', keyId: 'k' } : {}),
    );
    expect(result.err).toContain('Your saved credentials backup has the old API key');
    expect(result.paths).toContain('whoami');
  });

  it('explains relative remote paths and the get LOCAL argument before connecting', async () => {
    const put = await cli(['put', 'local.md', 'notes.md', '--drive', A], one);
    expect(put.err).toContain('Remote paths start with /, for example /notes.md.');
    expect(put.paths).toEqual([]);
    const get = await cli(['get', 'notes.md', '--drive', A], one);
    expect(get.err).toContain('Remote paths start with /, for example /notes.md.');
    const both = await cli(['get', '/x', 'out.txt', '--output', 'o.txt', '--drive', A], one);
    expect(both.err).toContain('either as LOCAL or with --output');
    expect(both.paths).toEqual([]);
  });

  it('rejects empty and whitespace version guards before connecting', async () => {
    for (const value of ['', '   ']) {
      const put = await cli(
        ['put', '-', '/x', '--drive', A, '--size', '0', '--if-version', value],
        one,
      );
      expect(put.err).toContain('--if-version must not be empty');
      expect(put.paths).toEqual([]);

      const get = await cli(['get', '/x', '--drive', A, '--output', '-', '--version', value], one);
      expect(get.err).toContain('--version must not be empty');
      expect(get.paths).toEqual([]);
    }
  });

  it('keeps overwrite mutually exclusive with an explicit version and preserves restore versions', async () => {
    const conflict = await cli(
      ['put', '-', '/x', '--drive', A, '--size', '0', '--overwrite', '--if-version', 'v1'],
      one,
    );
    expect(conflict.err).toContain('--overwrite and --if-version are mutually exclusive');
    expect(conflict.paths).toEqual([]);

    const restored = await cli(['restore', '/x', '--drive', A, '--version', 'v1'], one, (path) => {
      if (path.endsWith('/restore')) return { version: { id: 'v2', path: '/x' } };
      return {};
    });
    const restoreCall = restored.calls.find(({ path }) => path.endsWith('/restore'));
    expect(restoreCall).toMatchObject({
      body: JSON.stringify({ path: '/x', versionId: 'v1' }),
    });
  });

  it('rejects a malformed selected drive key before spooling unknown-size stdin', async () => {
    const input = Readable.from([Buffer.from('synthetic-upload')]);
    const stdinIterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockReturnValue(input[Symbol.asyncIterator]());
    const result = await cli(['put', '-', '/x', '--drive', A], one, undefined, {
      AGENT_DRIVE_KEY: 'not-a-drive-key',
    });

    expect(result.err).toContain('Invalid drive key');
    expect(result.paths).toEqual([]);
    expect(stdinIterator).not.toHaveBeenCalled();
  });

  it('rejects a missing selected drive key before spooling unknown-size stdin', async () => {
    const input = Readable.from([Buffer.from('synthetic-upload')]);
    const stdinIterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockReturnValue(input[Symbol.asyncIterator]());
    const result = await cli(['put', '-', '/x', '--drive', A], { keys: {}, origins: {} });

    expect(result.err).toContain('Missing drive key');
    expect(result.paths).toEqual([]);
    expect(stdinIterator).not.toHaveBeenCalled();
  });

  it('validates the selected drive key before a known-size stdin upload too', async () => {
    const input = Readable.from([Buffer.from('synthetic-upload')]);
    const stdinIterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockReturnValue(input[Symbol.asyncIterator]());
    const result = await cli(['put', '-', '/x', '--drive', A, '--size', '15'], {
      keys: {},
      origins: {},
    });

    expect(result.err).toContain('Missing drive key');
    expect(result.paths).toEqual([]);
    expect(stdinIterator).not.toHaveBeenCalled();
  });

  it('rejects a bad AGENT_DRIVE_LIMIT_RATE before any request, and --limit-rate wins over it', async () => {
    const bad = await cli(['put', '-', '/x', '--drive', A, '--size', '0'], one, undefined, {
      AGENT_DRIVE_LIMIT_RATE: 'fast',
    });
    expect(bad.err).toContain('AGENT_DRIVE_LIMIT_RATE must be an upload speed');
    expect(bad.paths).toEqual([]);

    vi.spyOn(process.stdin, Symbol.asyncIterator).mockReturnValue(
      Readable.from([])[Symbol.asyncIterator](),
    );
    const flagged = await cli(
      ['put', '-', '/x', '--drive', A, '--size', '0', '--limit-rate', '2m'],
      one,
      (path, init) => {
        if (path.endsWith('/put')) {
          const { ciphertextSize } = JSON.parse(String(init?.body)) as { ciphertextSize: number };
          return { intentId: 'i', uploadUrl: 'https://s.test/u', ciphertextSize };
        }
        if (path.endsWith('/commit')) return { version: { id: 'v', path: '/x' } };
        return {};
      },
      { AGENT_DRIVE_LIMIT_RATE: 'fast' },
    );
    expect(flagged.err).not.toContain('LIMIT_RATE');
    expect(flagged.paths).toContain('storage/u');
  });
});

describe('credential origin binding at the command level', () => {
  const whoami = { accountId: 'a', agentId: 'g', keyId: 'k', scopes: ['read', 'write'] };

  it('sends no request — never the saved bearer — when env or --api selects another origin', async () => {
    const viaEnv = await cli(['whoami'], one, () => whoami, {
      AGENT_DRIVE_API_URL: 'https://other.test/api',
    });
    expect(viaEnv.err).toContain('API configuration is missing');
    expect(viaEnv.paths).toEqual([]);
    const viaFlag = await cli(['whoami', '--api', 'https://other.test/api'], one, () => whoami);
    expect(viaFlag.err).toContain('API configuration is missing');
    expect(viaFlag.paths).toEqual([]);
  });

  it('keeps the saved bearer when the selected URL stays on the saved origin', async () => {
    const r = await cli(['whoami'], one, () => ({ ...whoami, driveIds: [A] }), {
      AGENT_DRIVE_API_URL: 'https://x.test/other/path',
    });
    expect(r.err).toBe('');
    expect(r.paths.some((p) => p.includes('whoami'))).toBe(true);
  });

  it('connects to another origin only with an explicit environment key', async () => {
    const r = await cli(['whoami'], one, () => ({ ...whoami, driveIds: [] }), {
      AGENT_DRIVE_API_URL: 'https://other.test/api',
      AGENT_DRIVE_API_KEY: 'envtok',
    });
    expect(r.err).toBe('');
    expect(r.paths.some((p) => p.includes('whoami'))).toBe(true);
  });

  it('whoami reports a foreign-origin saved drive key as not held', async () => {
    const r = await cli(
      ['whoami'],
      { keys: one.keys, origins: { [A]: 'https://other.test' } },
      () => ({ ...whoami, driveIds: [A] }),
    );
    expect(r.err).toBe('');
    expect(r.out).toContain(`"${A}":false`);
  });
});

// A bundle import never replaces a different key already saved for a drive, so these sealing
// tests start with no saved key for the drive the imported bundle carries.
const noSavedKeys: Saved = { keys: {}, origins: {} };

describe('automatic sealing follows the connection saved by the command', () => {
  it('seals same-origin environment-only keys with the saved connection', async () => {
    const savedKey = generateDriveKey();
    const envKey = generateDriveKey();
    const file = await credentialsFile({
      v: 1,
      apiUrl: 'https://production.test/api',
      apiKey: 'production-token',
      driveKeys: { [A]: savedKey },
      driveKeyOrigins: { [A]: 'https://production.test' },
    });
    const environment = encodeBundle({
      v: 1,
      apiUrl: 'https://production.test/api',
      apiKey: 'bundle-token',
      driveKeys: { [B]: envKey },
      driveKeyOrigins: { [B]: 'https://production.test' },
    });
    const account = await accountKeyPair();
    const r = await cli(
      ['credentials', 'import', '--from', file],
      noSavedKeys,
      sealApi(account, [A, B]),
      {
        AGENT_DRIVE_API_URL: 'https://staging.test/api',
        AGENT_DRIVE_API_KEY: 'staging-token',
        AGENT_DRIVE_CREDENTIALS: environment,
        AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT: accountKeyFingerprint(account.publicKey),
      },
    );

    expect(r.out).toContain('imported 1 drive key');
    expect(r.exitCode).toBeUndefined();
    expect(r.calls.length).toBeGreaterThan(0);
    expect(new Set(r.calls.map((call) => call.origin))).toEqual(
      new Set(['https://production.test']),
    );
    expect(new Set(r.calls.map((call) => call.authorization))).toEqual(
      new Set(['Bearer production-token']),
    );
    const opened = await openedSlots(r.calls, account);
    expect([...opened.keys()].sort()).toEqual([A, B].sort());
    expect(opened.get(A)).toBe(savedKey);
    expect(opened.get(B)).toBe(envKey);
  }, 15_000);

  it('uses the saved key when an environment bundle has a conflicting drive ID', async () => {
    const savedKey = generateDriveKey();
    const envKey = generateDriveKey();
    const file = await credentialsFile({
      v: 1,
      apiUrl: 'https://production.test/api',
      apiKey: 'production-token',
      driveKeys: { [A]: savedKey },
      driveKeyOrigins: { [A]: 'https://production.test' },
    });
    const account = await accountKeyPair();
    const r = await cli(
      ['credentials', 'import', '--from', file],
      noSavedKeys,
      sealApi(account, [A]),
      {
        AGENT_DRIVE_CREDENTIALS: encodeBundle({
          v: 1,
          apiUrl: 'https://production.test/api',
          apiKey: 'bundle-token',
          driveKeys: { [A]: envKey },
          driveKeyOrigins: { [A]: 'https://production.test' },
        }),
        AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT: accountKeyFingerprint(account.publicKey),
      },
    );

    const opened = await openedSlots(r.calls, account);
    expect(opened.get(A)).toBe(savedKey);
    expect(opened.get(A)).not.toBe(envKey);
  }, 15_000);

  it('does not seal an environment key bound to a different origin', async () => {
    const savedKey = generateDriveKey();
    const foreignKey = generateDriveKey();
    const file = await credentialsFile({
      v: 1,
      apiUrl: 'https://production.test/api',
      apiKey: 'production-token',
      driveKeys: { [A]: savedKey },
      driveKeyOrigins: { [A]: 'https://production.test' },
    });
    const account = await accountKeyPair();
    const r = await cli(
      ['credentials', 'import', '--from', file],
      noSavedKeys,
      sealApi(account, [A, B]),
      {
        AGENT_DRIVE_CREDENTIALS: encodeBundle({
          v: 1,
          apiUrl: 'https://production.test/api',
          apiKey: 'bundle-token',
          driveKeys: { [B]: foreignKey },
          driveKeyOrigins: { [B]: 'https://foreign.test' },
        }),
        AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT: accountKeyFingerprint(account.publicKey),
      },
    );

    expect(new Set(r.calls.map((call) => call.origin)).size).toBe(1);
    expect(new Set(r.calls.map((call) => call.authorization))).toEqual(
      new Set(['Bearer production-token']),
    );
    const opened = await openedSlots(r.calls, account);
    expect([...opened.keys()]).toEqual([A]);
    expect(opened.get(A)).toBe(savedKey);
  }, 15_000);

  it('keeps a malformed environment bundle from failing a successful import', async () => {
    const savedKey = generateDriveKey();
    const file = await credentialsFile({
      v: 1,
      apiUrl: 'https://production.test/api',
      apiKey: 'production-token',
      driveKeys: { [A]: savedKey },
      driveKeyOrigins: { [A]: 'https://production.test' },
    });
    const account = await accountKeyPair();
    const r = await cli(
      ['credentials', 'import', '--from', file],
      noSavedKeys,
      sealApi(account, [A]),
      {
        AGENT_DRIVE_CREDENTIALS: 'not-a-valid-bundle',
        AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT: accountKeyFingerprint(account.publicKey),
      },
    );

    expect(r.out).toContain('imported 1 drive key');
    expect(r.exitCode).toBeUndefined();
    expect(r.err).not.toContain('AGENT_DRIVE_CREDENTIALS is not a valid credentials bundle');
    expect((await openedSlots(r.calls, account)).get(A)).toBe(savedKey);
  }, 15_000);

  it('imports and seals with the bundle API when the shell URL points elsewhere', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-import-'));
    dirs.push(dir);
    const path = join(dir, 'credentials.bundle');
    await writeFile(
      path,
      encodeBundle({
        v: 1,
        apiUrl: 'https://production.test/api',
        apiKey: 'production-token',
        driveKeys: { [A]: generateDriveKey() },
        driveKeyOrigins: { [A]: 'https://production.test' },
      }),
    );
    const r = await cli(
      ['credentials', 'import', '--from', path],
      noSavedKeys,
      (endpoint) =>
        endpoint === 'drives'
          ? { items: [{ id: A, name: 'Research', agentOnly: false }], nextCursor: null }
          : {},
      { AGENT_DRIVE_API_URL: 'https://staging.test/api' },
    );
    expect(r.err).toContain('Optional: set a passphrase in the console');
    expect(r.origins.length).toBeGreaterThan(0);
    expect(new Set(r.origins)).toEqual(new Set(['https://production.test']));
  });
});

describe('credentials issue drive default', () => {
  const sink = { isTTY: false, write: async () => {} };
  async function prepare(origins: Record<string, string>, keys: string[]) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-iss-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    vi.stubEnv('AGENT_DRIVE_KEY', '');
    await writeConfig({
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: Object.fromEntries(keys.map((id) => [id, generateDriveKey()])),
      driveKeyOrigins: origins,
    });
  }
  const createKey = vi.fn(async () => ({ id: 'k1', token: 'newtok' }));

  it('rejects when only a foreign-origin key exists', async () => {
    await prepare({ [B]: 'https://other.test' }, [B]);
    await expect(
      issueCredentials({ name: 'n', stdout: true }, sink, createKey as never),
    ).rejects.toThrow(/--drive ID is required/);
  });

  it('picks the one current-origin key beside a foreign one', async () => {
    await prepare({ [A]: 'https://x.test', [B]: 'https://other.test' }, [A, B]);
    await issueCredentials({ name: 'n', stdout: true }, sink, createKey as never);
    expect((createKey.mock.calls as unknown[][])[0]?.[2]).toEqual([A]);
  });

  it('refuses to seal an explicitly named foreign-origin drive key into the bundle', async () => {
    await prepare({ [B]: 'https://other.test' }, [B]);
    const issued = createKey.mock.calls.length;
    await expect(
      issueCredentials({ name: 'n', drive: B, stdout: true }, sink, createKey as never),
    ).rejects.toThrow(/no drive key/);
    expect(createKey.mock.calls.length).toBe(issued);
  });
});

describe('capture command', () => {
  async function capture(
    argv: string[],
    options: { saved?: Saved | 'none'; env?: Record<string, string> } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-capture-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    for (const name of [
      'AGENT_DRIVE_CREDENTIALS',
      'AGENT_DRIVE_API_URL',
      'AGENT_DRIVE_API_KEY',
      'AGENT_DRIVE_KEY',
      'ANTHROPIC_BASE_URL',
      'OPENAI_BASE_URL',
    ])
      vi.stubEnv(name, '');
    for (const [name, value] of Object.entries(options.env ?? {})) vi.stubEnv(name, value);
    const saved = options.saved ?? one;
    if (saved !== 'none')
      await writeConfig({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: saved.keys,
        driveKeyOrigins: saved.origins,
      });
    // Synthetic API: the capture path's account-key seal must never reach the real network
    // (an unreachable x.test once leaked "sealing skipped: fetch failed" into later tests).
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string) =>
        new URL(String(url)).pathname.endsWith('/account-key')
          ? Response.json({ accountKey: null })
          : Response.json({}),
      ),
    );
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'agent-drive', 'capture', ...argv]);
    process.exitCode = undefined;
    vi.resetModules();
    const mod = (await import('./cli.js')) as { done?: Promise<void> };
    // `done` covers the whole command, including the seal it started, so nothing from this
    // fixture can still be running when the next test begins.
    await mod.done;
    expect(process.exitCode).not.toBeUndefined();
    return { err: err.join(''), dir, code: process.exitCode, liveErr: err };
  }
  // Replaces only the capture seal: the child and the proxy stay real.
  function mockSeal(seal: {
    autoSealHeldKeys: (opts: { warn: (line: string) => void }) => Promise<unknown>;
    deadlineAt?: () => number;
  }) {
    vi.doMock('./account-seal.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./account-seal.js')>();
      return {
        ...actual,
        autoSealHeldKeys: seal.autoSealHeldKeys,
        sealClientWithDeadline: (...args: Parameters<typeof actual.sealClientWithDeadline>) => {
          const real = actual.sealClientWithDeadline(...args);
          return seal.deadlineAt ? { ...real, deadlineAt: seal.deadlineAt() } : real;
        },
      };
    });
  }
  const exit3 = [process.execPath, '-e', 'process.exit(3)'];

  it('waits for a seal that outlives the child and keeps the child exit code', async () => {
    mockSeal({
      // Finishes only after the child exited: the capture summary is logged after the child's
      // exit, so waiting for it makes "the seal outlives the child" deterministic.
      autoSealHeldKeys: async ({ warn }) => {
        await vi.waitFor(
          () =>
            expect(
              vi
                .mocked(process.stderr.write)
                .mock.calls.map((call) => String(call[0]))
                .join(''),
            ).toMatch(/capture: \d+ uploaded/u),
          { timeout: 4_000, interval: 10 },
        );
        warn('test seal finished after the child');
      },
    });
    try {
      const r = await capture(['--drive', A, '--', ...exit3]);
      expect(r.code).toBe(3);
      // The seal settled inside the command, so its warning is part of this command's output.
      expect(r.err).toContain('test seal finished after the child');
    } finally {
      vi.doUnmock('./account-seal.js');
    }
  });

  it('stops waiting for a hung seal at its bound and mutes its later warnings', async () => {
    let lateWarn: ((line: string) => void) | undefined;
    mockSeal({
      // The deadline has already passed, so only the 1s grace bounds the wait.
      deadlineAt: () => Date.now(),
      autoSealHeldKeys: ({ warn }) => {
        lateWarn = warn;
        return new Promise(() => undefined);
      },
    });
    try {
      const r = await capture(['--drive', A, '--', ...exit3]);
      // The nonzero child exit code still reaches process.exitCode.
      expect(r.code).toBe(3);
      expect(lateWarn).toBeDefined();
      lateWarn!('test seal warning after the command');
      expect(r.liveErr.join('')).not.toContain('test seal warning after the command');
    } finally {
      vi.doUnmock('./account-seal.js');
    }
  });
  const dumpEnv = (file: string, code = 0) => [
    process.execPath,
    '-e',
    `require('fs').writeFileSync(${JSON.stringify(file)}, JSON.stringify(process.env)); process.exit(${code})`,
  ];
  const disabled = (err: string) =>
    err.split('\n').filter((l) => l.startsWith('capture disabled:'));

  it('runs the child with both base URLs, passes its exit code, and leaves the parent env alone', async () => {
    const file = join(tmpdir(), `capture-env-${Date.now()}.json`);
    dirs.push(file);
    const r = await capture(['--drive', A, '--', ...dumpEnv(file, 3)]);
    expect(r.code).toBe(3);
    const env = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    expect(env.ANTHROPIC_BASE_URL).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/anthropic$/u,
    );
    expect(env.OPENAI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/openai\/v1$/u);
    expect(process.env.ANTHROPIC_BASE_URL).toBe('');
    expect(process.env.OPENAI_BASE_URL).toBe('');
    expect(disabled(r.err)).toEqual([]);
    expect(r.err).toMatch(/capture: 0 uploaded, 0 queued .* 0 not captured \(none\), 0 invalid/u);
  });

  it('completely unconfigured: the child still runs, with one capture disabled line', async () => {
    const file = join(tmpdir(), `capture-env-u-${Date.now()}.json`);
    dirs.push(file);
    const r = await capture(['--', ...dumpEnv(file, 0)], { saved: 'none' });
    expect(r.code).toBe(0);
    const env = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    expect(env.ANTHROPIC_BASE_URL ?? '').toBe('');
    expect(disabled(r.err).length).toBe(1);
    expect(disabled(r.err)[0]).toContain('API configuration is missing');
  });

  it('configured but no drive key: the child runs unwrapped with one capture disabled line', async () => {
    const r = await capture(['--drive', B, '--', process.execPath, '-e', 'process.exit(0)']);
    expect(r.code).toBe(0);
    expect(disabled(r.err).length).toBe(1);
    expect(disabled(r.err)[0]).toContain('no drive key');
  });

  it('does not override an existing provider setting', async () => {
    const file = join(tmpdir(), `capture-env-o-${Date.now()}.json`);
    dirs.push(file);
    const bin = await mkdtemp(join(tmpdir(), 'agent-drive-bin-'));
    dirs.push(bin);
    const argsFile = join(bin, 'args.json');
    for (const name of ['claude', 'codex']) {
      await writeFile(
        join(bin, name),
        `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({argv: process.argv.slice(2), env: process.env}));\n`,
        { mode: 0o755 },
      );
    }
    const claude = await capture(['--drive', A, '--', join(bin, 'claude'), 'hi'], {
      env: { ANTHROPIC_BASE_URL: 'http://gateway.test' },
    });
    expect(disabled(claude.err).length).toBe(1);
    expect(disabled(claude.err)[0]).toContain('ANTHROPIC_BASE_URL is already set');
    const seen = JSON.parse(await readFile(argsFile, 'utf8')) as { env: Record<string, string> };
    expect(seen.env.ANTHROPIC_BASE_URL).toBe('http://gateway.test');
    const codex = await capture(['--drive', A, '--', join(bin, 'codex'), 'exec'], {
      env: { OPENAI_BASE_URL: 'http://gateway.test' },
    });
    expect(disabled(codex.err).length).toBe(1);
    const profile = await capture(['--drive', A, '--', join(bin, 'codex'), '--profile', 'work']);
    expect(disabled(profile.err)[0]).toContain('--profile');
    expect((JSON.parse(await readFile(argsFile, 'utf8')) as { argv: string[] }).argv).toEqual([
      '--profile',
      'work',
    ]);
  });

  it('passes Codex the token through a header environment variable, not argv', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'agent-drive-bin-'));
    dirs.push(bin);
    const argsFile = join(bin, 'args.json');
    await writeFile(
      join(bin, 'codex'),
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ argv: process.argv.slice(2), env: { ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL, AGENT_DRIVE_CAPTURE_TOKEN: process.env.AGENT_DRIVE_CAPTURE_TOKEN } }));\n`,
      { mode: 0o755 },
    );
    const r = await capture(['--drive', A, '--', join(bin, 'codex'), 'exec', 'hello']);
    expect(r.code).toBe(0);
    const result = JSON.parse(await readFile(argsFile, 'utf8')) as {
      argv: string[];
      env: Record<string, string>;
    };
    const { argv, env } = result;
    expect(argv.filter((a) => a === '-c').length).toBe(7);
    expect(argv.slice(-2)).toEqual(['exec', 'hello']);
    expect(argv).toContain('model_provider="agent_drive_capture"');
    expect(argv.some((a) => /base_url="http:\/\/127\.0\.0\.1:\d+\/openai\/v1"/u.test(a))).toBe(
      true,
    );
    const secret = env.AGENT_DRIVE_CAPTURE_TOKEN;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{24}$/u);
    expect(env.OPENAI_BASE_URL).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:\\d+/${secret}/openai/v1$`, 'u'),
    );
    expect(env.ANTHROPIC_BASE_URL).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:\\d+/${secret}/anthropic$`, 'u'),
    );
    expect(JSON.stringify(argv)).not.toContain(secret);
    expect(r.err).not.toContain(secret);
    expect(argv).toContain(
      'model_providers.agent_drive_capture.env_http_headers={"x-agent-drive-capture-token"="AGENT_DRIVE_CAPTURE_TOKEN"}',
    );
  });

  it('rejects a missing -- and an invalid --agent without running anything', async () => {
    const noSeparator = await capture(['--drive', A, 'echo']);
    expect(noSeparator.code).toBe(1);
    expect(noSeparator.err).toContain('Usage: capture');
    const bad = await capture(['--agent', 'Bad Name', '--', process.execPath, '-e', '0']);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('--agent');
  });

  it('does not print a codex override value', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'agent-drive-bin-'));
    dirs.push(bin);
    await writeFile(join(bin, 'codex'), `#!${process.execPath}\n`, { mode: 0o755 });
    const r = await capture([
      '--drive',
      A,
      '--',
      join(bin, 'codex'),
      '-c',
      'model_providers.foo.experimental_bearer_token="SECRET-VALUE"',
    ]);
    expect(disabled(r.err).length).toBe(1);
    expect(r.err).not.toContain('SECRET-VALUE');
    expect(disabled(r.err)[0]).toContain('model_providers.foo.experimental_bearer_token');
  });

  it('runs the child when --help comes after --', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-help-'));
    dirs.push(dir);
    const marker = join(dir, 'ran.json');
    const script = join(dir, 'child.js');
    await writeFile(
      script,
      `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2))); process.exit(5);`,
    );
    const r = await capture(['--drive', A, '--', process.execPath, script, '--help']);
    expect(r.code).toBe(5);
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual(['--help']);
  });
});

describe('version', () => {
  const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
  it('prints the package version for --version and version', async () => {
    const flag = await cli(['--version'], one);
    expect(flag.out).toBe(`${version}\n`);
    expect(flag.err).toBe('');
    expect(flag.calls).toHaveLength(0);
    const command = await cli(['version'], one);
    expect(command.out).toBe(`${version}\n`);
    expect(command.err).toBe('');
    expect(command.calls).toHaveLength(0);
  });
});

describe('CLI startup import isolation', () => {
  it('loads the MCP module only for mcp, not version or get commands', async () => {
    const loadMcp = vi.fn();
    const runMcp = vi.fn(async () => {});
    vi.doMock('./mcp.js', () => {
      loadMcp();
      return { runMcp };
    });
    vi.doMock('./capture.js', () => {
      throw new Error('capture module was loaded outside the capture command');
    });
    vi.doMock('./mount.js', () => {
      throw new Error('mount module was loaded outside the mount command');
    });

    try {
      const version = await cli(['--version'], one);
      const { version: expectedVersion } = createRequire(import.meta.url)('../package.json') as {
        version: string;
      };
      expect(version.out.trim()).toBe(expectedVersion);
      expect(version.exitCode).toBeUndefined();
      expect(loadMcp).not.toHaveBeenCalled();

      const get = await cli(['get', '/x', '--drive', A, '--output', '-'], one);
      expect(get.exitCode).toBe(1);
      expect(get.err).not.toContain('capture module was loaded');
      expect(loadMcp).not.toHaveBeenCalled();

      process.exitCode = undefined;
      await cli(['mcp'], one);
      expect(loadMcp).toHaveBeenCalledTimes(1);
      expect(runMcp).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('./mcp.js');
      vi.doUnmock('./capture.js');
      vi.doUnmock('./mount.js');
      vi.resetModules();
    }
  });
});

describe('jobs CLI', () => {
  it('lists the explicit init, submit, and worker commands in help', async () => {
    const r = await cli(['help'], one);
    expect(r.out).toContain('jobs init [--drive ID]');
    expect(r.out).toContain('jobs submit ID [--drive ID]');
    expect(r.out).toContain('jobs work [--drive ID] [--once] -- COMMAND [ARGS...]');
  });

  it('rejects malformed modes and ignored options before connecting', async () => {
    const invalidCases: [string[], string][] = [
      [['jobs', 'work', '--once'], 'Usage: jobs work'],
      [['jobs', 'work', '--force', '--', 'true'], 'Unsupported jobs option'],
      [['jobs', 'init', '--force'], 'Unsupported jobs option'],
      [['jobs', 'submit', '../invalid'], 'Usage: jobs submit'],
      [['version', '--once'], '--once is only supported by `jobs work`'],
    ];
    for (const [argv, message] of invalidCases) {
      const r = await cli(argv, one);
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain(message);
      expect(r.paths).toEqual([]);
      process.exitCode = undefined;
    }
  });

  it('treats --once after the -- terminator as a positional, not the jobs flag', async () => {
    // A local file literally named --once must reach `put` as a filename.
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-once-'));
    dirs.push(dir);
    await writeFile(join(dir, '--once'), 'x');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const r = await cli(['put', '--', '--once', '/x.md', '--drive', A], one, (path, init) => {
        if (path.endsWith('/put'))
          return {
            intentId: 'i1',
            uploadUrl: 'https://s3.test/x',
            ciphertextSize: (JSON.parse(String(init?.body)) as { ciphertextSize: number })
              .ciphertextSize,
          };
        if (path.endsWith('/commit')) return { version: { id: randomUUID(), path: '/x.md' } };
        return {};
      });
      expect(r.err).toBe('');
      expect(r.paths.some((p) => p.includes(`drives/${A}/commit`))).toBe(true);
    } finally {
      process.chdir(cwd);
    }

    // A drive path of the same name reaches `mv` as a positional too.
    const move = await cli(['mv', '--', '--once', '/b.md', '--drive', A], one, (path) =>
      path.endsWith('/move') ? { id: 'f1', path: '/b.md' } : {},
    );
    expect(move.err).toBe('');
    const rename = move.calls.find((call) => call.path.endsWith('/move'));
    expect(JSON.parse(rename?.body ?? '{}')).toMatchObject({ path: '--once' });
  });

  it('dispatches init, submit, and one local worker with the parsed command and lifecycle options', async () => {
    const initJobs = vi.fn(async () => ({ path: '/jobs/README.md', created: true }));
    const submitJob = vi.fn(async () => ({ id: 'monthly-close', state: 'submitted' }));
    const runJobs = vi.fn(async (...args: unknown[]) => {
      const options = args[3] as { once: boolean; signal: AbortSignal };
      process.emit('SIGTERM');
      expect(options.signal.aborted).toBe(true);
    });
    const makeJobHandler = vi.fn((command: string[]) => ({ command }));
    vi.doMock('./jobs.js', () => ({ initJobs, submitJob, runJobs }));
    vi.doMock('./job-command.js', () => ({ makeJobHandler }));
    const respond = (path: string) => (path === 'account-key' ? { accountKey: null } : {});
    try {
      const init = await cli(['jobs', 'init', '--drive', A], one, respond);
      expect(init.exitCode).toBeUndefined();
      expect(initJobs).toHaveBeenCalledWith(expect.anything(), A);
      expect(init.out).toContain('/jobs/README.md');

      const submit = await cli(['jobs', 'submit', 'monthly-close', '--drive', A], one, respond);
      expect(submit.exitCode).toBeUndefined();
      expect(submitJob).toHaveBeenCalledWith(expect.anything(), A, 'monthly-close');

      const cliHelp = await cli(['jobs', 'work', '--help'], one, respond);
      expect(cliHelp.out).toContain('jobs work [--drive ID] [--once] -- COMMAND [ARGS...]');
      expect(cliHelp.paths).toEqual([]);

      const signalListeners = process.listenerCount('SIGINT');
      const termListeners = process.listenerCount('SIGTERM');
      const work = await cli(
        ['jobs', 'work', '--drive', A, '--once', '--', process.execPath, 'worker.js', '--review'],
        one,
        respond,
      );
      expect(work.exitCode).toBe(143);
      expect(makeJobHandler).toHaveBeenCalledWith([process.execPath, 'worker.js', '--review']);
      expect(runJobs).toHaveBeenCalledWith(
        expect.anything(),
        A,
        { command: [process.execPath, 'worker.js', '--review'] },
        { once: true, signal: expect.any(AbortSignal) },
      );
      expect(process.listenerCount('SIGINT')).toBe(signalListeners);
      expect(process.listenerCount('SIGTERM')).toBe(termListeners);

      process.exitCode = undefined;
      const forwarded = await cli(
        [
          'jobs',
          'work',
          '--drive',
          A,
          '--',
          process.execPath,
          'worker.js',
          '--help',
          '--once',
          '--version',
        ],
        one,
        respond,
      );
      expect(forwarded.exitCode).toBe(143);
      const childArgs = [process.execPath, 'worker.js', '--help', '--once', '--version'];
      expect(makeJobHandler).toHaveBeenLastCalledWith(childArgs);
      expect(runJobs.mock.calls.at(-1)?.[3]).toEqual({
        once: false,
        signal: expect.any(AbortSignal),
      });
    } finally {
      vi.doUnmock('./jobs.js');
      vi.doUnmock('./job-command.js');
      vi.resetModules();
    }
  });

  it('submits with metadata and a guarded rename when the CLI has no local drive key', async () => {
    const noDriveKey: Saved = { keys: {}, origins: {} };
    const draftPath = '/jobs/monthly-close/request.md';
    const submittedPath = '/jobs/monthly-close/submitted.md';
    const metadata = {
      id: 'draft-version-1',
      path: draftPath,
      ciphertextSize: 42,
      wrappedKey: 'not-used-by-submit',
      agentId: 'agent-1',
      machineId: null,
      userId: null,
      tags: [],
      description: null,
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    const r = await cli(
      ['jobs', 'submit', 'monthly-close', '--drive', A],
      noDriveKey,
      (path, init, search = '') => {
        if (path === `drives/${A}/get`) {
          const target = new URLSearchParams(search).get('path');
          if (
            target === submittedPath ||
            target === '/jobs/.agent-drive/claims/monthly-close.json' ||
            target === '/jobs/monthly-close/status.json'
          )
            return Response.json(
              { error: { code: 'not_found', message: 'File not found.' } },
              { status: 404 },
            );
          if (target === draftPath) {
            expect(search).toContain('metadataOnly=1');
            return metadata;
          }
          throw new Error(`Unexpected metadata lookup in jobs submit test: ${target}`);
        }
        if (path === `drives/${A}/rename`) {
          expect(init?.method).toBe('POST');
          const body = JSON.parse(String(init?.body ?? '{}'));
          expect(body).toMatchObject({
            path: draftPath,
            destinationPath: submittedPath,
            ifSourceVersionId: metadata.id,
            ifDestinationVersionId: null,
          });
          expect(body.operationId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
          );
          return { id: 'file-1', path: submittedPath, versionId: 'submitted-version-1' };
        }
        if (path === 'account-key') return { accountKey: null };
        throw new Error(`Unexpected API call in jobs submit test: ${path}`);
      },
    );

    expect(r.exitCode).toBeUndefined();
    expect(r.err).toBe('');
    const metadataQueries = r.queries.filter((query) => query.includes('metadataOnly=1'));
    expect(metadataQueries.length).toBeGreaterThan(0);
    expect(metadataQueries).toHaveLength(
      r.paths.filter((path) => path === `drives/${A}/get`).length,
    );
    const rename = r.calls.find((call) => call.path === `drives/${A}/rename`);
    expect(rename?.method).toBe('POST');
    expect(rename?.authorization).toBe('Bearer tok');
    expect(JSON.parse(rename?.body ?? '{}')).toMatchObject({
      path: draftPath,
      destinationPath: submittedPath,
      ifSourceVersionId: 'draft-version-1',
      ifDestinationVersionId: null,
    });
    expect(JSON.parse(rename?.body ?? '{}').operationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
    );
    expect(r.calls.filter((call) => call.path === `drives/${A}/rename`)).toHaveLength(1);
    const metadataPaths = r.paths
      .map((path, index) =>
        path === `drives/${A}/get` ? new URLSearchParams(r.queries[index]).get('path') : null,
      )
      .filter((path): path is string => path !== null);
    expect(metadataPaths).toEqual([
      submittedPath,
      '/jobs/.agent-drive/claims/monthly-close.json',
      '/jobs/monthly-close/status.json',
      draftPath,
    ]);
  });
});

describe('put folder link', () => {
  const responder = (savedPath: string) => (path: string, init?: RequestInit) => {
    if (path.endsWith('/put'))
      return {
        intentId: 'i1',
        uploadUrl: 'https://s3.test/x',
        ciphertextSize: (JSON.parse(String(init?.body)) as { ciphertextSize: number })
          .ciphertextSize,
      };
    if (path.endsWith('/commit')) return { version: { id: 'v1', path: savedPath } };
    return {};
  };

  it('prints the private console folder link after a file upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-putlink-'));
    dirs.push(dir);
    const local = join(dir, 'final.mp4');
    await writeFile(local, 'frames');
    const r = await cli(
      ['put', local, '/outputs/launch/video final.mp4', '--drive', A],
      one,
      responder('/outputs/launch/video final.mp4'),
    );
    expect(r.err).toBe('');
    const out = JSON.parse(r.out) as Record<string, unknown>;
    expect(out.id).toBe('v1');
    expect(out.path).toBe('/outputs/launch/video final.mp4');
    expect(out.folderUrl).toBe(`https://x.test/console?drive=${A}&path=%2Foutputs%2Flaunch`);
    expect(String(out.folderUrl)).not.toContain('@');
    expect(r.out).not.toContain('tok');
    expect(r.out).not.toContain('WRAPPED');
  });

  it('uses the returned canonical path and links the drive root after a stdin upload', async () => {
    const input = Readable.from([Buffer.from('x')]);
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockReturnValue(input[Symbol.asyncIterator]());
    const r = await cli(['put', '-', '/draft.md', '--drive', A], one, responder('/final notes.md'));
    expect(r.err).toBe('');
    const out = JSON.parse(r.out) as Record<string, unknown>;
    expect(out.folderUrl).toBe(`https://x.test/console?drive=${A}&path=%2F`);
  });

  it('prints no link and keeps the failure when the upload cannot commit', async () => {
    const input = Readable.from([Buffer.from('x')]);
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockReturnValue(input[Symbol.asyncIterator]());
    const r = await cli(['put', '-', '/x.md', '--drive', A], one, (path, init) => {
      if (path.endsWith('/put'))
        return {
          intentId: 'i1',
          uploadUrl: 'https://s3.test/x',
          ciphertextSize: (JSON.parse(String(init?.body)) as { ciphertextSize: number })
            .ciphertextSize,
        };
      if (path.endsWith('/commit'))
        return new Response(JSON.stringify({ error: { code: 'conflict', message: 'changed' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      return {};
    });
    expect(r.exitCode).toBe(1);
    expect(r.out).not.toContain('folderUrl');
  });
});

describe('credentials import of a recovery file', () => {
  const recoveryFile = async (driveId: string, key: string) => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-recovery-'));
    dirs.push(dir);
    const path = join(dir, `agent-drive-${driveId}.key.json`);
    await writeFile(path, JSON.stringify({ format: 'agent-drive-key-v1', driveId, key }, null, 2));
    return path;
  };

  it('saves the key into a fresh CLI home and names login as the one next step', async () => {
    const key = generateDriveKey();
    const file = await recoveryFile(A, key);
    const r = await cli(['credentials', 'import', '--from', file], null);
    expect(r.exitCode).toBeUndefined();
    expect(r.out).toContain(
      `Saved the drive key for drive ${A}. Next: run \`agent-drive login\` to connect this machine to your account.`,
    );
    expect(r.out + r.err).not.toContain(key);
    const saved = await readConfig();
    expect(saved.driveKeys?.[A]).toBe(key);
    expect(saved.driveKeySources?.[A]).toBe('recovery-file');
    expect(saved.keyBackup?.[A]?.method).toBe('file');
    expect(saved.apiKey).toBeUndefined();
  });

  it('reads the recovery file from stdin when --from is omitted', async () => {
    const key = generateDriveKey();
    feedStdin(JSON.stringify({ format: 'agent-drive-key-v1', driveId: A, key }));
    const r = await cli(['credentials', 'import'], null);
    expect(r.exitCode).toBeUndefined();
    expect(r.out).toContain(`Saved the drive key for drive ${A}`);
    expect((await readConfig()).driveKeys?.[A]).toBe(key);
  });

  it('rejects input that is neither a recovery file nor a credentials bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-import-'));
    dirs.push(dir);
    const file = join(dir, 'credentials.txt');
    await writeFile(file, '{"format":"other"}');
    const r = await cli(['credentials', 'import', '--from', file], null);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(
      'Not a recovery file (agent-drive-….key.json) or credentials bundle (adcred1.…).',
    );
  });

  it('warns plainly when the saved account cannot see the imported drive', async () => {
    const key = generateDriveKey();
    const file = await recoveryFile(B, key);
    const r = await cli(['credentials', 'import', '--from', file], one, (path) =>
      path === 'whoami'
        ? { accountId: 'a', agentId: 'g', keyId: 'k', scopes: ['read'], driveIds: [A] }
        : {},
    );
    expect(r.out).toContain(`Saved the drive key for drive ${B}`);
    expect(r.err).toContain(`the API key on this machine has no access to drive ${B}`);
    expect(r.out + r.err).not.toContain(key);
  });

  it('refuses to replace a different saved key for the same drive', async () => {
    const saved = generateDriveKey();
    const other = generateDriveKey();
    const file = await recoveryFile(A, other);
    const r = await cli(['credentials', 'import', '--from', file], {
      keys: { [A]: saved },
      origins: { [A]: 'https://x.test' },
    });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(
      `This machine already has a different key for drive ${A}. Nothing was changed.`,
    );
    expect(r.out + r.err).not.toContain(other);
    expect((await readConfig()).driveKeys?.[A]).toBe(saved);
  });

  it('stays silent when the account holds the imported drive', async () => {
    const file = await recoveryFile(B, generateDriveKey());
    const r = await cli(['credentials', 'import', '--from', file], one, (path) =>
      path === 'whoami'
        ? { accountId: 'a', agentId: 'g', keyId: 'k', scopes: ['read'], driveIds: [A, B] }
        : {},
    );
    expect(r.out).toContain(`Saved the drive key for drive ${B}`);
    expect(r.err).not.toContain('no access to drive');
  });
});

describe('credentials export --recovery-file', () => {
  it('writes only that drive key as a 0600 console recovery file and never prints it', async () => {
    const key = generateDriveKey();
    const other = generateDriveKey();
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-recovery-out-'));
    dirs.push(dir);
    const path = join(dir, `agent-drive-${A}.key.json`);
    const r = await cli(['credentials', 'export', '--drive', A, '--recovery-file', path], {
      keys: { [A]: key, [B]: other },
      origins: { [A]: 'https://x.test', [B]: 'https://x.test' },
      backup: false,
    });
    expect(r.exitCode).toBeUndefined();
    expect(r.out).toContain(
      `Wrote the recovery file for drive ${A} to ${path}. Give it to the person who needs it; they choose it in the console's Load key dialog.`,
    );
    expect(r.out + r.err).not.toContain(key);
    const text = await readFile(path, 'utf8');
    expect(JSON.parse(text)).toEqual({ format: 'agent-drive-key-v1', driveId: A, key });
    expect(text).not.toContain(other);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readConfig()).keyBackup?.[A]).toBeUndefined();
    const again = await cli(['credentials', 'export', '--drive', A, '--recovery-file', path], {
      keys: { [A]: key },
      origins: { [A]: 'https://x.test' },
    });
    expect(again.exitCode).toBe(1);
    expect(again.err).toContain('already exists');
  });

  it('fails without a key for the drive or without its parent folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-recovery-out-'));
    dirs.push(dir);
    const noKey = await cli(
      ['credentials', 'export', '--drive', B, '--recovery-file', join(dir, 'a.json')],
      { keys: { [A]: generateDriveKey() }, origins: { [A]: 'https://x.test' } },
    );
    expect(noKey.err).toContain(`This machine has no saved key for drive ${B}.`);
    const noParent = await cli(
      ['credentials', 'export', '--drive', A, '--recovery-file', join(dir, 'missing', 'a.json')],
      { keys: { [A]: generateDriveKey() }, origins: { [A]: 'https://x.test' } },
    );
    expect(noParent.err).toContain('its parent folder does not exist');
  });

  it('rejects --drive without --recovery-file', async () => {
    const r = await cli(['credentials', 'export', '--drive', A], {
      keys: { [A]: generateDriveKey() },
      origins: { [A]: 'https://x.test' },
    });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(
      '--drive only works with --recovery-file or --to clipboard. To back up all credentials, run the command without --drive.',
    );
  });
});

describe('check backup gate', () => {
  const whoami =
    (driveIds: string[] | null, scopes = ['read']) =>
    (path: string) =>
      path === 'whoami'
        ? { accountId: 'a', agentId: 'g', keyId: 'k', scopes, driveIds }
        : { items: [], nextCursor: null };

  it.each([undefined, 'generated' as DriveKeySource])(
    'fails with exactly one next step for a locally generated unbacked key (source=%s)',
    async (source) => {
      const r = await cli(
        ['check'],
        {
          keys: { [A]: generateDriveKey() },
          origins: { [A]: 'https://x.test' },
          backup: false,
          ...(source ? { sources: { [A]: source } } : {}),
        },
        whoami([A]),
      );
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain(`drive key not backed up: ${A}`);
      expect(r.err).toContain(
        'run `agent-drive credentials export --to <a file outside the sandbox>`',
      );
      expect(r.err).not.toMatch(/--to clipboard|--stdout|--to 1password/u);
    },
  );

  it.each([
    ['recovery-file' as DriveKeySource, 'a recovery file'],
    ['bundle' as DriveKeySource, 'a credentials bundle'],
    ['grant' as DriveKeySource, 'the approval (another agent or the browser sent it)'],
  ])('passes the backup gate for a key that came from %s, and notes it', async (source, label) => {
    const r = await cli(
      ['check'],
      {
        keys: { [A]: generateDriveKey() },
        origins: { [A]: 'https://x.test' },
        backup: false,
        sources: { [A]: source },
      },
      whoami([A]),
    );
    expect(r.err).toContain(
      `The key for drive ${A} came from ${label}. Keep that copy; it is this key's backup.`,
    );
    expect(r.err).not.toContain('not backed up');
    // The gate passed; the read-only check then found nothing to decrypt.
    expect(r.err).toContain('check not verified');
  });

  it('passes the backup gate for a key supplied by AGENT_DRIVE_KEY, and notes it', async () => {
    const r = await cli(['check'], { keys: {}, origins: {}, backup: false }, whoami([A]), {
      AGENT_DRIVE_KEY: generateDriveKey(),
    });
    expect(r.err).toContain(
      `The key for drive ${A} came from the AGENT_DRIVE_KEY environment variable. Keep that copy; it is this key's backup.`,
    );
    expect(r.err).not.toContain('not backed up');
  });
});

describe('credentials status and help', () => {
  it('status reports where an imported key came from', async () => {
    const r = await cli(['credentials', 'status'], {
      keys: { [A]: generateDriveKey() },
      origins: { [A]: 'https://x.test' },
      backup: false,
      sources: { [A]: 'recovery-file' },
    });
    const parsed = JSON.parse(r.out) as { drives: Record<string, Record<string, unknown>> };
    expect(parsed.drives[A]).toEqual({ backedUp: true, keyFrom: 'a recovery file' });
  });

  it('status never reports an all-invalid backup record as backed up', async () => {
    const made = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const imported = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-status-'));
    dirs.push(dir);
    const path = join(dir, 'config.json');
    // Written raw: every backup record (including a case alias) is invalid. The generated key
    // has no backup; the bundle key keeps its explicit provenance.
    await writeFile(
      path,
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [made]: generateDriveKey(), [imported]: generateDriveKey() },
        driveKeyOrigins: { [made]: 'https://x.test', [imported]: 'https://x.test' },
        driveKeySources: { [made]: 'generated', [imported]: 'bundle' },
        driveKeyOriginsComplete: true,
        keyBackup: {
          [made]: { at: 'now', method: 'file' },
          [made.toUpperCase()]: { at: '2024-01-01T00:00:00.000Z', method: 'smoke-signal' },
          [imported]: { method: 'file' },
        },
      }),
    );
    const r = await cli(['credentials', 'status'], null, undefined, { AGENT_DRIVE_CONFIG: path });
    const parsed = JSON.parse(r.out) as { drives: Record<string, Record<string, unknown>> };
    expect(parsed.drives[made]).toEqual({ backedUp: false });
    expect(parsed.drives[imported]).toEqual({ backedUp: true, keyFrom: 'a credentials bundle' });
  });

  it('help names AGENT_DRIVE_KEY and the recovery file import accepts', async () => {
    const r = await cli(['--help'], null);
    expect(r.out).toContain('AGENT_DRIVE_KEY');
    expect(r.out).toContain('agent-drive-<id>.key.json');
  });
});

describe('offline folders', () => {
  async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>) {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { configurable: true, value: platform });
    try {
      return await run();
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  }

  async function sharedConfig() {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-offline-cmd-'));
    dirs.push(dir);
    return { AGENT_DRIVE_CONFIG: join(dir, 'config.json') };
  }

  it('adds, lists and removes offline paths locally, idempotently, without contacting the API', async () => {
    const env = await sharedConfig();
    const linux = (argv: string[]) => onPlatform('linux', () => cli(argv, one, undefined, env));

    const added = await linux(['offline', 'add', '/Projects/']);
    expect(added.err).toBe('');
    expect(added.exitCode).toBeUndefined();
    expect(added.out).toBe(
      'Saved: /Projects will be kept downloaded when this drive is mounted in Finder on a Mac.\n',
    );
    expect(added.calls).toEqual([]);
    expect((await readConfig()).offlinePaths).toEqual({ 'https://x.test': { [A]: ['/Projects'] } });

    const again = await linux(['offline', 'add', '/Projects']);
    expect(again.out).toBe('/Projects is already saved to be kept downloaded.\n');

    await linux(['offline', 'add', '/Notes/today.md', '--drive', A]);
    expect((await linux(['offline', 'list'])).out).toBe('/Notes/today.md\n/Projects\n');
    expect((await linux(['offline', 'list', '--json'])).out).toBe(
      `${JSON.stringify({ driveId: A, paths: ['/Notes/today.md', '/Projects'] })}\n`,
    );

    const removed = await linux(['offline', 'remove', '/Projects', '--json']);
    expect(JSON.parse(removed.out)).toEqual({
      driveId: A,
      changed: true,
      paths: ['/Notes/today.md'],
      finder: 'not-mac',
    });
    expect((await linux(['offline', 'remove', '/Projects'])).out).toBe(
      '/Projects was not an offline folder.\n',
    );
    expect(
      (await linux(['offline', 'list', '--api', 'https://other.test', '--drive', A])).out,
    ).toBe('');
  });

  it('rejects bad paths, extra arguments and unknown subcommands before any request', async () => {
    for (const [argv, expected] of [
      [['offline', 'add', 'Projects'], 'start with /'],
      [['offline', 'add', '/a/../b'], '..'],
      [['offline', 'add'], 'Usage: offline add PATH'],
      [['offline', 'list', '/x'], 'Usage: offline add PATH'],
      [['offline', 'pin', '/x'], 'Usage: offline add PATH'],
      [['offline', 'add', '/x', '--read-only'], 'Unsupported offline option: --read-only'],
    ] as const) {
      const result = await onPlatform('linux', () => cli([...argv], one));
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain(expected);
      expect(result.calls).toEqual([]);
    }
  });

  it('signals only a capable verified app serving the same drive, API origin and config', async () => {
    const env = await sharedConfig();
    const HELPER = '/Applications/Agent Drive.app/Contents/MacOS/AgentDriveFinder';
    const exec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const app = { app: '/Applications/Agent Drive.app', helper: HELPER, version: '0.4.0' };
    const findFinderApp = vi.fn(async (): Promise<unknown> => app);
    vi.doMock('./mount-mac-install.js', async () => ({
      ...(await vi.importActual<object>('./mount-mac-install.js')),
      defaultFinderSetupDeps: () => ({ exec }),
      findFinderApp,
    }));
    // The one-location mount lists its drives; there is no single driveId.
    const running = {
      installed: true,
      state: 'running',
      mounted: true,
      drives: [{ id: A, name: 'Research', path: '/Users/x/AgentDrive/Research' }],
      apiOrigin: 'https://x.test',
      configPath: env.AGENT_DRIVE_CONFIG,
    };
    const mountJobStatus = vi.fn(async (): Promise<Record<string, unknown>> => running);
    vi.doMock('./mount-mac-service.js', async () => ({
      ...(await vi.importActual<object>('./mount-mac-service.js')),
      defaultMountJobDeps: vi.fn(() => ({})),
      mountJobStatus,
    }));
    const mac = (argv: string[]) => onPlatform('darwin', () => cli(argv, one, undefined, env));
    const next =
      'Saved: Finder will keep /P downloaded once this drive is next mounted with `agent-drive mount`.\n';
    try {
      const signalled = await mac(['offline', 'add', '/P']);
      expect(signalled.out).toBe(
        'Saved: Finder will keep /P downloaded and starts downloading it in the background within a few seconds.\n',
      );
      expect(exec).toHaveBeenCalledWith(HELPER, ['signal', A]);

      await mac(['offline', 'remove', '/P']);
      exec.mockClear();
      mountJobStatus.mockResolvedValueOnce({ ...running, configPath: '/other/config.json' });
      expect((await mac(['offline', 'add', '/P'])).out).toBe(next);
      expect(exec).not.toHaveBeenCalled();

      await mac(['offline', 'remove', '/P']);
      mountJobStatus.mockResolvedValueOnce({ ...running, apiOrigin: 'https://other.test' });
      expect((await mac(['offline', 'add', '/P'])).out).toBe(next);

      await mac(['offline', 'remove', '/P']);
      exec.mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' });
      expect((await mac(['offline', 'add', '/P'])).out).toBe(next);

      await mac(['offline', 'remove', '/P']);
      exec.mockClear();
      findFinderApp.mockResolvedValueOnce({ ...app, version: '0.3.1' });
      expect((await mac(['offline', 'add', '/P'])).out).toBe(
        'Saved: /P will be kept downloaded once Agent Drive for Finder is updated to 0.4.0 or later (`agent-drive mount` installs updates).\n',
      );
      expect(exec).not.toHaveBeenCalled();

      findFinderApp.mockResolvedValueOnce({ blocked: '/Users/x/Applications/Agent Drive.app' });
      const removed = await mac(['offline', 'remove', '/P', '--json']);
      expect(JSON.parse(removed.out)).toMatchObject({ changed: true, finder: 'update-app' });
    } finally {
      vi.doUnmock('./mount-mac-install.js');
      vi.doUnmock('./mount-mac-service.js');
      vi.resetModules();
    }
  });

  it("serves every mounted drive's offline list, prefixed, through a revision and the `offline` call", async () => {
    const env = await sharedConfig();
    const startMacMount = vi.fn(async (options: { requestedMountpoint: string }) => ({
      actualPath: '/Users/synthetic/Library/CloudStorage/AgentDrive-synthetic',
      requestedPath: options.requestedMountpoint,
      close: vi.fn(async () => {}),
      waitForExit: vi.fn(async () => ({ code: 0, signal: null })),
    }));
    vi.doMock('./mount.js', () => ({
      MOUNT_MAX_READ_BYTES: 1024 * 1024,
      MOUNT_MAX_WRITE_BYTES: 1024 * 1024,
      createMountBridge: vi.fn(async () => ({
        request: vi.fn(async (request: { id: number }) => ({
          id: request.id,
          ok: true,
          capabilities: { readOnly: true, write: false, ops: ['capabilities'] },
        })),
        close: vi.fn(async () => {}),
      })),
      resolveMountHelper: () => '/synthetic/agent-drive-mount',
      runLinuxMount: vi.fn(async () => {}),
    }));
    vi.doMock('./mount-mac.js', () => ({ startMacMount }));
    try {
      const identity = (path: string) =>
        path === 'whoami'
          ? { accountId: 'a', agentId: 'g', keyId: 'k', scopes: ['read'], driveIds: [A] }
          : path === 'drives'
            ? { items: [{ id: A, name: 'Research' }], nextCursor: null }
            : {};
      const result = await onPlatform('darwin', () =>
        cli(['mount', '--foreground', '--no-open'], one, identity, env),
      );
      expect(result.exitCode).toBeUndefined();
      const { dispatch } = startMacMount.mock.calls[0]![0] as unknown as {
        dispatch: (request: unknown) => Promise<Record<string, unknown>>;
      };
      const { changeOfflinePath, offlineRevision } = await import('./offline.js');
      expect(startMacMount.mock.calls[0]![0]).toMatchObject({ allDrives: true });
      expect(await dispatch({ id: 1, op: 'capabilities' })).toMatchObject({
        capabilities: { offlineRevision: offlineRevision([]) },
      });
      await changeOfflinePath('https://x.test/api', A, '/Projects', true);
      const capabilities = await dispatch({ id: 2, op: 'capabilities' });
      // The one-location domain sees `/<driveId>/<drive path>`.
      expect(capabilities).toMatchObject({
        capabilities: { offlineRevision: offlineRevision([`/${A}/Projects`]) },
      });
      expect(JSON.stringify(capabilities)).not.toContain('/Projects');
      expect(await dispatch({ id: 3, op: 'offline' })).toEqual({
        id: 3,
        ok: true,
        offlinePaths: [`/${A}/Projects`],
      });
    } finally {
      vi.doUnmock('./mount.js');
      vi.doUnmock('./mount-mac.js');
      vi.resetModules();
    }
  });
});

describe('a drive key that does not belong to the drive', () => {
  const answer = async () => {
    const { wrappedKey } = await encryptFile(new Uint8Array([1]), generateDriveKey());
    return (path: string, _init?: RequestInit, search?: string) =>
      path === `drives/${A}/search` && search === '?limit=5'
        ? { items: [{ wrappedKey }], nextCursor: null }
        : {};
  };
  const savedKey = one.keys[A] as string;

  it('put prints the mismatch, exits 1 and requests no upload intent', async () => {
    liveKeyCheck = true;
    const input = Readable.from([Buffer.from('x')]);
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockReturnValue(input[Symbol.asyncIterator]());
    const r = await cli(['put', '-', '/x.md', '--drive', A], one, await answer());
    expect(r.err).toContain('does not match');
    expect(r.err).toContain('Nothing was uploaded');
    expect(r.exitCode).toBe(1);
    expect(r.paths.some((p) => p.endsWith('/put') || p.startsWith('storage'))).toBe(false);
    expect(r.err + r.out).not.toContain(savedKey);
  });

  it('backup prints the mismatch, exits 1 and requests no upload intent', async () => {
    liveKeyCheck = true;
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-bk-'));
    dirs.push(dir);
    await writeFile(join(dir, 'f.txt'), 'x');
    const r = await cli(['backup', dir, '--drive', A, '--yes'], one, await answer());
    expect(r.err).toContain('does not match');
    expect(r.exitCode).toBe(1);
    expect(r.paths.some((p) => p.endsWith('/put') || p.startsWith('storage'))).toBe(false);
    expect(r.err + r.out).not.toContain(savedKey);
  });
});
