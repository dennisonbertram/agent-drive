import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertTrustedStagingParent,
  ensurePrivateDirectory,
  type PrivateDirectoryCommandRunner,
} from './private-directory.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-privdir-'));
  dirs.push(dir);
  return dir;
}

const WINDOWS_SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';

type RecordedCall = { command: string; args: readonly string[]; env: NodeJS.ProcessEnv };

function fakeAclRunner(
  handler: (call: RecordedCall) => { stdout?: string; stderr?: string } | Error,
) {
  const calls: RecordedCall[] = [];
  const run: PrivateDirectoryCommandRunner = async (command, args, env) => {
    const call = { command, args, env };
    calls.push(call);
    const result = handler(call);
    if (result instanceof Error) throw result;
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { calls, run };
}

function windowsRunner(overrides: {
  whoamiStdout?: string;
  aceLines?: string;
  failOn?: 'whoami' | 'icacls' | 'powershell';
}) {
  return fakeAclRunner((call) => {
    const exe = call.command.split(/[\\/]/u).pop();
    if (exe === 'whoami.exe') {
      if (overrides.failOn === 'whoami') return new Error('whoami failed');
      return { stdout: overrides.whoamiStdout ?? `"HOST\\user","${WINDOWS_SID}"` };
    }
    if (exe === 'icacls.exe') {
      if (overrides.failOn === 'icacls') return new Error('icacls failed');
      return { stdout: 'processed file' };
    }
    if (overrides.failOn === 'powershell') return new Error('powershell failed');
    return {
      stdout: overrides.aceLines ?? `${WINDOWS_SID}|Allow|False|FullControl\r\n`,
    };
  });
}

describe('ensurePrivateDirectory POSIX', () => {
  it('creates a missing directory with mode 0700', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    await ensurePrivateDirectory(target);
    const info = await lstat(target);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o777).toBe(0o700);
  });

  it('tightens an existing over-permissive directory to 0700', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    await mkdir(target, { mode: 0o755 });
    await chmod(target, 0o755);
    await ensurePrivateDirectory(target);
    expect((await lstat(target)).mode & 0o777).toBe(0o700);
  });

  it('rejects a symlinked path', async () => {
    const dir = await tempDir();
    const real = join(dir, 'real');
    await mkdir(real);
    const link = join(dir, 'link');
    await symlink(real, link);
    await expect(ensurePrivateDirectory(link)).rejects.toThrow(/not a real directory/u);
  });

  it('rejects a regular file', async () => {
    const dir = await tempDir();
    const file = join(dir, 'file');
    await writeFile(file, 'x');
    await expect(ensurePrivateDirectory(file)).rejects.toThrow(/not a real directory/u);
  });
});

describe('ensurePrivateDirectory Windows', () => {
  it('sets then verifies a current-user-only DACL', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { calls, run } = windowsRunner({});
    await ensurePrivateDirectory(target, { platform: 'win32', run });
    expect(calls.map((c) => c.command.split(/[\\/]/u).pop())).toEqual([
      'whoami.exe',
      'icacls.exe',
      'powershell.exe',
    ]);
    const icacls = calls[1];
    expect(icacls?.args).toContain('/inheritance:r');
    expect(icacls?.args).toContain('/grant:r');
    expect(icacls?.args).toContain(`*${WINDOWS_SID}:(OI)(CI)F`);
    const ps = calls[2];
    expect(ps?.args).toContain('-NoProfile');
    expect(ps?.args).toContain('-NonInteractive');
    expect(ps?.args.at(-1)).toBe(target);
  });

  it('passes paths as arguments, never through a shell', async () => {
    const dir = await tempDir();
    const target = join(dir, 'stag;ing');
    const { calls, run } = windowsRunner({});
    await ensurePrivateDirectory(target, { platform: 'win32', run });
    const icacls = calls.find((c) => c.command.endsWith('icacls.exe'));
    expect(icacls?.args[0]).toBe(target);
  });

  it('strips AGENT_DRIVE_* and unrelated secrets from the child environment', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    process.env.AGENT_DRIVE_UNIT_TEST_SECRET = 'super-secret';
    process.env.UNRELATED_SECRET = 'also-secret';
    try {
      const { calls, run } = windowsRunner({});
      await ensurePrivateDirectory(target, { platform: 'win32', run });
      for (const call of calls) {
        expect(call.env.AGENT_DRIVE_UNIT_TEST_SECRET).toBeUndefined();
        expect(call.env.UNRELATED_SECRET).toBeUndefined();
        for (const key of Object.keys(call.env)) {
          expect([
            'SystemRoot',
            'windir',
            'SYSTEMDRIVE',
            'PATH',
            'PATHEXT',
            'COMSPEC',
            'TEMP',
            'TMP',
            'USERPROFILE',
            'HOMEDRIVE',
            'HOMEPATH',
            'OS',
          ]).toContain(key);
        }
      }
    } finally {
      delete process.env.AGENT_DRIVE_UNIT_TEST_SECRET;
      delete process.env.UNRELATED_SECRET;
    }
  });

  it('fails closed when the verified DACL grants another principal', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { run } = windowsRunner({
      aceLines: `${WINDOWS_SID}|Allow|False|FullControl\r\nS-1-5-18|Allow|False|FullControl\r\n`,
    });
    await expect(ensurePrivateDirectory(target, { platform: 'win32', run })).rejects.toThrow(
      /more than the current user/u,
    );
  });

  it('fails closed on an inherited or non-Allow ACE', async () => {
    const dir = await tempDir();
    for (const aceLines of [
      `${WINDOWS_SID}|Allow|True|FullControl\r\n`,
      `${WINDOWS_SID}|Deny|False|FullControl\r\n`,
    ]) {
      const target = join(dir, `staging-${aceLines.length}`);
      const { run } = windowsRunner({ aceLines });
      await expect(ensurePrivateDirectory(target, { platform: 'win32', run })).rejects.toThrow(
        /more than the current user/u,
      );
    }
  });

  it('fails closed when the DACL cannot be read back', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { run } = windowsRunner({ aceLines: '' });
    await expect(ensurePrivateDirectory(target, { platform: 'win32', run })).rejects.toThrow(
      /could not be verified/u,
    );
  });

  it('fails closed when whoami cannot produce a SID', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { run } = windowsRunner({ whoamiStdout: 'no sid here' });
    await expect(ensurePrivateDirectory(target, { platform: 'win32', run })).rejects.toThrow(
      /current user SID/u,
    );
  });

  it.each(['whoami', 'icacls', 'powershell'] as const)(
    'propagates a %s command failure',
    async (failOn) => {
      const dir = await tempDir();
      const target = join(dir, 'staging');
      const { run } = windowsRunner({ failOn });
      await expect(ensurePrivateDirectory(target, { platform: 'win32', run })).rejects.toThrow();
    },
  );
});

describe('assertTrustedStagingParent POSIX', () => {
  it('accepts an owner-only parent', async () => {
    const dir = await tempDir();
    await assertTrustedStagingParent(dir);
    const open = join(dir, 'open');
    await mkdir(open);
    await chmod(open, 0o755);
    await assertTrustedStagingParent(open);
  });

  it('rejects a world-writable non-sticky parent', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o777);
    await expect(assertTrustedStagingParent(shared)).rejects.toThrow(/shared writable/u);
  });

  it('rejects a group-writable non-sticky parent', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o770);
    await expect(assertTrustedStagingParent(shared)).rejects.toThrow(/shared writable/u);
  });

  it('accepts a sticky shared parent owned by the current user', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o1777);
    await assertTrustedStagingParent(shared);
  });

  it('rejects a trusted directory nested under a shared-writable ancestor', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o777);
    const privateChild = join(shared, 'private');
    await mkdir(privateChild);
    await chmod(privateChild, 0o700);
    // The leaf is owner-only, but the shared ancestor can rename it — the whole chain fails.
    await expect(assertTrustedStagingParent(privateChild)).rejects.toThrow(/shared writable/u);
  });
});

describe('assertTrustedStagingParent Windows', () => {
  // FileSystemRights decimals: 2032127 = FullControl, 1179817 = read/execute-only set.
  const FULL = '2032127';
  const READ_ONLY = '1179817';

  // The chain script emits "DIR|<path>|<ownerSid>" then "ACE|<path>|<sid>|<type>|<rights>"
  // per directory, leaf first. The first level's dir must equal the path under test.
  function chainFixture(levels: { dir: string; owner: string; aces: string }[]) {
    return levels
      .map(
        (level) =>
          `DIR|${level.dir}|${level.owner}\r\n` +
          level.aces
            .split('\n')
            .filter(Boolean)
            .map((ace) => `ACE|${level.dir}|${ace}`)
            .join('\r\n'),
      )
      .join('\r\n');
  }

  it('accepts a chain whose write ACEs belong only to trusted principals', async () => {
    const dir = await tempDir();
    const ancestor = join(dir, '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [
            `${WINDOWS_SID}|Allow|${FULL}`,
            'S-1-5-18|Allow|2032127',
            'S-1-5-32-544|Allow|2032127',
            `S-1-1-0|Allow|${READ_ONLY}`,
          ].join('\n'),
        },
        {
          dir: ancestor,
          owner: 'S-1-5-18',
          aces: `${WINDOWS_SID}|Allow|${FULL}\nS-1-5-18|Allow|2032127`,
        },
      ]),
    });
    await assertTrustedStagingParent(dir, { platform: 'win32', run });
  });

  it('rejects a parent granting write rights to an untrusted principal', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: `${WINDOWS_SID}|Allow|${FULL}\nS-1-1-0|Allow|${FULL}`,
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('rejects when an ANCESTOR grants write rights to an untrusted principal', async () => {
    const dir = await tempDir();
    const ancestor = join(dir, '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        {
          dir: ancestor,
          owner: 'S-1-5-18',
          aces: `S-1-5-18|Allow|2032127\nS-1-1-0|Allow|${FULL}`,
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('rejects a directory owned by an untrusted principal even with a clean DACL', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: 'S-1-5-21-999-888-777-1001',
          aces: `${WINDOWS_SID}|Allow|${FULL}`,
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /could not be verified/u,
    );
  });

  it('rejects when the chain cannot be read back', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({ aceLines: '' });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /could not be verified/u,
    );
  });
});
