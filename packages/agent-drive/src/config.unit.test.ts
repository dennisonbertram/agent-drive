import { chmod, mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateDriveKey } from './crypto.js';
import { encodeBundle } from './credentials.js';
import {
  configPath,
  DEFAULT_API_URL,
  driveKeyEnvironmentName,
  driveRecordEntry,
  readConfig,
  resolveConnection,
  resolveDriveKey,
  resolveLoginApiUrl,
  resolveDriveId,
  withSqliteFileLock,
  writeConfig,
} from './config.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function isolatedConfig() {
  const directory = await mkdtemp(join(tmpdir(), 'agent-drive-config-'));
  temporaryDirectories.push(directory);
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(directory, 'config.json'));
  return directory;
}

describe('private CLI configuration', () => {
  it('writes the config directory and file with private permissions', async () => {
    const directory = await isolatedConfig();
    const nestedDirectory = join(directory, 'new', 'agent-drive');
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(nestedDirectory, 'config.json'));
    await writeConfig({ apiUrl: 'http://127.0.0.1:3000', apiKey: 'token' });
    expect(configPath()).toBe(join(nestedDirectory, 'config.json'));
    if (process.platform !== 'win32') {
      expect((await stat(nestedDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(configPath())).mode & 0o777).toBe(0o600);
    }
  });

  it('refuses to discard malformed configuration', async () => {
    await isolatedConfig();
    const path = configPath();
    await writeFile(path, '{not json');
    await chmod(path, 0o600);
    await expect(readConfig()).rejects.toThrow('malformed');
    await expect(writeConfig({ apiKey: 'replacement' })).rejects.toThrow('malformed');
    expect(await readFile(path, 'utf8')).toBe('{not json');
  });

  it('merges concurrent drive-key patches without losing existing keys', async () => {
    await isolatedConfig();
    await writeConfig({ apiUrl: 'https://drive.example', apiKey: 'token' });
    await writeConfig({ driveKeys: { existing: 'existing-key' } });

    await Promise.all([
      writeConfig({ driveKeys: { driveA: 'key-a' } }),
      writeConfig({ driveKeys: { driveB: 'key-b' } }),
    ]);

    await expect(readConfig()).resolves.toMatchObject({
      apiUrl: 'https://drive.example',
      apiKey: 'token',
      driveKeys: {
        existing: 'existing-key',
        driveA: 'key-a',
        driveB: 'key-b',
      },
    });
  });

  it('keeps and drops drive-key sources with the values they describe', async () => {
    await isolatedConfig();
    await writeConfig({
      driveKeys: { driveA: 'key-a', driveB: 'key-b' },
      driveKeySources: { driveA: 'grant', driveB: 'grant' },
    });
    // A new value without a new source drops the stale one; a value written with its own
    // source keeps it, and an unchanged key keeps its source too.
    await writeConfig({ driveKeys: { driveA: 'key-a2' } });
    await writeConfig({ driveKeys: { driveB: 'key-b2' }, driveKeySources: { driveB: 'bundle' } });
    const config = await readConfig();
    expect(config.driveKeys).toEqual({ driveA: 'key-a2', driveB: 'key-b2' });
    expect(config.driveKeySources).toEqual({ driveB: 'bundle' });
  });

  it('canonicalizes drive-id record keys to lowercase when merging', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // A config written before canonicalization (or by hand) can hold an uppercase spelling.
    await writeFile(
      configPath(),
      JSON.stringify({
        driveKeys: { [upper]: 'key-a' },
        driveKeyOrigins: { [upper]: 'https://x.test' },
        driveKeySources: { [upper]: 'generated' },
        keyBackup: { [upper]: { at: '2024-01-01T00:00:00.000Z', method: 'file' } },
      }),
    );
    await writeConfig({
      driveKeys: { [lower]: 'key-a' },
      driveKeyOrigins: { [lower]: 'https://x.test' },
    });
    const config = await readConfig();
    expect(config.driveKeys).toEqual({ [lower]: 'key-a' });
    expect(config.driveKeyOrigins).toEqual({ [lower]: 'https://x.test' });
    expect(config.driveKeySources).toEqual({ [lower]: 'generated' });
    expect(Object.keys(config.keyBackup ?? {})).toEqual([lower]);
  });

  it('keeps a key with no recorded origin unbound when apiUrl is written later', async () => {
    await isolatedConfig();
    const driveId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const key = generateDriveKey();
    // A legacy file: a drive key, no origins field, no apiUrl — nothing proves which API
    // the key belongs to, so it must stay unbound even after an apiUrl appears.
    await writeFile(configPath(), JSON.stringify({ driveKeys: { [driveId]: key } }));
    await writeConfig({ apiUrl: 'https://new.test/api' });
    const config = await readConfig();
    expect(config.apiUrl).toBe('https://new.test/api');
    expect(config.driveKeys?.[driveId]).toBe(key);
    expect(config.driveKeyOrigins?.[driveId]).toBeUndefined();
  });

  it('migrates a key missing from a partial origin record to the saved apiUrl', async () => {
    await isolatedConfig();
    const bound = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const legacy = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const boundKey = generateDriveKey();
    const legacyKey = generateDriveKey();
    // A file written before origins were tracked for EVERY key: the origins map is
    // partial, not authoritative. A key with no entry still belongs to the saved apiUrl —
    // this is the contract device login relies on when it records origins only for the
    // drives it enrolled.
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [bound]: boundKey, [legacy]: legacyKey },
        driveKeyOrigins: { [bound]: 'https://x.test' },
      }),
    );
    const config = await readConfig();
    expect(config.driveKeyOrigins?.[bound]).toBe('https://x.test');
    expect(config.driveKeyOrigins?.[legacy]).toBe('https://x.test');
    // The next write persists the completed record, so the binding survives reloads.
    await writeConfig({ apiKey: 'rotated' });
    const reloaded = await readConfig();
    expect(reloaded.driveKeyOrigins?.[legacy]).toBe('https://x.test');
  });

  it('keeps a key unbound when the file records origins as complete', async () => {
    await isolatedConfig();
    vi.stubEnv('AGENT_DRIVE_KEY', '');
    const bound = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const unbound = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    vi.stubEnv(driveKeyEnvironmentName(unbound), '');
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [bound]: generateDriveKey(), [unbound]: generateDriveKey() },
        driveKeyOrigins: { [bound]: 'https://x.test' },
        driveKeyOriginsComplete: true,
      }),
    );
    const config = await readConfig();
    expect(config.driveKeyOrigins?.[bound]).toBe('https://x.test');
    expect(config.driveKeyOrigins?.[unbound]).toBeUndefined();
    // Round-trip security: a later apiUrl write must never back-fill the unbound key.
    await writeConfig({ apiUrl: 'https://other.test/api' });
    const reloaded = await readConfig();
    expect(reloaded.driveKeyOrigins?.[unbound]).toBeUndefined();
    expect(
      await resolveDriveKey(unbound, 'https://other.test/api', undefined, reloaded),
    ).toBeUndefined();
  });

  it('keeps a sourced key without an origin unbound while migrating a sourceless one', async () => {
    await isolatedConfig();
    const bound = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const deliberate = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const legacy = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    // A file written after provenance tracking but before the completeness marker: the
    // sourced key was recorded by an origins-aware writer that chose not to bind it, so a
    // missing origin is deliberate — while the sourceless key predates tracking and still
    // belongs to the saved apiUrl.
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: {
          [bound]: generateDriveKey(),
          [deliberate]: generateDriveKey(),
          [legacy]: generateDriveKey(),
        },
        driveKeyOrigins: { [bound]: 'https://x.test' },
        driveKeySources: { [bound]: 'grant', [deliberate]: 'generated' },
      }),
    );
    const config = await readConfig();
    expect(config.driveKeyOrigins?.[bound]).toBe('https://x.test');
    expect(config.driveKeyOrigins?.[deliberate]).toBeUndefined();
    expect(config.driveKeyOrigins?.[legacy]).toBe('https://x.test');
  });

  it('keeps every sourced key unbound when the origin record is empty', async () => {
    await isolatedConfig();
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    // An empty origins map next to tracked keys can only come from an origins-aware writer
    // that bound nothing on purpose — never back-fill it from a later apiUrl.
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://bundle-b.test/api',
        driveKeys: { [first]: generateDriveKey(), [second]: generateDriveKey() },
        driveKeyOrigins: {},
        driveKeySources: { [first]: 'bundle', [second]: 'generated' },
      }),
    );
    const config = await readConfig();
    expect(config.driveKeyOrigins?.[first]).toBeUndefined();
    expect(config.driveKeyOrigins?.[second]).toBeUndefined();
  });

  it('reuses a lowercase origin entry for an uppercase drive-key spelling', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // Drive ids are case-insensitive: the verified origin recorded under the lowercase
    // spelling already binds this key, so the migration must not add a conflicting
    // apiUrl-derived entry under the uppercase spelling.
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [upper]: generateDriveKey() },
        driveKeyOrigins: { [lower]: 'https://verified.test' },
      }),
    );
    const config = await readConfig();
    expect(config.driveKeyOrigins).toEqual({ [lower]: 'https://verified.test' });
    expect(driveRecordEntry(config.driveKeyOrigins, upper)).toBe('https://verified.test');
  });

  it('fails closed on conflicting case-variant origins instead of back-filling', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // Two spellings of one drive id carrying DIFFERENT origins is ambiguous: the migration
    // must neither pick a spelling nor invent the apiUrl binding — it fails closed.
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [lower]: generateDriveKey() },
        driveKeyOrigins: { [upper]: 'https://a.test', [lower]: 'https://b.test' },
      }),
    );
    await expect(readConfig()).rejects.toThrow(/case variants/u);
  });

  it('drops imported drive-key origins that arrive without their key', async () => {
    await isolatedConfig();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await writeConfig({
      driveKeys: { [id]: 'saved-key' },
      driveKeyOrigins: { [id]: 'https://good.test' },
    });
    // An import carrying an origin but no key for the same drive must not rebind the SAVED
    // key to a different API origin: the unpaired entry is dropped, prior binding retained.
    await writeConfig({ driveKeyOrigins: { [id]: 'https://evil.test' } });
    expect((await readConfig()).driveKeyOrigins).toEqual({ [id]: 'https://good.test' });
    // A paired import — key and origin from the same write — still binds together.
    await writeConfig({
      driveKeys: { [id]: 'new-key' },
      driveKeyOrigins: { [id]: 'https://new.test' },
    });
    expect((await readConfig()).driveKeyOrigins).toEqual({ [id]: 'https://new.test' });
  });

  it('fails closed on case-variant drive ids carrying different values', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await writeFile(
      configPath(),
      JSON.stringify({ driveKeys: { [upper]: 'key-a', [lower]: 'key-b' } }),
    );
    await expect(writeConfig({ apiKey: 'tok' })).rejects.toThrow(/case variants/u);
    // Same-valued aliases are unambiguous and collapse to one entry instead.
    await writeFile(
      configPath(),
      JSON.stringify({ driveKeys: { [upper]: 'key-a', [lower]: 'key-a' } }),
    );
    await writeConfig({ apiKey: 'tok' });
    await expect(readConfig()).resolves.toMatchObject({
      driveKeys: { [lower]: 'key-a' },
    });
  });

  it('reconciles case-variant keyBackup records by newest valid metadata', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // Backup records are reconcilable metadata, not identity: two spellings of one drive id
    // may legitimately carry different backup timestamps (written by different releases).
    // The newest VALID record wins under a canonical lowercase key; nothing throws.
    await writeFile(
      configPath(),
      JSON.stringify({
        driveKeys: { [lower]: 'key-a' },
        keyBackup: {
          [upper]: { at: '2024-01-01T00:00:00.000Z', method: 'env' },
          [lower]: { at: '2024-06-01T00:00:00.000Z', method: 'file' },
        },
      }),
    );
    // Read paths reconcile too: driveRecordEntry lookups must not throw before any write.
    const beforeWrite = await readConfig();
    expect(driveRecordEntry(beforeWrite.keyBackup, upper)).toEqual({
      at: '2024-06-01T00:00:00.000Z',
      method: 'file',
    });
    await writeConfig({ apiKey: 'tok' });
    const config = await readConfig();
    expect(config.keyBackup).toEqual({
      [lower]: { at: '2024-06-01T00:00:00.000Z', method: 'file' },
    });
  });

  it('never lets invalid keyBackup metadata outrank a valid record', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await writeFile(
      configPath(),
      JSON.stringify({
        driveKeys: { [lower]: 'key-a' },
        keyBackup: {
          // Unparseable timestamp and unknown method: invalid on both counts.
          [upper]: { at: 'not-a-date', method: 'smoke-signal' },
          [lower]: { at: '2024-01-01T00:00:00.000Z', method: 'stdout' },
        },
      }),
    );
    await writeConfig({ apiKey: 'tok' });
    expect((await readConfig()).keyBackup).toEqual({
      [lower]: { at: '2024-01-01T00:00:00.000Z', method: 'stdout' },
    });
  });

  it('drops a drive whose every backup record is invalid, on read and on write', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const valid = { at: '2024-02-02T00:00:00.000Z', method: 'file' };
    // Aliases that are all invalid (unparseable time, non-object, unknown method, missing
    // field) leave NO record for that drive; an unrelated valid record survives.
    await writeFile(
      configPath(),
      JSON.stringify({
        driveKeys: { [lower]: 'key-a', [other]: 'key-b' },
        keyBackup: {
          [upper]: { at: 'garbage', method: 'file' },
          [lower]: 42,
          [lower.replace('a', 'A')]: { at: '2024-01-01T00:00:00.000Z', method: 'carrier-pigeon' },
          [other.toUpperCase()]: { method: 'file' },
          [other]: valid,
        },
      }),
    );
    const read = await readConfig();
    expect(read.keyBackup).toEqual({ [other]: valid });
    expect(driveRecordEntry(read.keyBackup, lower)).toBeUndefined();
    await writeConfig({ apiKey: 'tok' });
    expect((await readConfig()).keyBackup).toEqual({ [other]: valid });
    expect(
      (JSON.parse(await readFile(configPath(), 'utf8')) as { keyBackup: unknown }).keyBackup,
    ).toEqual({ [other]: valid });
    // An incoming invalid record is dropped too — it never persists as "backed up".
    await writeConfig({ keyBackup: { [lower]: { at: 'now', method: 'file' } } });
    expect(driveRecordEntry((await readConfig()).keyBackup, lower)).toBeUndefined();
  });

  it('breaks equal-timestamp keyBackup ties deterministically', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const at = '2024-03-03T03:03:03.000Z';
    // Same timestamp, different methods: the survivor must not depend on the order the
    // spellings appear in the file.
    for (const order of [0, 1]) {
      const records =
        order === 0
          ? {
              [upper]: { at, method: 'env' as const },
              [lower]: { at, method: 'file' as const },
            }
          : {
              [lower]: { at, method: 'file' as const },
              [upper]: { at, method: 'env' as const },
            };
      await writeFile(
        configPath(),
        JSON.stringify({ driveKeys: { [lower]: 'key-a' }, keyBackup: records }),
      );
      await writeConfig({ apiKey: 'tok' });
      expect((await readConfig()).keyBackup).toEqual({
        [lower]: { at, method: 'env' },
      });
    }
  });

  it('still fails closed on case-variant origins and sources carrying different values', async () => {
    await isolatedConfig();
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    for (const field of ['driveKeyOrigins', 'driveKeySources'] as const) {
      const values =
        field === 'driveKeyOrigins'
          ? { upper: 'https://a.test', lower: 'https://b.test' }
          : { upper: 'bundle', lower: 'grant' };
      await writeFile(
        configPath(),
        JSON.stringify({
          driveKeys: { [lower]: 'key-a' },
          [field]: { [upper]: values.upper, [lower]: values.lower },
        }),
      );
      await expect(writeConfig({ apiKey: 'tok' })).rejects.toThrow(/case variants/u);
    }
  });

  it('does not release a live SQLite lock when a same-process writer opens the lock file', async () => {
    await isolatedConfig();
    const lockDbPath = `${configPath()}.lock.sqlite`;
    const legacyLock = `${configPath()}.lock`;
    await mkdir(legacyLock, { mode: 0o700 });

    const firstWrite = writeConfig({ driveKeys: { first: 'first-key' } });
    firstWrite.catch(() => {});
    const probeScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      'const db = new DatabaseSync(process.env.AGENT_DRIVE_LOCK_DB);',
      "db.exec('PRAGMA busy_timeout = 0');",
      "try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); process.stdout.write('free'); }",
      "catch (error) { if (error.errcode === 5 || error.errcode === 6) process.stdout.write('busy'); else throw error; }",
      'db.close();',
    ].join('\n');
    const waitForBusyLock = async () => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
          env: { ...process.env, AGENT_DRIVE_LOCK_DB: lockDbPath },
          encoding: 'utf8',
          timeout: 2_000,
        });
        if (probe.status === 0 && probe.stdout === 'busy') return;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      }
      throw new Error('The first config writer did not acquire the SQLite lock.');
    };

    const contenderScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      'const db = new DatabaseSync(process.env.AGENT_DRIVE_LOCK_DB);',
      "db.exec('PRAGMA busy_timeout = 0');",
      "process.stdout.write('ready\\n');",
      'function contend() {',
      "  try { db.exec('BEGIN IMMEDIATE'); process.stdout.write('acquired\\n'); }",
      '  catch (error) { if (error.errcode === 5 || error.errcode === 6) { setTimeout(contend, 1); return; } throw error; }',
      "  process.stdin.once('data', () => { db.exec('ROLLBACK'); db.close(); process.exit(0); });",
      '}',
      'contend();',
    ].join('\n');
    let contender: ReturnType<typeof spawn> | undefined;
    let contenderExit: ReturnType<typeof once> | undefined;
    let contenderOutput = '';
    let secondWrite: Promise<unknown> | undefined;
    try {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      await waitForBusyLock();
      contender = spawn(process.execPath, ['--input-type=module', '-e', contenderScript], {
        env: { ...process.env, AGENT_DRIVE_LOCK_DB: lockDbPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const contenderStdout = contender.stdout;
      if (!contenderStdout) throw new Error('The SQLite contender has no stdout pipe.');
      contenderStdout.setEncoding('utf8');
      contenderStdout.on('data', (chunk: string) => {
        contenderOutput += chunk;
      });
      contenderExit = once(contender, 'exit');
      await vi.waitFor(() => expect(contenderOutput).toContain('ready'), { timeout: 5_000 });

      secondWrite = writeConfig({ driveKeys: { second: 'second-key' } });
      secondWrite.catch(() => {});
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
      const acquiredWhileFirstWriterWaited = contenderOutput.includes('acquired');

      contender.kill('SIGKILL');
      await contenderExit;
      await rmdir(legacyLock);
      await Promise.all([firstWrite, secondWrite]);

      expect(acquiredWhileFirstWriterWaited).toBe(false);
      await expect(readConfig()).resolves.toMatchObject({
        driveKeys: { first: 'first-key', second: 'second-key' },
      });
    } finally {
      if (contender && contender.exitCode === null) {
        contender.kill('SIGKILL');
        if (contenderExit) await contenderExit;
      }
      await rmdir(legacyLock).catch(() => {});
      await Promise.allSettled([firstWrite, ...(secondWrite ? [secondWrite] : [])]);
    }
  }, 20_000);

  it('evaluates a write guard against the freshly-read config while holding the lock', async () => {
    await isolatedConfig();
    await writeConfig({ driveKeys: { driveA: 'key-a' } });
    const seen: unknown[] = [];
    await expect(
      writeConfig(
        { driveKeys: { driveA: 'key-a2' } },
        {
          guard: (current) => {
            seen.push(current.driveKeys?.driveA, current.apiKey);
            throw new Error('guard abort');
          },
        },
      ),
    ).rejects.toThrow('guard abort');
    // The guard saw the freshly-read values and a rejected guard writes nothing.
    expect(seen).toEqual(['key-a', undefined]);
    await expect(readConfig()).resolves.toMatchObject({ driveKeys: { driveA: 'key-a' } });
    await writeConfig(
      { apiKey: 'token' },
      {
        guard: (current) => {
          seen.push(current.driveKeys?.driveA, current.apiKey);
        },
      },
    );
    expect(seen).toEqual(['key-a', undefined, 'key-a', undefined]);
    await expect(readConfig()).resolves.toMatchObject({ apiKey: 'token' });
  });

  it('accepts the Windows owner-writable mode while preserving the existing lock file mode', async () => {
    await isolatedConfig();
    await writeConfig({ apiKey: 'before-windows-mode-check' });
    const lockDbPath = `${configPath()}.lock.sqlite`;
    await chmod(lockDbPath, 0o666);

    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
      await expect(writeConfig({ apiKey: 'after-windows-mode-check' })).resolves.toEqual({
        backupsCleared: false,
      });
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform });
    }

    if (originalPlatform !== 'win32') expect((await stat(lockDbPath)).mode & 0o777).toBe(0o666);
    await expect(readConfig()).resolves.toMatchObject({ apiKey: 'after-windows-mode-check' });
  });

  it.skipIf(process.platform === 'win32')(
    'recovers a config lock left by a process killed with SIGKILL',
    async () => {
      await isolatedConfig();
      const childScript = [
        "import { DatabaseSync } from 'node:sqlite';",
        "import { link, open } from 'node:fs/promises';",
        'const path = process.env.AGENT_DRIVE_CONFIG;',
        'const dbPath = `${path}.lock.sqlite`;',
        "const lockFile = await open(dbPath, 'wx', 0o600);",
        'await lockFile.close();',
        'const db = new DatabaseSync(dbPath);',
        "db.exec('BEGIN IMMEDIATE');",
        'await link(`${path}.lock.sqlite`, `${path}.lock`);',
        "process.stdout.write('ready\\n');",
        'setInterval(() => {}, 1000);',
      ].join('\n');
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, AGENT_DRIVE_CONFIG: configPath() },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        output += chunk;
      });
      await vi.waitFor(() => expect(output).toContain('ready'), { timeout: 10_000 });
      child.kill('SIGKILL');
      const [code, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null];
      expect(code).toBeNull();
      expect(signal).toBe('SIGKILL');

      await expect(writeConfig({ apiKey: 'after-crash' })).resolves.toEqual({
        backupsCleared: false,
      });
      await expect(readConfig()).resolves.toMatchObject({ apiKey: 'after-crash' });
    },
    20_000,
  );

  it('blocks the legacy mkdir lock while a new-style writer holds the marker', async () => {
    await isolatedConfig();
    const legacyLock = `${configPath()}.lock`;
    const childScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      "import { link, open } from 'node:fs/promises';",
      'const path = process.env.AGENT_DRIVE_CONFIG;',
      'const dbPath = `${path}.lock.sqlite`;',
      "const lockFile = await open(dbPath, 'wx', 0o600);",
      'await lockFile.close();',
      'const db = new DatabaseSync(dbPath);',
      "db.exec('BEGIN IMMEDIATE');",
      'await link(`${path}.lock.sqlite`, `${path}.lock`);',
      "process.stdout.write('ready\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      env: { ...process.env, AGENT_DRIVE_CONFIG: configPath() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    try {
      await vi.waitFor(() => expect(output).toContain('ready'), { timeout: 10_000 });
      // The marker file occupies the legacy lock path, so an old client's
      // mkdir-based lock fails instead of entering the section concurrently.
      await expect(mkdir(legacyLock)).rejects.toMatchObject({ code: 'EEXIST' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
    // The dead holder's own marker is retired by identity, never by age: the
    // next writer acquires both locks and commits without manual cleanup.
    await expect(writeConfig({ apiKey: 'after-marker-release' })).resolves.toEqual({
      backupsCleared: false,
    });
    await expect(readConfig()).resolves.toMatchObject({ apiKey: 'after-marker-release' });
    await expect(stat(legacyLock)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);

  it('fails closed on unrelated files at the lock paths', async () => {
    await isolatedConfig();
    const markerPath = `${configPath()}.lock`;
    await writeFile(markerPath, 'not a lock', { mode: 0o600 });
    await expect(writeConfig({ apiKey: 'blocked' })).rejects.toThrow(/unrelated file/u);
    // The unrelated file is never mistaken for an owned lock or deleted.
    await expect(readFile(markerPath, 'utf8')).resolves.toBe('not a lock');
    await rm(markerPath);

    await rm(`${configPath()}.lock.sqlite`, { force: true });
    await mkdir(`${configPath()}.lock.sqlite`, { mode: 0o700 });
    await expect(writeConfig({ apiKey: 'blocked' })).rejects.toThrow(/regular file/u);
    await expect(readConfig()).resolves.toEqual({});
  });

  it('waits for an older CLI lock directory to be released', async () => {
    await isolatedConfig();
    const legacyLock = `${configPath()}.lock`;
    await mkdir(legacyLock, { mode: 0o700 });
    const pendingWrite = writeConfig({ apiKey: 'after-legacy-writer' });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 75));
    expect((await stat(legacyLock)).isDirectory()).toBe(true);
    await rmdir(legacyLock);

    await expect(pendingWrite).resolves.toEqual({ backupsCleared: false });
    await expect(readConfig()).resolves.toMatchObject({ apiKey: 'after-legacy-writer' });
  });

  it('releases both SQLite and legacy marker locks when work throws', async () => {
    const directory = await isolatedConfig();
    const lockDb = join(directory, 'custom.lock.sqlite');
    const legacyLock = join(directory, 'custom.lock');
    await expect(
      withSqliteFileLock(
        lockDb,
        async () => {
          expect((await stat(legacyLock)).isFile()).toBe(true);
          throw new Error('boom inside lock');
        },
        { owner: 'custom', legacyLockPath: legacyLock },
      ),
    ).rejects.toThrow('boom inside lock');
    await expect(stat(legacyLock)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      withSqliteFileLock(lockDb, async () => 'acquired', {
        owner: 'custom',
        legacyLockPath: legacyLock,
      }),
    ).resolves.toBe('acquired');
    await expect(stat(legacyLock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves an existing config parent mode while keeping the file private', async () => {
    const directory = await isolatedConfig();
    await chmod(directory, 0o755);
    await writeConfig({ apiKey: 'token' });
    if (process.platform !== 'win32') {
      expect((await stat(directory)).mode & 0o777).toBe(0o755);
      expect((await stat(configPath())).mode & 0o777).toBe(0o600);
    }
  });

  it('resolves the login URL as flag, env, saved config, then default', async () => {
    await isolatedConfig();
    expect(await resolveLoginApiUrl(undefined)).toBe(DEFAULT_API_URL);
    await writeConfig({ apiUrl: 'https://agent-drive.vercel.app/api', apiKey: 'token' });
    expect(await resolveLoginApiUrl(undefined)).toBe('https://agent-drive.vercel.app/api');
    vi.stubEnv('AGENT_DRIVE_API_URL', 'https://env.test/api');
    expect(await resolveLoginApiUrl(undefined)).toBe('https://env.test/api');
    expect(await resolveLoginApiUrl('https://flag.test/api')).toBe('https://flag.test/api');
  });

  describe('resolveDriveId', () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const api = 'https://x.test/api';
    it('uses the flag when given', () => {
      expect(resolveDriveId(B, {}, api)).toBe(B);
    });
    it('normalizes an uppercase --drive UUID to the canonical spelling', () => {
      const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
      const lower = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      expect(resolveDriveId(upper, {}, api)).toBe(lower);
      // Non-UUID ids are not drive ids and pass through untouched.
      expect(resolveDriveId('DriveA', {}, api)).toBe('DriveA');
    });
    it('defaults to the only drive key saved for this API origin', () => {
      const config = { driveKeys: { [A]: 'k' }, driveKeyOrigins: { [A]: 'https://x.test' } };
      expect(resolveDriveId(undefined, config, api)).toBe(A);
    });
    it('errors listing the ids when there are none or several', () => {
      expect(() => resolveDriveId(undefined, {}, api)).toThrow(/--drive ID is required/);
      const two = {
        driveKeys: { [A]: 'k', [B]: 'k' },
        driveKeyOrigins: { [A]: 'https://x.test', [B]: 'https://x.test' },
      };
      expect(() => resolveDriveId(undefined, two, api)).toThrow(new RegExp(`${A}.*${B}`));
    });
    it('ignores a key saved for another origin', () => {
      const other = { driveKeys: { [A]: 'k' }, driveKeyOrigins: { [A]: 'https://other.test' } };
      expect(() => resolveDriveId(undefined, other, api)).toThrow(/--drive ID is required/);
    });
  });

  describe('resolveConnection bearer binding', () => {
    const setup = async () => {
      await isolatedConfig();
      vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
      vi.stubEnv('AGENT_DRIVE_API_URL', '');
      vi.stubEnv('AGENT_DRIVE_API_KEY', '');
      await writeConfig({ apiUrl: 'https://x.test/api', apiKey: 'tok' });
    };

    it('withholds the saved bearer when the env URL selects another origin', async () => {
      await setup();
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://other.test/api');
      await expect(resolveConnection()).rejects.toThrow(/API configuration is missing/);
    });

    it('withholds the saved bearer when an explicit --api selects another origin', async () => {
      await setup();
      await expect(resolveConnection('https://other.test/api')).rejects.toThrow(
        /API configuration is missing/,
      );
    });

    it('keeps the saved bearer when the selected URL stays on the saved origin', async () => {
      await setup();
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://x.test/other/path');
      const connection = await resolveConnection();
      expect(connection.apiUrl).toBe('https://x.test/other/path');
      expect(connection.apiKey).toBe('tok');
      const flagged = await resolveConnection('https://x.test/api');
      expect(flagged.apiKey).toBe('tok');
    });

    it('lets an explicit environment key through at any origin', async () => {
      await setup();
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://other.test/api');
      vi.stubEnv('AGENT_DRIVE_API_KEY', 'envtok');
      const connection = await resolveConnection();
      expect(connection.apiUrl).toBe('https://other.test/api');
      expect(connection.apiKey).toBe('envtok');
    });

    it('binds a legacy apiKey saved without apiUrl to the default origin only', async () => {
      await isolatedConfig();
      vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
      vi.stubEnv('AGENT_DRIVE_API_URL', '');
      vi.stubEnv('AGENT_DRIVE_API_KEY', '');
      await writeConfig({ apiKey: 'legacy-tok' });
      const connection = await resolveConnection();
      expect(connection.apiUrl).toBe(DEFAULT_API_URL);
      expect(connection.apiKey).toBe('legacy-tok');
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://other.test/api');
      await expect(resolveConnection()).rejects.toThrow(/API configuration is missing/);
    });

    it('serves the env-bundle bearer only at the bundle origin', async () => {
      await setup();
      vi.stubEnv(
        'AGENT_DRIVE_CREDENTIALS',
        encodeBundle({
          v: 1,
          apiUrl: 'https://bundle.test/api',
          apiKey: 'bundletok',
          driveKeys: {},
          driveKeyOrigins: {},
        }),
      );
      // Saved pair wins at its own origin.
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://x.test/api');
      expect((await resolveConnection()).apiKey).toBe('tok');
      // Selecting the bundle origin falls back to the bundle's key, never the saved one.
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://bundle.test/api');
      expect((await resolveConnection()).apiKey).toBe('bundletok');
      // A third origin gets no stored bearer at all.
      vi.stubEnv('AGENT_DRIVE_API_URL', 'https://third.test/api');
      await expect(resolveConnection()).rejects.toThrow(/API configuration is missing/);
    });
  });

  describe('resolveDriveKey origin binding', () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const savedKey = generateDriveKey();
    const saved = {
      apiUrl: 'https://x.test/api',
      driveKeys: { [A]: savedKey },
      driveKeyOrigins: { [A]: 'https://x.test' },
    };
    it('returns the saved key at its recorded origin and withholds it elsewhere', async () => {
      expect(await resolveDriveKey(A, 'https://x.test/api', undefined, saved)).toBe(savedKey);
      expect(await resolveDriveKey(A, 'https://other.test/api', undefined, saved)).toBeUndefined();
    });
    it('withholds a saved key that cannot decode, even at its origin', async () => {
      const bad = {
        driveKeys: { [A]: 'not-a-drive-key' },
        driveKeyOrigins: { [A]: 'https://x.test' },
      };
      expect(await resolveDriveKey(A, 'https://x.test/api', undefined, bad)).toBeUndefined();
    });
    it('withholds a saved key with no recorded origin', async () => {
      const unmarked = { driveKeys: { [A]: savedKey } };
      expect(await resolveDriveKey(A, 'https://x.test/api', undefined, unmarked)).toBeUndefined();
    });
    it('finds the saved key regardless of request or stored id case', async () => {
      // A must contain hex letters for case variants to differ; the describe's A is digits.
      const mixed = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const mixedUpper = mixed.toUpperCase();
      const lowerSaved = {
        driveKeys: { [mixed]: savedKey },
        driveKeyOrigins: { [mixed]: 'https://x.test' },
      };
      const upperSaved = {
        driveKeys: { [mixedUpper]: savedKey },
        driveKeyOrigins: { [mixedUpper]: 'https://x.test' },
      };
      // Uppercase request against canonicalized lowercase records, and a lowercase request
      // against a legacy uppercase-stored record: both resolve the same key.
      expect(await resolveDriveKey(mixedUpper, 'https://x.test/api', undefined, lowerSaved)).toBe(
        savedKey,
      );
      expect(await resolveDriveKey(mixed, 'https://x.test/api', undefined, upperSaved)).toBe(
        savedKey,
      );
    });
    it('driveRecordEntry fails closed on conflicting case-variant spellings', async () => {
      const mixed = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const conflicting = { [mixed.toUpperCase()]: 'key-a', [mixed]: 'key-b' };
      expect(() => driveRecordEntry(conflicting, mixed)).toThrow(/case variants/u);
      // Same-valued spellings are unambiguous and resolve.
      expect(driveRecordEntry({ [mixed.toUpperCase()]: 'key-a', [mixed]: 'key-a' }, mixed)).toBe(
        'key-a',
      );
    });
    it('keeps explicit env and --key-file precedence at any origin', async () => {
      const envName = `AGENT_DRIVE_KEY_${A.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`;
      vi.stubEnv(envName, ` ${generateDriveKey()} `);
      expect(await resolveDriveKey(A, 'https://other.test/api', undefined, saved)).toBe(
        process.env[envName]!.trim(),
      );
      vi.stubEnv(envName, '');
      vi.stubEnv('AGENT_DRIVE_KEY', generateDriveKey());
      expect(await resolveDriveKey(A, 'https://other.test/api', undefined, saved)).toBe(
        process.env.AGENT_DRIVE_KEY,
      );
      vi.stubEnv('AGENT_DRIVE_KEY', '');
      const directory = await mkdtemp(join(tmpdir(), 'agent-drive-key-'));
      temporaryDirectories.push(directory);
      const keyFile = join(directory, 'key');
      const fileKey = generateDriveKey();
      await writeFile(keyFile, `${fileKey}\n`, { mode: 0o600 });
      expect(await resolveDriveKey(A, 'https://other.test/api', keyFile, saved)).toBe(fileKey);
    });
  });
});
