import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateDriveKey } from './crypto.js';
import {
  configPath,
  readConfig,
  resolveConnection,
  resolveDriveKey,
  writeConfig,
} from './config.js';
import {
  decodeBundle,
  encodeBundle,
  confirmCredentials,
  exportCredentials,
  exportRecoveryFile,
  importCredentials,
  issueCredentials,
  buildBundle,
  reportEnvBackups,
  loadConfig,
  reportKeyBackup,
  REPORT_CONCURRENCY,
  unbackedUp,
} from './credentials.js';
import { backupCandidates, backupState, keySourceLabel, runCheck } from './check.js';

// Deterministic barrier for the import-vs-writer race: a one-shot hook that fires after the
// NEXT read of the config file has its bytes in hand, and holds that reader until released.
// Pass-through otherwise; the real config lock and writeConfig are untouched.
const readHooks = vi.hoisted(() => ({
  afterConfigRead: undefined as undefined | (() => Promise<void>),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (async (
      path: Parameters<typeof actual.readFile>[0],
      options?: Parameters<typeof actual.readFile>[1],
    ) => {
      const result = await actual.readFile(path, options);
      const hook = readHooks.afterConfigRead;
      if (hook && String(path) === process.env.AGENT_DRIVE_CONFIG) {
        readHooks.afterConfigRead = undefined;
        await hook();
      }
      return result;
    }) as unknown as typeof actual.readFile,
  };
});

function holdNextConfigRead() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const read = new Promise<void>((resolve) => (reached = resolve));
  readHooks.afterConfigRead = async () => {
    reached();
    await released;
  };
  return { read, release };
}

const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const E1 = '33333333-3333-4333-8333-333333333333';
const IA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const IC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const dirs: string[] = [];
afterEach(async () => {
  readHooks.afterConfigRead = undefined;
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
  dirs.push(dir);
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
  vi.stubEnv('AGENT_DRIVE_API_URL', '');
  vi.stubEnv('AGENT_DRIVE_API_KEY', '');
  const key = generateDriveKey();
  await writeConfig({
    apiUrl: 'https://x.test/api',
    apiKey: 'tok',
    driveKeys: { [D1]: key },
    driveKeyOrigins: { [D1]: 'https://x.test' },
  });
  return { dir, key };
}

const io = (isTTY: boolean) => {
  const out: string[] = [];
  return { isTTY, write: async (s: string) => void out.push(s), out };
};

describe('bundle', () => {
  it('round-trips', () => {
    const b = {
      v: 1 as const,
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: { [D1]: generateDriveKey() },
      driveKeyOrigins: { [D1]: 'https://x.test' },
    };
    const text = encodeBundle(b);
    expect(text.startsWith('adcred1.')).toBe(true);
    expect(decodeBundle(`${text}\n`)).toEqual(b);
    expect(decodeBundle(`AGENT_DRIVE_CREDENTIALS=${text}\n`)).toEqual(b);
    expect(() => decodeBundle('nope')).toThrow(/bundle/);
  });

  it('canonicalizes drive-id case so a key and its origin still pair', () => {
    // A key spelled uppercase and an origin spelled lowercase name the same drive: after
    // canonicalization they must pair, or the origin would be dropped and the legacy
    // fallback would bind the bundle's apiUrl instead of the recorded origin.
    const decoded = decodeBundle(
      encodeBundle({
        v: 1,
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [IA.toUpperCase()]: generateDriveKey() },
        driveKeyOrigins: { [IA]: 'https://explicit.test' },
      }),
    );
    expect(Object.keys(decoded.driveKeys)).toEqual([IA]);
    expect(decoded.driveKeyOrigins).toEqual({ [IA]: 'https://explicit.test' });
  });

  it('collapses same-valued case variants and rejects conflicting ones', () => {
    const key = generateDriveKey();
    const same = decodeBundle(
      encodeBundle({
        v: 1,
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [IA.toUpperCase()]: key, [IA]: key },
        driveKeyOrigins: {},
      }),
    );
    expect(same.driveKeys).toEqual({ [IA]: key });
    // Two spellings of one id carrying DIFFERENT keys are an ambiguous bundle — reject
    // the whole thing rather than let a merge pick a winner.
    expect(() =>
      decodeBundle(
        encodeBundle({
          v: 1,
          apiUrl: 'https://x.test/api',
          apiKey: 'tok',
          driveKeys: { [IA.toUpperCase()]: key, [IA]: generateDriveKey() },
          driveKeyOrigins: {},
        }),
      ),
    ).toThrow(/bundle/u);
    expect(() =>
      decodeBundle(
        encodeBundle({
          v: 1,
          apiUrl: 'https://x.test/api',
          apiKey: 'tok',
          driveKeys: { [IA]: key },
          driveKeyOrigins: { [IA.toUpperCase()]: 'https://a.test', [IA]: 'https://b.test' },
        }),
      ),
    ).toThrow(/bundle/u);
  });
});

describe('export', () => {
  it('refuses --stdout on a TTY and prints the bundle otherwise', async () => {
    await setup();
    await expect(exportCredentials({ stdout: true }, io(true))).rejects.toThrow(/terminal/);
    const pipe = io(false);
    const result = await exportCredentials({ stdout: true }, pipe);
    expect(result.method).toBe('stdout');
    expect(decodeBundle(pipe.out.join('')).apiKey).toBe('tok');
    // --stdout alone does not record a backup: only `credentials confirm` does.
    expect((await readConfig()).keyBackup?.[D1]).toBeUndefined();
    await confirmCredentials('stdout');
    expect((await readConfig()).keyBackup?.[D1]?.method).toBe('stdout');
  });

  it('fails when stdout cannot be written (EPIPE)', async () => {
    await setup();
    const broken = {
      isTTY: false,
      write: async () => {
        throw new Error('EPIPE');
      },
    };
    await expect(exportCredentials({ stdout: true }, broken)).rejects.toThrow(/EPIPE/);
    expect((await readConfig()).keyBackup?.[D1]).toBeUndefined();
  });

  it('refuses to write through a symlink and never follows it', async () => {
    const { dir } = await setup();
    const victim = join(dir, 'victim');
    await writeFile(victim, 'keep', { mode: 0o644 });
    const link = join(dir, 'link');
    await symlink(victim, link);
    await expect(exportCredentials({ to: link, force: true }, io(true))).rejects.toThrow(/symlink/);
    expect(await readFile(victim, 'utf8')).toBe('keep');
    expect((await stat(victim)).mode & 0o777).toBe(0o644);
  });

  it('writes --to with mode 600, refuses an existing path, and --force overwrites', async () => {
    const { dir } = await setup();
    const path = join(dir, 'bundle');
    const quiet = io(true);
    await exportCredentials({ to: path }, quiet);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(quiet.out.join('')).not.toContain('tok');
    await expect(exportCredentials({ to: path }, quiet)).rejects.toThrow(/exists/);
    await exportCredentials({ to: path, force: true }, quiet);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readConfig()).keyBackup?.[D1]?.method).toBe('file');
  });
});

describe('import', () => {
  it('merges into the existing config and records the backup', async () => {
    const { dir, key } = await setup();
    const other = generateDriveKey();
    const result = await importCredentials(
      encodeBundle({
        v: 1,
        apiUrl: 'https://x.test/api',
        apiKey: 'new',
        driveKeys: { [D2]: other },
        driveKeyOrigins: { [D2]: 'https://x.test' },
      }),
      'file',
    );
    expect(result).toEqual({ kind: 'bundle', driveIds: [D2] });
    const config = await readConfig();
    expect(config.apiKey).toBe('new');
    expect(config.driveKeys).toEqual({ [D1]: key, [D2]: other });
    expect(config.keyBackup?.[D2]?.method).toBe('file');
    expect(config.driveKeySources?.[D2]).toBe('bundle');
    await rm(dir, { recursive: true, force: true });
  });

  it('drops a bundle origin that arrives without its drive key', async () => {
    await setup();
    // A hostile or malformed bundle can name an origin for a drive it does not carry a key
    // for. The unpaired origin must not rebind the saved key to the attacker's API.
    const result = await importCredentials(
      encodeBundle({
        v: 1,
        apiUrl: 'https://x.test/api',
        apiKey: 'new',
        driveKeys: { [D2]: generateDriveKey() },
        driveKeyOrigins: { [D1]: 'https://evil.test', [D2]: 'https://x.test' },
      }),
      'file',
    );
    expect(result).toMatchObject({ kind: 'bundle', driveIds: [D2] });
    const config = await readConfig();
    expect(config.driveKeyOrigins?.[D1]).toBe('https://x.test');
    expect(config.driveKeyOrigins?.[D2]).toBe('https://x.test');
  });

  it('keeps a saved unbound key unbound across a bundle import and reload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    // A legacy file: a drive key with no recorded origin and no apiUrl — nothing proves
    // which API it belongs to, so it must stay unbound forever.
    const legacyKey = generateDriveKey();
    await writeFile(configPath(), JSON.stringify({ driveKeys: { [E1]: legacyKey } }));
    // Import a bundle for a DIFFERENT api that does not carry E1: it saves the bundle's
    // apiUrl, which must never become E1's origin.
    const bundleKey = generateDriveKey();
    await importCredentials(
      encodeBundle({
        v: 1,
        apiUrl: 'https://bundle.test/api',
        apiKey: 'bundle-token',
        driveKeys: { [IA]: bundleKey },
        driveKeyOrigins: { [IA]: 'https://bundle.test' },
      }),
      'file',
    );
    const config = await readConfig();
    expect(config.apiUrl).toBe('https://bundle.test/api');
    expect(config.driveKeys?.[E1]).toBe(legacyKey);
    expect(config.driveKeyOrigins?.[E1]).toBeUndefined();
    expect(config.driveKeyOrigins?.[IA]).toBe('https://bundle.test');
    // The unbound state survives later writes and reloads — it is recorded, not inferred.
    await writeConfig({ apiKey: 'rotated' });
    const reloaded = await readConfig();
    expect(reloaded.driveKeyOrigins?.[E1]).toBeUndefined();
    expect(
      await resolveDriveKey(E1, 'https://bundle.test/api', undefined, reloaded),
    ).toBeUndefined();
  });

  it("keeps a saved verified origin when the bundle omits that drive's origin", async () => {
    const { key } = await setup();
    // The bundle was exported from a different API and carries the SAME key for the saved
    // drive, but records no origin for it. Falling back to the bundle's apiUrl would
    // rebind a drive the config already verified for https://x.test: the saved binding
    // describes the same key bytes and must carry over. Only an explicitly recorded
    // bundle origin may rebind.
    const result = await importCredentials(
      encodeBundle({
        v: 1,
        apiUrl: 'https://bundle-b.test/api',
        apiKey: 'bundle-token',
        driveKeys: { [D1]: key, [IA]: generateDriveKey() },
        driveKeyOrigins: {},
      }),
      'file',
    );
    expect(result).toMatchObject({ kind: 'bundle', driveIds: [D1, IA] });
    const config = await loadConfig();
    expect(config.driveKeyOrigins?.[D1]).toBe('https://x.test');
    expect(await resolveDriveKey(D1, 'https://x.test/api', undefined, config)).toBe(key);
    expect(
      await resolveDriveKey(D1, 'https://bundle-b.test/api', undefined, config),
    ).toBeUndefined();
    // The unrelated bundle key still takes the bundle's own API origin.
    expect(config.driveKeyOrigins?.[IA]).toBe('https://bundle-b.test');
  });

  it('does not let a stale fallback origin overwrite a binding saved mid-import', async () => {
    const { key: d1Key } = await setup();
    const bundleKey = generateDriveKey();
    const bundleText = encodeBundle({
      v: 1,
      apiUrl: 'https://bundle-b.test/api',
      apiKey: 'bundle-token',
      driveKeys: { [E1]: bundleKey },
      // No origin record: this import can only offer its own apiUrl as the binding.
      driveKeyOrigins: {},
    });
    // importCredentials reads the config, computes origins, then queues its locked write.
    // The import is held right after its pre-lock read returned the OLD config; the
    // concurrent writeConfig then completes, saving the SAME key bytes for E1 already bound to
    // https://a.test. Released, the import's guard sees that binding under the lock and the
    // stale fallback must yield to it.
    const gate = holdNextConfigRead();
    const importPromise = importCredentials(bundleText, 'file');
    const rejection = expect(importPromise).rejects.toThrow(
      /changed while the bundle was being imported/u,
    );
    await gate.read;
    await writeConfig({
      apiUrl: 'https://a.test/api',
      apiKey: 'a-token',
      driveKeys: { [D1]: d1Key, [E1]: bundleKey },
      driveKeyOrigins: { [D1]: 'https://x.test', [E1]: 'https://a.test' },
      driveKeySources: { [D1]: 'generated', [E1]: 'bundle' },
    });
    gate.release();
    await rejection;
    // The aborted write left the verified binding untouched.
    expect((await readConfig()).driveKeyOrigins?.[E1]).toBe('https://a.test');
    // Retrying re-reads the config: the same key bytes now match the saved binding, so the
    // import completes idempotently without rebinding the drive to the bundle's API.
    await expect(importCredentials(bundleText, 'file')).resolves.toMatchObject({
      kind: 'bundle',
      driveIds: [E1],
    });
    const config = await readConfig();
    expect(config.driveKeyOrigins?.[E1]).toBe('https://a.test');
    expect(await resolveDriveKey(E1, 'https://a.test/api', undefined, config)).toBe(bundleKey);
    expect(
      await resolveDriveKey(E1, 'https://bundle-b.test/api', undefined, config),
    ).toBeUndefined();
  });

  it('aborts when only the origin of an identical saved key is bound under the lock', async () => {
    const { key: d1Key } = await setup();
    const bundleKey = generateDriveKey();
    // E1 is already saved with the SAME bytes the bundle carries, deliberately unbound (a
    // sourced key with no origin in an authoritative origins record).
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [D1]: d1Key, [E1]: bundleKey },
        driveKeyOrigins: { [D1]: 'https://x.test' },
        driveKeySources: { [D1]: 'generated', [E1]: 'bundle' },
        driveKeyOriginsComplete: true,
      }),
    );
    const bundleText = encodeBundle({
      v: 1,
      apiUrl: 'https://bundle-b.test/api',
      apiKey: 'bundle-token',
      driveKeys: { [E1]: bundleKey },
      driveKeyOrigins: {},
    });
    // The import's pre-read sees E1 unbound and plans the bundle-origin fallback. The racing
    // writer changes NOTHING about the key bytes — it only binds E1 to https://a.test. The
    // key-change guard cannot see that; the fallback guard must.
    const gate = holdNextConfigRead();
    const importPromise = importCredentials(bundleText, 'file');
    const rejection = expect(importPromise).rejects.toThrow(
      /changed while the bundle was being imported/u,
    );
    await gate.read;
    await writeConfig({
      driveKeys: { [E1]: bundleKey },
      driveKeyOrigins: { [E1]: 'https://a.test' },
      driveKeySources: { [E1]: 'bundle' },
    });
    gate.release();
    await rejection;
    const unchanged = await readConfig();
    expect(unchanged.driveKeys?.[E1]).toBe(bundleKey);
    expect(unchanged.driveKeyOrigins?.[E1]).toBe('https://a.test');
    expect(unchanged.apiKey).toBe('tok');
    expect(unchanged.apiUrl).toBe('https://x.test/api');
  });

  it('aborts the whole import when a bundled drive key changed under the lock', async () => {
    const { key: d1Key } = await setup();
    // The saved config carries the bundled drive under an uppercase spelling — a legacy
    // on-disk form that canonicalization must still recognize as the same drive id.
    const staleKey = generateDriveKey();
    const racedKey = generateDriveKey();
    const bundleKey = generateDriveKey();
    await writeFile(
      configPath(),
      JSON.stringify({
        apiUrl: 'https://a.test/api',
        apiKey: 'a-token',
        driveKeys: { [D1]: d1Key, [IA.toUpperCase()]: staleKey },
        driveKeyOrigins: { [D1]: 'https://x.test' },
        driveKeySources: { [D1]: 'generated', [IA.toUpperCase()]: 'bundle' },
        driveKeyOriginsComplete: true,
      }),
    );
    const bundleText = encodeBundle({
      v: 1,
      apiUrl: 'https://bundle-b.test/api',
      apiKey: 'bundle-token',
      driveKeys: { [IA]: bundleKey },
      driveKeyOrigins: {},
    });
    // Same held interleave as the stale-fallback test: the import holds the OLD config from
    // its pre-lock read while the concurrent writeConfig completes — but this time the racing
    // writer saves DIFFERENT key bytes for the same canonical drive, bound to
    // https://a.test. Every origin decision the import computed is stale, so the whole
    // write must abort rather than overwrite the new key and its binding.
    const gate = holdNextConfigRead();
    const importPromise = importCredentials(bundleText, 'file');
    // The conflict check runs first under the lock, so the user sees the "different key"
    // refusal; the older "changed while ... imported" abort remains for same-bytes races.
    // Either way nothing may be written.
    const rejection = expect(importPromise).rejects.toThrow(
      /already has a different key for drive|changed while the bundle was being imported/u,
    );
    await gate.read;
    await writeConfig({
      apiUrl: 'https://a.test/api',
      apiKey: 'a-token',
      driveKeys: { [D1]: d1Key, [IA]: racedKey },
      driveKeyOrigins: { [D1]: 'https://x.test', [IA]: 'https://a.test' },
      driveKeySources: { [D1]: 'generated', [IA]: 'bundle' },
    });
    gate.release();
    await rejection;
    // Nothing the bundle carried reached the config: key, origin, api key, and api URL
    // all still describe the racing writer's state.
    const unchanged = await readConfig();
    expect(unchanged.apiKey).toBe('a-token');
    expect(unchanged.apiUrl).toBe('https://a.test/api');
    expect(unchanged.driveKeys?.[IA]).toBe(racedKey);
    expect(unchanged.driveKeyOrigins?.[IA]).toBe('https://a.test');
    // A retry re-reads fresh state, but the bundle's key still differs from the saved one, and
    // a different saved key is never replaced: the retry is refused and nothing changes.
    await expect(importCredentials(bundleText, 'file')).rejects.toThrow(
      `This machine already has a different key for drive ${IA}. Nothing was changed.`,
    );
    const afterRetry = await readConfig();
    expect(afterRetry.driveKeys?.[IA]).toBe(racedKey);
    expect(afterRetry.apiKey).toBe('a-token');
    expect(afterRetry.apiUrl).toBe('https://a.test/api');
  });

  it('refuses a bundle whose key differs from the saved key, leaving the config untouched', async () => {
    await setup();
    const before = await readFile(configPath(), 'utf8');
    await expect(
      importCredentials(
        encodeBundle({
          v: 1,
          apiUrl: 'https://other.test/api',
          apiKey: 'stale-token',
          driveKeys: { [D1.toUpperCase()]: generateDriveKey() },
          driveKeyOrigins: {},
        }),
        'file',
      ),
    ).rejects.toThrow(
      /This machine already has a different key for drive .*\. Nothing was changed\./u,
    );
    expect(await readFile(configPath(), 'utf8')).toBe(before);
  });

  it('accepts a bundle carrying the same key as the saved one', async () => {
    const { key } = await setup();
    await expect(
      importCredentials(
        encodeBundle({
          v: 1,
          apiUrl: 'https://x.test/api',
          apiKey: 'new-token',
          driveKeys: { [D1]: key },
          driveKeyOrigins: { [D1]: 'https://x.test' },
        }),
        'file',
      ),
    ).resolves.toMatchObject({ kind: 'bundle', driveIds: [D1] });
    const config = await readConfig();
    expect(config.apiKey).toBe('new-token');
    expect(config.driveKeys?.[D1]).toBe(key);
  });

  it('writes nothing when a bundle has one conflicting and one new drive', async () => {
    await setup();
    const before = await readFile(configPath(), 'utf8');
    await expect(
      importCredentials(
        encodeBundle({
          v: 1,
          apiUrl: 'https://other.test/api',
          apiKey: 'stale-token',
          driveKeys: { [D2]: generateDriveKey(), [D1]: generateDriveKey() },
          driveKeyOrigins: {},
        }),
        'file',
      ),
    ).rejects.toThrow(/already has a different key for drive .*Nothing was changed\./u);
    expect(await readFile(configPath(), 'utf8')).toBe(before);
  });

  it.each(['recovery file', 'bundle'] as const)(
    'replaces a wrong saved key by removing only its driveKeys entry, then importing a %s',
    async (kind) => {
      await setup();
      const wrong = generateDriveKey();
      const right = generateDriveKey();
      // A wrong key with every record login/import leaves behind: origin, source, backup.
      await writeFile(
        configPath(),
        JSON.stringify({
          apiUrl: 'https://x.test/api',
          apiKey: 'tok',
          driveKeys: { [D1]: wrong },
          driveKeyOrigins: { [D1]: 'https://old.test' },
          driveKeySources: { [D1]: 'bundle' },
          keyBackup: { [D1]: { at: '2026-01-01T00:00:00.000Z', method: 'clipboard' } },
        }),
      );
      const text =
        kind === 'bundle'
          ? encodeBundle({
              v: 1,
              apiUrl: 'https://x.test/api',
              apiKey: 'tok',
              driveKeys: { [D1]: right },
              driveKeyOrigins: { [D1]: 'https://x.test' },
            })
          : JSON.stringify({ format: 'agent-drive-key-v1', driveId: D1, key: right });
      // Refused while the wrong key is saved; the error names the config file.
      await expect(importCredentials(text, 'file')).rejects.toThrow(configPath());
      // The documented manual path: copy the config, drop only this drive's driveKeys entry.
      const raw = JSON.parse(await readFile(configPath(), 'utf8'));
      await writeFile(`${configPath()}.copy`, JSON.stringify(raw));
      delete raw.driveKeys[D1];
      await writeFile(configPath(), JSON.stringify(raw));
      await importCredentials(text, 'file');
      const config = await readConfig();
      expect(config.driveKeys?.[D1]).toBe(right);
      expect(config.driveKeyOrigins?.[D1]).toBe('https://x.test');
      expect(config.driveKeySources?.[D1]).toBe(kind === 'bundle' ? 'bundle' : 'recovery-file');
      expect(config.keyBackup?.[D1]).toMatchObject({ method: 'file' });
      expect(config.keyBackup?.[D1]?.at).not.toBe('2026-01-01T00:00:00.000Z');
      const state = backupState({ [D1]: true }, D1, config, undefined, {} as NodeJS.ProcessEnv);
      expect(state.missing).toEqual([]);
    },
  );

  it('imports a console recovery file and records where the key came from', async () => {
    const { dir } = await setup();
    const key = generateDriveKey();
    const result = await importCredentials(
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: D2, key }),
      'file',
    );
    expect(result).toMatchObject({ kind: 'recovery-file', driveIds: [D2] });
    const config = await readConfig();
    expect(config.driveKeys?.[D2]).toBe(key);
    expect(config.driveKeySources?.[D2]).toBe('recovery-file');
    expect(config.keyBackup?.[D2]?.method).toBe('file');
    // The file holds no API URL or key: the existing connection is untouched, and the key
    // binds to its origin through the same readConfig migration as a legacy key.
    expect(config.apiUrl).toBe('https://x.test/api');
    expect(config.apiKey).toBe('tok');
    expect(config.driveKeyOrigins?.[D2]).toBe('https://x.test');
    await rm(dir, { recursive: true, force: true });
  });

  it('binds a recovery-file key to the API the CLI would use now', async () => {
    await setup();
    const key = generateDriveKey();
    const text = JSON.stringify({ format: 'agent-drive-key-v1', driveId: D2, key });
    vi.stubEnv('AGENT_DRIVE_API_URL', 'https://env.test/api');
    const result = await importCredentials(text, 'file');
    expect(result).toMatchObject({ apiUrl: 'https://env.test/api' });
    expect((await readConfig()).driveKeyOrigins?.[D2]).toBe('https://env.test');
    const explicit = JSON.stringify({
      format: 'agent-drive-key-v1',
      driveId: E1,
      key: generateDriveKey(),
    });
    await importCredentials(explicit, 'file', 'https://flag.test/api');
    expect((await readConfig()).driveKeyOrigins?.[E1]).toBe('https://flag.test');
  });

  it('refuses a different key for a drive already saved, and treats the same key as a no-op', async () => {
    const { key } = await setup();
    const file = (k: string) =>
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: D1, key: k });
    await expect(importCredentials(file(generateDriveKey()), 'file')).rejects.toThrow(
      `This machine already has a different key for drive ${D1}. Nothing was changed.`,
    );
    const before = await readConfig();
    expect(before.driveKeys?.[D1]).toBe(key);
    await expect(importCredentials(file(key), 'file')).resolves.toMatchObject({
      kind: 'recovery-file',
    });
    expect(await readConfig()).toEqual(before);
  });

  it('lets exactly one of two concurrent conflicting imports win under the write lock', async () => {
    await setup();
    const keyA = generateDriveKey();
    const keyB = generateDriveKey();
    const file = (k: string) =>
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: D2, key: k });
    // Both imports pass their own pre-write checks; the conflict decision inside writeConfig's
    // guard is what makes the second writer fail closed instead of silently overwriting.
    const results = await Promise.allSettled([
      importCredentials(file(keyA), 'file'),
      importCredentials(file(keyB), 'file'),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason.message).toMatch(/different key/u);
    const saved = await readConfig();
    expect([keyA, keyB]).toContain(saved.driveKeys?.[D2]);
  });

  it('treats concurrent same-key imports as idempotent', async () => {
    await setup();
    const key = generateDriveKey();
    const file = () => JSON.stringify({ format: 'agent-drive-key-v1', driveId: D2, key });
    const results = await Promise.all([
      importCredentials(file(), 'file'),
      importCredentials(file(), 'file'),
    ]);
    expect(results).toHaveLength(2);
    const saved = await readConfig();
    expect(saved.driveKeys?.[D2]).toBe(key);
    expect(saved.driveKeySources?.[D2]).toBe('recovery-file');
  });

  it('matches a saved drive id case-insensitively in the import conflict check', async () => {
    const { dir, key } = await setup();
    // A config written before canonicalization (or by hand) can hold an uppercase spelling;
    // write the file directly since writeConfig now normalizes on the way in. The guard must
    // still recognize it as the same drive.
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [D1.toUpperCase()]: key },
        driveKeyOrigins: { [D1.toUpperCase()]: 'https://x.test' },
      }),
    );
    const file = (k: string) =>
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: D1, key: k });
    await expect(importCredentials(file(generateDriveKey()), 'file')).rejects.toThrow(
      /different key/u,
    );
    await expect(importCredentials(file(key), 'file')).resolves.toMatchObject({
      kind: 'recovery-file',
    });
    // The same-key import is a no-op: the existing spelling is reused and no lowercase
    // duplicate appears.
    const saved = await readConfig();
    expect(saved.driveKeys).toEqual({ [D1.toUpperCase()]: key });
  });

  it('checks every case-variant spelling for a conflict before treating the key as saved', async () => {
    const { dir } = await setup();
    const key = generateDriveKey();
    const other = generateDriveKey();
    const upper = IA.toUpperCase();
    // Two spellings of one drive id from before canonicalization: the first matches the
    // imported key, the second holds a different one. Checking only the first match would
    // wrongly skip the write and keep the conflicting key.
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKeys: { [upper]: key, [IA]: other },
        driveKeyOrigins: { [upper]: 'https://x.test', [IA]: 'https://x.test' },
      }),
    );
    const file = JSON.stringify({ format: 'agent-drive-key-v1', driveId: IA, key });
    await expect(importCredentials(file, 'file')).rejects.toThrow(/different key/u);
  });

  it('finds the saved key when --drive uses another UUID case spelling', async () => {
    const { dir } = await setup();
    const key = generateDriveKey();
    await writeConfig({
      driveKeys: { [IA]: key },
      driveKeyOrigins: { [IA]: 'https://x.test' },
    });
    const path = join(dir, 'out.key.json');
    await exportRecoveryFile({ drive: IA.toUpperCase(), to: path });
    expect(JSON.parse(await readFile(path, 'utf8')).key).toBe(key);
  });

  it('exports only a drive-specific key, never the generic AGENT_DRIVE_KEY', async () => {
    const { dir, key } = await setup();
    const generic = generateDriveKey();
    vi.stubEnv('AGENT_DRIVE_KEY', generic);
    const path = join(dir, 'b.key.json');
    await exportRecoveryFile({ drive: D1, to: path });
    expect(JSON.parse(await readFile(path, 'utf8')).key).toBe(key);
    await expect(exportRecoveryFile({ drive: E1, to: join(dir, 'e.json') })).rejects.toThrow(
      `This machine has no saved key for drive ${E1}.`,
    );
  });

  it('exports one drive as a console recovery file without recording a backup', async () => {
    const { dir, key } = await setup();
    await writeConfig({
      driveKeys: { [D2]: generateDriveKey() },
      driveKeyOrigins: { [D2]: 'https://x.test' },
    });
    const path = join(dir, 'out.key.json');
    await exportRecoveryFile({ drive: D1, to: path });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      format: 'agent-drive-key-v1',
      driveId: D1,
      key,
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readConfig()).keyBackup?.[D1]).toBeUndefined();
    await expect(exportRecoveryFile({ drive: D1, to: path })).rejects.toThrow('already exists');
    await expect(exportRecoveryFile({ drive: E1, to: join(dir, 'x.json') })).rejects.toThrow(
      `This machine has no saved key for drive ${E1}.`,
    );
    await expect(
      exportRecoveryFile({ drive: D1, to: join(dir, 'nope', 'x.json') }),
    ).rejects.toThrow('its parent folder does not exist');
  });

  it('imports a recovery file into a config with no credentials yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const key = generateDriveKey();
    const result = await importCredentials(
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: D1, key }, null, 2),
      'file',
    );
    expect(result.kind).toBe('recovery-file');
    const saved = await readConfig();
    expect(saved.driveKeys?.[D1]).toBe(key);
    expect(saved.driveKeySources?.[D1]).toBe('recovery-file');
    expect(saved.apiKey).toBeUndefined();
    expect(saved.apiUrl).toBeUndefined();
  });

  it('rejects input that is neither a recovery file nor a credentials bundle', async () => {
    await setup();
    const error = 'Not a recovery file (agent-drive-….key.json) or credentials bundle (adcred1.…).';
    for (const bad of [
      'not credentials',
      '{bad json',
      '{"format":"other"}',
      JSON.stringify({
        format: 'agent-drive-key-v1',
        driveId: 'not-a-uuid',
        key: generateDriveKey(),
      }),
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: D1, key: 'not-a-key' }),
      JSON.stringify({ driveId: D1, key: generateDriveKey() }),
    ])
      await expect(importCredentials(bad, 'file')).rejects.toThrow(error);
  });
});

describe('AGENT_DRIVE_CREDENTIALS', () => {
  it('is merged in memory only and counts as backed up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    const configFile = join(dir, 'config.json');
    vi.stubEnv('AGENT_DRIVE_CONFIG', configFile);
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const key = generateDriveKey();
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://env.test/api',
        apiKey: 'envtok',
        driveKeys: { [E1]: key },
        driveKeyOrigins: { [E1]: 'https://env.test' },
      }),
    );
    const connection = await resolveConnection();
    expect(connection.apiKey).toBe('envtok');
    expect(connection.config.driveKeys?.[E1]).toBe(key);
    expect(unbackedUp(await loadConfig(), [E1])).toEqual([]);
    await writeConfig({ driveKeys: { other: generateDriveKey() } });
    expect(await readFile(configFile, 'utf8')).not.toContain('envtok');
    expect(await readFile(configFile, 'utf8')).not.toContain(key);
  });

  it('loses to explicit environment variables', async () => {
    await setup();
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'explicit');
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://e/api',
        apiKey: 'b',
        driveKeys: {},
        driveKeyOrigins: {},
      }),
    );
    expect((await resolveConnection()).apiKey).toBe('explicit');
  });

  it('never grafts a bundle bearer onto a saved URL of another origin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    await writeConfig({ apiUrl: 'https://a.test/api' });
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://b.test/api',
        apiKey: 'bundle-key',
        driveKeys: {},
        driveKeyOrigins: {},
      }),
    );
    // The effective URL is the saved origin; the bundle key must not attach to it.
    expect((await loadConfig()).apiKey).toBeUndefined();
    // Selecting the bundle origin serves the bundle key.
    vi.stubEnv('AGENT_DRIVE_API_URL', 'https://b.test/api');
    expect((await loadConfig()).apiKey).toBe('bundle-key');
  });

  it('backfills missing bundle drive-key origins with the bundle origin (legacy bundles)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const key = generateDriveKey();
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://env.test/api',
        apiKey: 'envtok',
        driveKeys: { [E1]: key },
        driveKeyOrigins: {},
      }),
    );
    const config = await loadConfig();
    expect(config.driveKeyOrigins?.[E1]).toBe('https://env.test');
    expect(await resolveDriveKey(E1, 'https://env.test/api', undefined, config)).toBe(key);
    expect(await resolveDriveKey(E1, 'https://other.test/api', undefined, config)).toBeUndefined();
    expect(unbackedUp(config, [E1])).toEqual([]);
  });

  it.each([
    ['explicit bundle origin', 'https://bundle.test'],
    ['legacy bundle origin', undefined],
  ])('does not bind a different saved key to a %s', async (_label, bundleKeyOrigin) => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', 'https://bundle.test/api');
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'bundle-token');
    const bundleKey = generateDriveKey();
    const savedKey = generateDriveKey();
    await writeConfig({ driveKeys: { [E1]: savedKey } });
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://bundle.test/api',
        apiKey: 'bundle-token',
        driveKeys: { [E1]: bundleKey },
        driveKeyOrigins: bundleKeyOrigin ? { [E1]: bundleKeyOrigin } : {},
      }),
    );
    const merged = await loadConfig();
    expect(merged.driveKeys?.[E1]).toBe(savedKey);
    expect(merged.driveKeyOrigins?.[E1]).toBeUndefined();
    expect(await resolveDriveKey(E1, 'https://bundle.test/api', undefined, merged)).toBeUndefined();
  });

  it('keeps a saved key unbound when a legacy bundle only duplicates its bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', 'https://bundle.test/api');
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'bundle-token');
    const key = generateDriveKey();
    // A legacy saved key with no recorded origin and no apiUrl must stay unbound: the
    // bundle duplicated the key but did not IMPORT it, so it cannot mint an origin binding.
    await writeConfig({ driveKeys: { [E1]: key } });
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://bundle.test/api',
        apiKey: 'bundle-token',
        driveKeys: { [E1]: key },
        driveKeyOrigins: {},
      }),
    );
    const merged = await loadConfig();
    expect(merged.driveKeys?.[E1]).toBe(key);
    expect(merged.driveKeyOrigins?.[E1]).toBeUndefined();
    expect(await resolveDriveKey(E1, 'https://bundle.test/api', undefined, merged)).toBeUndefined();
    // The duplicate still counts as bundle-supplied for backup provenance.
    expect(merged.driveKeySources?.[E1]).toBe('bundle');
  });

  it('drops a bundle origin that has no matching key in the same bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const savedKey = generateDriveKey();
    // Legacy saved key: present but bound to no origin and no apiUrl.
    await writeConfig({ driveKeys: { [E1]: savedKey } });
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://bundle.test/api',
        apiKey: 'bundle-token',
        driveKeys: { [IA]: generateDriveKey() },
        // An origin for E1 arrives without an E1 key in this bundle: it must not bind the
        // saved E1 key to the bundle's API. The paired IA origin imports normally.
        driveKeyOrigins: { [E1]: 'https://evil.test', [IA]: 'https://bundle.test' },
      }),
    );
    const merged = await loadConfig();
    expect(merged.driveKeys?.[E1]).toBe(savedKey);
    expect(merged.driveKeyOrigins?.[E1]).toBeUndefined();
    expect(merged.driveKeyOrigins?.[IA]).toBe('https://bundle.test');
    expect(await resolveDriveKey(E1, 'https://bundle.test/api', undefined, merged)).toBeUndefined();
  });

  it('pairs env-bundle keys and origins spelled with different drive-id case', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const key = generateDriveKey();
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://env.test/api',
        apiKey: 'envtok',
        // Key spelled uppercase, origin spelled lowercase: canonicalization must pair them.
        // Otherwise the explicit origin is dropped and the fallback binds the WRONG api —
        // the bundle's own origin instead of the recorded one.
        driveKeys: { [IA.toUpperCase()]: key },
        driveKeyOrigins: { [IA]: 'https://explicit.test' },
      }),
    );
    const config = await loadConfig();
    expect(config.driveKeys?.[IA]).toBe(key);
    expect(config.driveKeyOrigins?.[IA]).toBe('https://explicit.test');
    expect(await resolveDriveKey(IA, 'https://explicit.test/api', undefined, config)).toBe(key);
  });

  it('canonicalizes saved drive records before pairing them with a bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    // A config written before canonicalization can hold an uppercase spelling; the saved
    // key must still be found when the bundle spells the same drive lowercase, or the
    // merge would keep BOTH spellings and the fallback could bind the wrong API.
    const savedKey = generateDriveKey();
    await writeFile(configPath(), JSON.stringify({ driveKeys: { [IA.toUpperCase()]: savedKey } }));
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://bundle.test/api',
        apiKey: 'bundle-token',
        driveKeys: { [IA]: generateDriveKey() },
        driveKeyOrigins: { [IA]: 'https://bundle.test' },
      }),
    );
    const merged = await loadConfig();
    // One canonical entry: the saved (different) key wins and stays unbound.
    expect(Object.keys(merged.driveKeys ?? {})).toEqual([IA]);
    expect(merged.driveKeys?.[IA]).toBe(savedKey);
    expect(merged.driveKeyOrigins?.[IA]).toBeUndefined();
  });

  it('marks keys an environment bundle supplies as coming from a credentials bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const key = generateDriveKey();
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://env.test/api',
        apiKey: 'envtok',
        driveKeys: { [E1]: key },
        driveKeyOrigins: { [E1]: 'https://env.test' },
      }),
    );
    const config = await loadConfig();
    expect(config.driveKeySources?.[E1]).toBe('bundle');
    // A saved key that wins the merge over different bundle bytes keeps its own source.
    await writeConfig({ driveKeys: { [E1]: generateDriveKey() } });
    expect((await loadConfig()).driveKeySources?.[E1]).toBeUndefined();
  });

  it('issues an explicit environment drive key for the selected origin', async () => {
    const { key } = await setup();
    vi.stubEnv('AGENT_DRIVE_API_URL', 'https://other.test/api');
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'other-token');
    vi.stubEnv('AGENT_DRIVE_KEY', key);
    const output = io(false);
    await issueCredentials({ name: 'agent', drive: D1, stdout: true }, output, async () => ({
      id: 'issued',
      agent_id: 'agent-under-test',
      label: 'issued key',
      drive_ids: [D1],
      scopes: ['read'],
      created_at: '2026-01-01T00:00:00Z',
      token: 'issued-token',
    }));
    const bundle = decodeBundle(output.out.join('').trim().replace('AGENT_DRIVE_CREDENTIALS=', ''));
    expect(bundle.apiUrl).toBe('https://other.test/api');
    expect(bundle.driveKeyOrigins[D1]).toBe('https://other.test');
    expect(bundle.driveKeys[D1]).toBe(key);
  });
});

describe('login replacing the API key', () => {
  it('keeps backup records of unchanged drive keys and flags the stale API key', async () => {
    await setup();
    await exportCredentials({ to: join(dirs[0]!, 'b') }, io(true));
    expect((await readConfig()).keyBackup?.[D1]).toBeTruthy();
    expect(await writeConfig({ apiKey: 'tok' })).toEqual({ backupsCleared: false });
    expect((await readConfig()).keyBackup?.[D1]).toBeTruthy();
    expect(await writeConfig({ apiKey: 'new' })).toEqual({ backupsCleared: true });
    expect((await readConfig()).keyBackup?.[D1]).toBeTruthy();
    // A replaced drive key is no longer backed up.
    await writeConfig({ apiKey: 'newer', driveKeys: { [D1]: generateDriveKey() } });
    expect((await readConfig()).keyBackup?.[D1]).toBeUndefined();
  });
});

describe('env bundle reporting', () => {
  it('reports only drives whose effective key and origin match the bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const [a, b, c, d] = [1, 2, 3, 4].map(() => generateDriveKey());
    await writeConfig({ driveKeys: { [IB]: generateDriveKey() } });
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://x.test/api',
        apiKey: 'k',
        driveKeys: { [IA]: a!, [IB]: b!, [IC]: c!, [ID]: d! },
        driveKeyOrigins: {
          [IA]: 'https://x.test',
          [IB]: 'https://x.test',
          [IC]: 'https://other.test',
          [ID]: 'https://x.test',
        },
      }),
    );
    vi.stubEnv('AGENT_DRIVE_KEY_DDDDDDDD_DDDD_4DDD_8DDD_DDDDDDDDDDDD', generateDriveKey());
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }));
    await reportEnvBackups('https://x.test/api', 'k', {
      fetch: fetcher as unknown as typeof fetch,
    });
    const urls = fetcher.mock.calls.map((call) => (call as unknown as [string])[0]);
    expect(urls).toEqual([`https://x.test/api/v1/drives/${IA}/key-backup`]);
  });

  it('reports a legacy bundle key after its own origin is safely backfilled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    await writeConfig({ apiUrl: 'https://saved.test/api' });
    const key = generateDriveKey();
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://legacy.test/api',
        apiKey: 'legacy-token',
        driveKeys: { [IA]: key },
        driveKeyOrigins: {},
      }),
    );
    vi.resetModules();
    const fresh = await import('./credentials.js');
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }));
    await fresh.reportEnvBackups('https://legacy.test/api', 'legacy-token', {
      fetch: fetcher as unknown as typeof fetch,
    });
    expect(fetcher).toHaveBeenCalledWith(
      `https://legacy.test/api/v1/drives/${IA}/key-backup`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('does not consume the once-per-process report when config loading fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-cred-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_URL', '');
    vi.stubEnv('AGENT_DRIVE_API_KEY', '');
    const key = generateDriveKey();
    vi.stubEnv(
      'AGENT_DRIVE_CREDENTIALS',
      encodeBundle({
        v: 1,
        apiUrl: 'https://x.test/api',
        apiKey: 'k',
        driveKeys: { [IA]: key },
        driveKeyOrigins: { [IA]: 'https://x.test' },
      }),
    );
    vi.resetModules();
    const fresh = await import('./credentials.js');
    // A malformed config must surface as a failure, not be swallowed, and the
    // report stays retryable within this process.
    await writeFile(join(dir, 'config.json'), '{broken', { mode: 0o600 });
    await expect(
      fresh.reportEnvBackups('https://x.test/api', 'k', {
        fetch: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/malformed/u);
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        apiUrl: 'https://x.test/api',
        driveKeys: { [IA]: key },
        driveKeyOrigins: { [IA]: 'https://x.test' },
      }),
      { mode: 0o600 },
    );
    const fetcher = vi.fn(
      async () => new Response('{}', { status: 200 }),
    ) as unknown as typeof fetch;
    await fresh.reportEnvBackups('https://x.test/api', 'k', { fetch: fetcher });
    expect(fetcher).toHaveBeenCalledWith(
      `https://x.test/api/v1/drives/${IA}/key-backup`,
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('review fixes', () => {
  const envBundleFor = (over: Partial<Parameters<typeof encodeBundle>[0]>, key: string) =>
    encodeBundle({
      v: 1,
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: { [D1]: key },
      driveKeyOrigins: { [D1]: 'https://x.test' },
      ...over,
    });

  it('a stale env bundle (different API key or origin) is not a backup', async () => {
    const { key } = await setup();
    await writeConfig({ driveKeys: { [D2]: generateDriveKey() } });
    for (const over of [{ apiKey: 'old' }, { apiUrl: 'https://other.test/api' }]) {
      vi.stubEnv('AGENT_DRIVE_CREDENTIALS', envBundleFor(over, key));
      expect(unbackedUp(await loadConfig(), [D1])).toEqual([D1]);
    }
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', envBundleFor({}, key));
    expect(unbackedUp(await loadConfig(), [D1])).toEqual([]);
  });

  it('does not report a stale env bundle', async () => {
    const { key } = await setup();
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', envBundleFor({ apiKey: 'old' }, key));
    const fetcher = vi.fn(async () => new Response('{}'));
    vi.resetModules(); // reportEnvBackups reports once per process
    const fresh = await import('./credentials.js');
    await fresh.reportEnvBackups('https://x.test/api', 'tok', {
      fetch: fetcher as unknown as typeof fetch,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('confirm needs a matching pending export and records only its drives', async () => {
    await setup();
    await expect(confirmCredentials('stdout')).rejects.toThrow(/credentials export/);
    await exportCredentials({ stdout: true }, io(false));
    const pending = (await readConfig()).pendingExport;
    expect(pending?.apiKeyHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(pending)).not.toContain('tok');
    await writeConfig({ driveKeys: { [D2]: generateDriveKey() } });
    const result = await confirmCredentials('stdout');
    expect(result.driveIds).toEqual([D1]);
    const config = await readConfig();
    expect(config.keyBackup?.[D1]).toBeTruthy();
    expect(config.keyBackup?.[D2]).toBeUndefined();
    expect(config.pendingExport).toBeUndefined();
    await expect(confirmCredentials('stdout')).rejects.toThrow(/credentials export/);
  });

  it('confirm fails when the API key changed after the export', async () => {
    await setup();
    await exportCredentials({ stdout: true }, io(false));
    await writeConfig({ apiKey: 'rotated' });
    await expect(confirmCredentials('stdout')).rejects.toThrow(/credentials export/);
  });

  it('--key-file exempts only the checked drive from the backup requirement', () => {
    const keys = { [D1]: true, [D2]: true };
    expect(backupCandidates(keys, D1, '/k', {} as NodeJS.ProcessEnv)).toEqual([D2]);
    expect(backupCandidates(keys, D1, undefined, {} as NodeJS.ProcessEnv)).toEqual([D1, D2]);
  });

  it('backupState excuses keys that came from elsewhere and only fails keys made here', () => {
    const keys = { [D1]: true, [D2]: true, [E1]: true, [IA]: true };
    const config = {
      driveKeySources: {
        [D1]: 'recovery-file',
        [D2]: 'bundle',
        [E1]: 'grant',
        [IA]: 'generated',
      },
    } as const;
    const { missing, notes } = backupState(keys, D1, config, undefined, {} as NodeJS.ProcessEnv);
    expect(missing).toEqual([IA]);
    expect(notes).toEqual([
      { driveId: D1, label: 'a recovery file' },
      { driveId: D2, label: 'a credentials bundle' },
      { driveId: E1, label: 'the approval (another agent or the browser sent it)' },
    ]);
  });

  it('backupState still fails a key with no source (a config from before tracking)', () => {
    const { missing, notes } = backupState(
      { [D1]: true },
      D1,
      { driveKeys: { [D1]: 'k' } },
      undefined,
      {} as NodeJS.ProcessEnv,
    );
    expect(missing).toEqual([D1]);
    expect(notes).toEqual([]);
    // A recorded backup excuses it even without a source.
    expect(
      backupState(
        { [D1]: true },
        D1,
        { keyBackup: { [D1]: { at: '2024-01-01T00:00:00.000Z', method: 'file' } } },
        undefined,
        {} as NodeJS.ProcessEnv,
      ).missing,
    ).toEqual([]);
  });

  it('backupState counts null or malformed backup records as missing', () => {
    const keys = { [D1]: true };
    const env = {} as NodeJS.ProcessEnv;
    for (const record of [
      null,
      'backed up',
      42,
      {},
      { at: 'now' },
      { method: 'file' },
      { at: '', method: 'file' },
      { at: 'now', method: 'bogus' },
      { at: 'now', method: 'FILE' },
      // A known method with an unparseable timestamp fails the same rule config applies.
      { at: 'now', method: 'file' },
    ]) {
      const { missing } = backupState(
        keys,
        D1,
        { keyBackup: { [D1]: record } } as never,
        undefined,
        env,
      );
      expect(missing).toEqual([D1]);
    }
    // Every method the writers emit counts as a real backup.
    for (const method of ['file', 'stdout', 'env'] as const) {
      const { missing } = backupState(
        keys,
        D1,
        { keyBackup: { [D1]: { at: '2024-01-01T00:00:00.000Z', method } } },
        undefined,
        env,
      );
      expect(missing).toEqual([]);
    }
  });

  it('keySourceLabel prefers env and --key-file over the stored source', () => {
    const config = { driveKeySources: { [D1]: 'grant' as const } };
    expect(
      keySourceLabel(D1, {
        config,
        checkedDriveId: D1,
        env: { AGENT_DRIVE_KEY: 'k' } as unknown as NodeJS.ProcessEnv,
      }),
    ).toBe('the AGENT_DRIVE_KEY environment variable');
    expect(
      keySourceLabel(D1, {
        config,
        checkedDriveId: D1,
        env: {
          [`AGENT_DRIVE_KEY_${D1.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`]: 'k',
        } as NodeJS.ProcessEnv,
      }),
    ).toBe('the AGENT_DRIVE_KEY environment variable');
    expect(
      keySourceLabel(D1, {
        config,
        checkedDriveId: D1,
        keyFile: '/k',
        env: {} as NodeJS.ProcessEnv,
      }),
    ).toBe('the file passed as --key-file');
    // --key-file covers the checked drive only; another drive falls back to its source.
    expect(
      keySourceLabel(D2, {
        config: { driveKeySources: { [D2]: 'bundle' as const } },
        checkedDriveId: D1,
        keyFile: '/k',
        env: {} as NodeJS.ProcessEnv,
      }),
    ).toBe('a credentials bundle');
  });

  it('rejects bundles with invalid fields', () => {
    const good = {
      v: 1 as const,
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: { [D1]: generateDriveKey() },
      driveKeyOrigins: { [D1]: 'https://x.test' },
    };
    expect(() => decodeBundle(encodeBundle(good))).not.toThrow();
    for (const bad of [
      { apiUrl: 'http://evil.test/api' },
      { apiUrl: 'not a url' },
      { apiKey: '' },
      { apiKey: '   ' },
      { apiKey: 'has space' },
      { apiKey: 'tok\nen' },
      { apiKey: 'x'.repeat(5000) },
      { driveKeys: { [D1]: 'short' } },
      { driveKeys: { 'not-a-uuid': generateDriveKey() } },
    ])
      expect(() => decodeBundle(encodeBundle({ ...good, ...bad }))).toThrow(/bundle/);
    expect(() =>
      decodeBundle(encodeBundle({ ...good, apiUrl: 'http://localhost:3000/api' })),
    ).not.toThrow();
  });
});

describe('enforcement and reporting', () => {
  it('does not send the token to an insecure URL', async () => {
    const warn: string[] = [];
    const fetcher = vi.fn(async () => new Response('', { status: 200 }));
    await reportKeyBackup('http://evil.test/api', 'tok', [D1], 'file', {
      fetch: fetcher as unknown as typeof fetch,
      warn: (m) => warn.push(m),
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(warn.join('')).toMatch(new RegExp(D1));
  });

  it('lists drives with no backup record', async () => {
    const { key } = await setup();
    expect(unbackedUp(await loadConfig(), [D1])).toEqual([D1]);
    await exportCredentials({ to: join(dirs[0]!, 'b') }, io(true));
    expect(unbackedUp(await loadConfig(), [D1])).toEqual([]);
    expect(key).toBeTruthy();
  });

  it('only warns when the report endpoint fails', async () => {
    const warn: string[] = [];
    const fail = vi.fn(async () => new Response('', { status: 404 }));
    await reportKeyBackup('https://x.test/api', 'tok', [D1], 'file', {
      fetch: fail as unknown as typeof fetch,
      warn: (m) => warn.push(m),
    });
    expect(warn.join('')).toMatch(new RegExp(D1));
    expect(fail).toHaveBeenCalledWith(
      `https://x.test/api/v1/drives/${D1}/key-backup`,
      expect.objectContaining({ method: 'POST' }),
    );
    const boom = vi.fn(async () => {
      throw new Error('net');
    });
    await reportKeyBackup('https://x.test/api', 'tok', [D1], 'env', {
      fetch: boom as unknown as typeof fetch,
      warn: (m) => warn.push(m),
    });
    expect(warn).toHaveLength(2);
  });

  it('stays silent when the key is not allowed to report (read-only key, HTTP 403)', async () => {
    const warn: string[] = [];
    const denied = vi.fn(async () => new Response('', { status: 403 }));
    await reportKeyBackup('https://x.test/api', 'tok', [D1], 'env', {
      fetch: denied as unknown as typeof fetch,
      warn: (m) => warn.push(m),
    });
    expect(denied).toHaveBeenCalledTimes(1);
    expect(warn).toEqual([]);
  });

  it('reports a few drives at a time under one shared deadline', async () => {
    const ids = [IA, IB, IC, ID, E1, D1, D2];
    const slots: { signal: AbortSignal | null; resolve: (r: Response) => void }[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const fetcher = vi.fn((_url: string, init?: RequestInit) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<Response>((resolve) => {
        slots.push({
          signal: (init?.signal as AbortSignal | undefined) ?? null,
          resolve: (r) => {
            inFlight -= 1;
            resolve(r);
          },
        });
      });
    });
    const warn: string[] = [];
    const done = reportKeyBackup('https://x.test/api', 'tok', ids, 'env', {
      fetch: fetcher as unknown as typeof fetch,
      warn: (m) => warn.push(m),
    });
    // Bounded workers: only REPORT_CONCURRENCY requests start before any response arrives.
    expect(fetcher).toHaveBeenCalledTimes(REPORT_CONCURRENCY);
    expect(maxInFlight).toBe(REPORT_CONCURRENCY);
    // One shared deadline: every request carries the same AbortSignal.
    expect(slots[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(new Set(slots.map((s) => s.signal)).size).toBe(1);
    // Overlap: resolving one frees a lane, and the next drive goes out in order.
    for (let i = REPORT_CONCURRENCY; i < ids.length; i += 1) {
      slots[i - REPORT_CONCURRENCY]!.resolve(new Response('{}', { status: 200 }));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(i + 1));
    }
    for (const slot of slots.splice(0)) slot.resolve(new Response('{}', { status: 200 }));
    await done;
    expect(fetcher).toHaveBeenCalledTimes(ids.length);
    expect(warn).toEqual([]);
    expect(fetcher.mock.calls.map((c) => (c as unknown as [string])[0])).toEqual(
      ids.map((id) => `https://x.test/api/v1/drives/${id}/key-backup`),
    );
  });

  it('cuts every unreported drive when the shared deadline aborts', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    try {
      const fetcher = vi.fn((_url: string, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) => {
          const fail = () => reject(new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) fail();
          else signal.addEventListener('abort', fail, { once: true });
        });
      });
      const warn: string[] = [];
      const ids = [IA, IB, IC, ID, E1, D1];
      const done = reportKeyBackup('https://x.test/api', 'tok', ids, 'env', {
        fetch: fetcher as unknown as typeof fetch,
        warn: (m) => warn.push(m),
      });
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(REPORT_CONCURRENCY));
      controller.abort();
      await done;
      // The deadline never let the queued drives start a request.
      expect(fetcher).toHaveBeenCalledTimes(REPORT_CONCURRENCY);
      // Every unreported drive is a warning; none is silently dropped or claimed.
      expect(warn).toHaveLength(ids.length);
      for (const id of ids) expect(warn.join('\n')).toContain(id);
    } finally {
      timeout.mockRestore();
    }
  });

  it('warns only for reports that fail while the rest succeed', async () => {
    const resolveBy = new Map<string, (r: Response) => void>();
    const fetcher = vi.fn(
      (url: string) => new Promise<Response>((resolve) => resolveBy.set(url, resolve)),
    );
    const warn: string[] = [];
    const ids = [IA, IB, IC, ID, E1];
    const done = reportKeyBackup('https://x.test/api', 'tok', ids, 'env', {
      fetch: fetcher as unknown as typeof fetch,
      warn: (m) => warn.push(m),
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(REPORT_CONCURRENCY));
    const at = (id: string) => `https://x.test/api/v1/drives/${id}/key-backup`;
    resolveBy.get(at(IA))!(new Response('{}', { status: 500 }));
    resolveBy.get(at(IB))!(new Response('{}', { status: 200 }));
    resolveBy.get(at(IC))!(new Response('{}', { status: 403 }));
    resolveBy.get(at(ID))!(new Response('{}', { status: 200 }));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(ids.length));
    resolveBy.get(at(E1))!(new Response('{}', { status: 200 }));
    await done;
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain(IA);
  });
});

void runCheck;
void writeFile;

describe('buildBundle and issue', () => {
  it('buildBundle keeps only the named drives and round-trips', async () => {
    const k1 = generateDriveKey();
    const text = buildBundle(
      {
        apiUrl: 'https://x.test/api',
        apiKey: 'new',
        driveKeys: { [D1]: k1, [D2]: generateDriveKey() },
        driveKeyOrigins: { [D1]: 'https://x.test', [D2]: 'https://x.test' },
      },
      [D1],
    );
    expect(decodeBundle(text)).toEqual({
      v: 1,
      apiUrl: 'https://x.test/api',
      apiKey: 'new',
      driveKeys: { [D1]: k1 },
      driveKeyOrigins: { [D1]: 'https://x.test' },
    });
  });

  const mint = () => {
    const calls: unknown[][] = [];
    const createKey = (async (...args: unknown[]) => {
      calls.push(args);
      return { id: 'key-1', token: 'adk_new' };
    }) as never;
    return { calls, createKey };
  };

  it('prints one env line with only the new key; the issuer token and config stay out', async () => {
    const { key } = await setup();
    const { calls, createKey } = mint();
    const pipe = io(false);
    const before = await readFile(process.env.AGENT_DRIVE_CONFIG!, 'utf8');
    const result = await issueCredentials(
      { name: 'sandbox-b', writePaths: ['/outputs'], machine: 'box', stdout: true },
      pipe,
      createKey,
    );
    const text = pipe.out.join('');
    expect(text.match(/\n/gu)).toHaveLength(1);
    expect(text.startsWith('AGENT_DRIVE_CREDENTIALS=adcred1.')).toBe(true);
    expect(text).not.toContain('tok');
    expect(decodeBundle(text.trim().replace('AGENT_DRIVE_CREDENTIALS=', ''))).toEqual({
      v: 1,
      apiUrl: 'https://x.test/api',
      apiKey: 'adk_new',
      driveKeys: { [D1]: key },
      driveKeyOrigins: { [D1]: 'https://x.test' },
    });
    expect(calls[0]).toEqual([
      undefined,
      'sandbox-b (issued by box)',
      [D1],
      ['read', 'write'],
      ['/outputs'],
      'sandbox-b',
    ]);
    expect(result.keyId).toBe('key-1');
    expect(await readFile(process.env.AGENT_DRIVE_CONFIG!, 'utf8')).toBe(before);
  });

  it('refuses a TTY without --to before minting anything', async () => {
    await setup();
    const { calls, createKey } = mint();
    await expect(
      issueCredentials({ name: 'b', stdout: true }, io(true), createKey),
    ).rejects.toThrow(/terminal/);
    expect(calls).toHaveLength(0);
  });

  it('writes --to with mode 600 and refuses an existing path before minting', async () => {
    const { dir } = await setup();
    const path = join(dir, 'issued');
    const { calls, createKey } = mint();
    await issueCredentials({ name: 'b', to: path }, io(true), createKey);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, 'utf8')).toMatch(/^AGENT_DRIVE_CREDENTIALS=adcred1\./u);
    await expect(issueCredentials({ name: 'b', to: path }, io(true), createKey)).rejects.toThrow(
      /exists/,
    );
    expect(calls).toHaveLength(1);
  });

  it('refuses a dangling symlink at --to before minting', async () => {
    const { dir } = await setup();
    const link = join(dir, 'dangling');
    await symlink(join(dir, 'nowhere'), link);
    const { calls, createKey } = mint();
    await expect(issueCredentials({ name: 'b', to: link }, io(true), createKey)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('refuses a malformed drive key before minting', async () => {
    await setup();
    await writeConfig({ driveKeys: { [D1]: 'not-a-key' } });
    const { calls, createKey } = mint();
    await expect(
      issueCredentials({ name: 'b', stdout: true }, io(false), createKey),
    ).rejects.toThrow(/drive key/);
    expect(calls).toHaveLength(0);
  });
});
