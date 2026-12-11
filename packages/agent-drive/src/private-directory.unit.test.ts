import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertDarwinFilePrivate,
  assertPosixTrustedDirectory,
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

type RecordedCall = {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  options?: { cwd?: string };
};

function fakeAclRunner(
  handler: (call: RecordedCall) => { stdout?: string; stderr?: string } | Error,
) {
  const calls: RecordedCall[] = [];
  const run: PrivateDirectoryCommandRunner = async (command, args, env, options) => {
    const call = { command, args, env, ...(options === undefined ? {} : { options }) };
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
    // The path travels through a fixed environment variable, never as a -Command argument:
    // a pathname is data, and $args parsing after -Command has quoting edge cases.
    expect(ps?.args).not.toContain(target);
    expect(ps?.env.AGENT_DRIVE_ACL_TARGET).toBe(target);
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
            // The one deliberate exception: the ACL target path itself, passed as data.
            'AGENT_DRIVE_ACL_TARGET',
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

describe('assertPosixTrustedDirectory', () => {
  const euid = process.geteuid?.() ?? process.getuid?.() ?? 0;

  it('rejects a 0755 directory owned by another user even without write bits', () => {
    // A foreign owner can chmod the directory writable later and then rename staging entries.
    expect(() => assertPosixTrustedDirectory('/x', { uid: 9999, mode: 0o40755 })).toThrow(
      /not owned by root or the current user/u,
    );
  });

  it('accepts a 0755 directory owned by root or the effective user', () => {
    expect(() => assertPosixTrustedDirectory('/x', { uid: 0, mode: 0o40755 })).not.toThrow();
    expect(() => assertPosixTrustedDirectory('/x', { uid: euid, mode: 0o40755 })).not.toThrow();
  });

  it('rejects a sticky shared directory owned by another user', () => {
    expect(() => assertPosixTrustedDirectory('/x', { uid: 9999, mode: 0o41777 })).toThrow(
      /not owned by root or the current user/u,
    );
  });
});

describe('ensurePrivateDirectory macOS', () => {
  function darwinRunner(aclStdout: string) {
    return fakeAclRunner((call) => {
      const exe = call.command.split('/').pop();
      if (exe === 'chmod') return { stdout: '' };
      if (exe === 'ls') return { stdout: aclStdout };
      return { stdout: '' };
    });
  }

  it('strips inherited ACLs with chmod -N, then requires a clean read-back', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { calls, run } = darwinRunner(`drwx------  2 user  staff  64 Jan  1 00:00 ${target}\n`);
    await ensurePrivateDirectory(target, { platform: 'darwin', run });
    const chmodCall = calls.find((c) => c.command === '/bin/chmod');
    expect(chmodCall?.args).toEqual(['-N', target]);
    const lsCall = calls.find((c) => c.command === '/bin/ls');
    // `ls -led .` runs with the target as the child's cwd, so the listing header carries
    // the fixed name "." — a pathname with a newline (or any byte) can never split it.
    expect(lsCall?.args).toEqual(['-led', '.']);
    expect(lsCall?.options?.cwd).toBe(target);
  });

  it('fails closed when an ACL survives chmod -N', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { run } = darwinRunner(
      `drwx------@ 3 user  staff  96 Jan  1 00:00 ${target}\n` + ' 0: group:everyone deny delete\n',
    );
    // A deny ACE still counts as a retained ACL entry: chmod -N must leave zero ACEs.
    await expect(ensurePrivateDirectory(target, { platform: 'darwin', run })).rejects.toThrow(
      /retains ACL entries/u,
    );
  });

  it('fails closed on a numbered ACL entry the parser does not recognize', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { run } = darwinRunner(
      `drwx------@ 3 user  staff  96 Jan  1 00:00 ${target}\n` + ' 0: user:mallory allow\n',
    );
    // "0: user:mallory allow" with no rights list matches neither known ACE form: an
    // unrecognized numbered entry must reject, never be silently ignored.
    await expect(ensurePrivateDirectory(target, { platform: 'darwin', run })).rejects.toThrow(
      /Unrecognized ACL entry/u,
    );
  });

  it('fails closed on empty or headerless ls output instead of reporting zero ACEs', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    for (const stdout of ['', 'total 0\n', 'not a directory listing\n']) {
      const { run } = darwinRunner(stdout);
      // An empty or unrecognized read-back is not a verified "no ACLs" result.
      await expect(ensurePrivateDirectory(target, { platform: 'darwin', run })).rejects.toThrow(
        /Unrecognized directory listing/u,
      );
    }
  });

  it('fails closed on an unrecognized line alongside a valid header', async () => {
    const dir = await tempDir();
    const target = join(dir, 'staging');
    const { run } = darwinRunner(
      `drwx------@ 3 user  staff  96 Jan  1 00:00 ${target}\n` + 'unexpected trailing output\n',
    );
    await expect(ensurePrivateDirectory(target, { platform: 'darwin', run })).rejects.toThrow(
      /Unrecognized ACL entry/u,
    );
  });
});

describe('assertTrustedStagingParent macOS', () => {
  // stat() runs for real against a mkdtemp directory (0700, current user); only the ACL
  // read-back is faked, keeping the test deterministic on any host.
  function darwinAclRunner(aclStdout: string) {
    return fakeAclRunner((call) => {
      const exe = call.command.split('/').pop();
      if (exe === 'ls') return { stdout: aclStdout };
      return { stdout: '' };
    });
  }

  it('rejects an Allow ACE granting entry tampering to an untrusted principal', async () => {
    const dir = await tempDir();
    const { run } = darwinAclRunner(
      `drwx------  2 user  staff  64 Jan  1 00:00 ${dir}\n` +
        ' 0: group:everyone allow add_file,delete_child\n',
    );
    await expect(assertTrustedStagingParent(dir, { platform: 'darwin', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('accepts deny ACEs, read-only Allow ACEs, and dangerous rights held by root', async () => {
    const dir = await tempDir();
    const { run } = darwinAclRunner(
      `drwx------@ 4 user  staff  128 Jan  1 00:00 ${dir}\n` +
        ' 0: group:everyone deny delete\n' +
        ' 1: user:root allow add_file,delete_child\n' +
        ' 2: group:staff allow list,search,readattr\n',
    );
    await assertTrustedStagingParent(dir, { platform: 'darwin', run });
  });

  it('rejects a numbered ACL entry the parser does not recognize', async () => {
    const dir = await tempDir();
    const { run } = darwinAclRunner(
      `drwx------@ 4 user  staff  128 Jan  1 00:00 ${dir}\n` + ' 0: user:mallory\n',
    );
    // A numbered entry with no recognizable ACE form must fail closed rather than be
    // silently skipped — an ACE this parser cannot read is an ACE it cannot clear.
    await expect(assertTrustedStagingParent(dir, { platform: 'darwin', run })).rejects.toThrow(
      /Unrecognized ACL entry/u,
    );
  });

  it('rejects empty or headerless ls output instead of reporting zero ACEs', async () => {
    const dir = await tempDir();
    const { run } = darwinAclRunner('');
    // Every ancestor's ACL read-back goes through the same parser: an empty listing is not
    // a verified "no ACEs" result and must fail closed.
    await expect(assertTrustedStagingParent(dir, { platform: 'darwin', run })).rejects.toThrow(
      /Unrecognized directory listing/u,
    );
  });

  it('reads ACLs for a directory whose name contains a newline', async () => {
    // `ls -led` runs with "." as the operand and the directory as the child's cwd, so the
    // listing header can never carry the raw pathname. Echoing the operand into the header
    // reproduces what ls prints: the pre-fix path form would split the header at the
    // newline and fail the parser; the cwd form prints the fixed ".".
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-privdir-\n'));
    dirs.push(dir);
    const { calls, run } = fakeAclRunner((call) => {
      if (call.command !== '/bin/ls') return { stdout: '' };
      return {
        stdout: `drwx------  2 user  staff  64 Jan  1 00:00 ${call.args.at(-1)}\n`,
      };
    });
    await assertTrustedStagingParent(dir, { platform: 'darwin', run });
    const lsCalls = calls.filter((c) => c.command === '/bin/ls');
    expect(lsCalls.length).toBeGreaterThan(0);
    expect(lsCalls[0]?.args).toEqual(['-led', '.']);
    expect(lsCalls[0]?.options?.cwd).toBe(dir);
    for (const call of lsCalls) expect(call.args).toEqual(['-led', '.']);
  });
});

describe('assertDarwinFilePrivate', () => {
  const fileListing = (aces: string) =>
    fakeAclRunner(() => ({
      stdout: `-rw-------+ 1 user  staff  0 Jan  1 00:00 out.txt\n${aces}`,
    })).run;

  it('accepts inherited grants to the current user and rejects them for others', async () => {
    // macOS prints `inherited` between the principal and the action.
    const me = userInfo().username;
    await assertDarwinFilePrivate('/tmp', 'out.txt', {
      run: fileListing(` 0: user:${me} inherited allow read\n`),
    });
    await expect(
      assertDarwinFilePrivate('/tmp', 'out.txt', {
        run: fileListing(' 0: group:everyone inherited allow read\n'),
      }),
    ).rejects.toThrow(/another principal: .*\(group:everyone\)$/u);
  });

  it.runIf(process.platform === 'darwin')(
    'reads the ACL of a real file whose name contains a newline',
    async () => {
      const dir = await tempDir();
      await writeFile(join(dir, 'a\nb'), '');
      await assertDarwinFilePrivate(dir, 'a\nb');
    },
  );
});

describe('assertTrustedStagingParent POSIX', () => {
  // These tests exercise the POSIX uid/mode chain only: an explicit non-darwin platform keeps
  // the Darwin ACL runner out of the path even when the suite runs on macOS, where the
  // host default would otherwise add `ls -le` read-backs for every ancestor.
  const posix = { platform: 'linux' as const };

  it('accepts an owner-only parent', async () => {
    const dir = await tempDir();
    await assertTrustedStagingParent(dir, posix);
    const open = join(dir, 'open');
    await mkdir(open);
    await chmod(open, 0o755);
    await assertTrustedStagingParent(open, posix);
  });

  it('rejects a world-writable non-sticky parent', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o777);
    await expect(assertTrustedStagingParent(shared, posix)).rejects.toThrow(/shared writable/u);
  });

  it('rejects a group-writable non-sticky parent', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o770);
    await expect(assertTrustedStagingParent(shared, posix)).rejects.toThrow(/shared writable/u);
  });

  it('accepts a sticky shared parent owned by the current user', async () => {
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o1777);
    await assertTrustedStagingParent(shared, posix);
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
    await expect(assertTrustedStagingParent(privateChild, posix)).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('never invokes the command runner for ACL reads on POSIX platforms', async () => {
    const dir = await tempDir();
    let invoked = 0;
    const run: PrivateDirectoryCommandRunner = async () => {
      invoked += 1;
      return { stdout: '', stderr: '' };
    };
    // POSIX trust is proven by stat() ownership/mode alone: no ls/icacls/powershell runner
    // call may happen for any directory in the chain.
    await assertTrustedStagingParent(dir, { platform: 'linux', run });
    expect(invoked).toBe(0);
  });
});

describe('assertTrustedStagingParent Windows', () => {
  // FileSystemRights decimals: 2032127 = FullControl, 1179817 = read/execute-only set.
  const FULL = '2032127';
  const READ_ONLY = '1179817';

  // The chain script emits "DIR|<path>|<ownerSid>|<AreAccessRulesProtected>" then
  // "ACE|<path>|<sid>|<type>|<rights>|<inheritance>|<propagation>" per directory, leaf
  // first. The first level's dir must equal the path under test. ACE entries may be
  // written as the short "sid|type|rights" form (defaults to inheritance=3, propagation=0
  // — applies to the directory itself) or the full five-field form to exercise flag
  // handling. `protected` marks a DACL that does not inherit from its parent, which cuts
  // off every ACE above it.
  function chainFixture(
    levels: { dir: string; owner: string; aces: string; protected?: boolean }[],
  ) {
    return levels
      .map(
        (level) =>
          `DIR|${level.dir}|${level.owner}|${level.protected === true ? 'True' : 'False'}\r\n` +
          level.aces
            .split('\n')
            .filter(Boolean)
            .map((ace) => {
              const fields = ace.split('|').length;
              return `ACE|${level.dir}|${fields === 3 ? `${ace}|3|0` : ace}`;
            })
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

  it('ignores inherit-only ACEs that cannot expose the staging directory', async () => {
    const dir = await tempDir();
    // CREATOR OWNER (OI)(CI)(IO) resolves to this process's user on the staging directory
    // itself, and a read-only Everyone grant cannot tamper with entries — neither can
    // expose plaintext, so both are ignored.
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [
            `${WINDOWS_SID}|Allow|${FULL}`,
            'S-1-3-0|Allow|2032127|3|2', // CREATOR OWNER, inherit-only
            `S-1-1-0|Allow|${READ_ONLY}|3|2`, // Everyone, inherit-only, read-only
          ].join('\n'),
        },
      ]),
    });
    await assertTrustedStagingParent(dir, { platform: 'win32', run });
  });

  it('rejects an inherit-only untrusted write ACE children would inherit', async () => {
    const dir = await tempDir();
    // An (OI)(CI)(IO) Everyone/full-control entry does not apply to THIS directory, but a
    // staging directory created beneath it inherits the grant before any icacls reset can
    // run — a plaintext exposure window. Inheritable untrusted write rights must reject.
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [
            `${WINDOWS_SID}|Allow|${FULL}`,
            'S-1-1-0|Allow|2032127|3|2', // Everyone, inherit-only, full control
          ].join('\n'),
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('rejects an inherit-only CREATOR GROUP write ACE children would inherit', async () => {
    const dir = await tempDir();
    // CREATOR GROUP (S-1-3-1) names the staging creator's primary group — potentially other
    // users — so unlike CREATOR OWNER it is not trusted on inherited rights.
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [
            `${WINDOWS_SID}|Allow|${FULL}`,
            'S-1-3-1|Allow|2032127|3|2', // CREATOR GROUP, inherit-only, full control
          ].join('\n'),
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('still rejects an applicable untrusted write ACE alongside inherit-only ones', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [
            `${WINDOWS_SID}|Allow|${FULL}`,
            'S-1-3-0|Allow|2032127|3|2', // inherit-only: skipped
            'S-1-1-0|Allow|2032127|3|0', // applies to this directory: rejected
          ].join('\n'),
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('fails closed when ACE propagation flags cannot be parsed', async () => {
    const dir = await tempDir();
    // Unparseable flags mean the ACE's scope is unknown: it is assumed applicable, so an
    // untrusted write grant still rejects rather than slipping through as inherit-only.
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: `${WINDOWS_SID}|Allow|${FULL}\nS-1-1-0|Allow|2032127|bogus|0`,
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('does not reject a distant inherit-only ACE a protected descendant blocks', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const grandparent = join(dir, '..', '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        // A protected DACL never inherited the grandparent's ACEs, so they cannot reach
        // the leaf — and therefore cannot reach a staging directory created beneath it.
        { dir: middle, owner: 'S-1-5-18', protected: true, aces: 'S-1-5-18|Allow|2032127' },
        {
          dir: grandparent,
          owner: 'S-1-5-18',
          aces: `S-1-5-18|Allow|2032127\nS-1-1-0|Allow|2032127|3|2`,
        },
      ]),
    });
    await assertTrustedStagingParent(dir, { platform: 'win32', run });
  });

  it('still rejects the same distant inherit-only ACE when descendants inherit', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const grandparent = join(dir, '..', '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        { dir: middle, owner: 'S-1-5-18', aces: 'S-1-5-18|Allow|2032127' },
        {
          dir: grandparent,
          owner: 'S-1-5-18',
          aces: `S-1-5-18|Allow|2032127\nS-1-1-0|Allow|2032127|3|2`,
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('still rejects an inherit-only untrusted ACE on the protected directory itself', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        // Protection blocks ACEs inherited FROM above; the protected directory's own
        // explicit ACEs still sit on its DACL and still propagate to the leaf.
        {
          dir: middle,
          owner: 'S-1-5-18',
          protected: true,
          aces: `S-1-5-18|Allow|2032127\nS-1-1-0|Allow|2032127|3|2`,
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('a protected leaf blocks every inherited ACE from its ancestors', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const grandparent = join(dir, '..', '..');
    // (OI)(IO) Everyone/FullControl on both ancestors: inherit-only, so not effective on the
    // directory listing it, and ObjectInherit without ContainerInherit passes through each
    // container below only as another inherit-only copy — never effective on the middle
    // directory. Unblocked it would land on files inside staging; the leaf's protected DACL
    // stops it. (A ContainerInherit grant would instead be EFFECTIVE on the middle directory —
    // FullControl there lets Everyone replace the leaf — and must reject regardless; see the
    // companion assertion below.)
    const chain = (leafProtected: boolean, ancestorAce: string) =>
      chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          protected: leafProtected,
          aces: `${WINDOWS_SID}|Allow|${FULL}`,
        },
        { dir: middle, owner: 'S-1-5-18', aces: `S-1-5-18|Allow|2032127\n${ancestorAce}` },
        { dir: grandparent, owner: 'S-1-5-18', aces: `S-1-5-18|Allow|2032127\n${ancestorAce}` },
      ]);
    const objectInheritOnly = 'S-1-1-0|Allow|2032127|2|2';
    await assertTrustedStagingParent(dir, {
      platform: 'win32',
      run: windowsRunner({ aceLines: chain(true, objectInheritOnly) }).run,
    });
    // The same chain without the protected leaf exposes files inside staging.
    await expect(
      assertTrustedStagingParent(dir, {
        platform: 'win32',
        run: windowsRunner({ aceLines: chain(false, objectInheritOnly) }).run,
      }),
    ).rejects.toThrow(/shared writable/u);
    // Protection of the leaf does not excuse a grant effective on an ancestor that can
    // replace the leaf: grandparent (OI)(CI)(IO) FullControl is effective on the middle dir.
    await expect(
      assertTrustedStagingParent(dir, {
        platform: 'win32',
        run: windowsRunner({ aceLines: chain(true, 'S-1-1-0|Allow|2032127|3|2') }).run,
      }),
    ).rejects.toThrow(/shared writable/u);
  });

  it('accepts a distant inherit-only ACE whose flags cannot reach staging', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const grandparent = join(dir, '..', '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        { dir: middle, owner: 'S-1-5-18', aces: 'S-1-5-18|Allow|2032127' },
        {
          dir: grandparent,
          owner: 'S-1-5-18',
          aces: [
            'S-1-5-18|Allow|2032127',
            // (OI)(IO)(NP): ObjectInherit reaches leaf objects only, and NoPropagateInherit
            // cuts that reach to files directly inside the grandparent — never files
            // inside a staging subdirectory two levels down. Cannot expose plaintext.
            'S-1-1-0|Allow|2032127|2|3',
          ].join('\n'),
        },
      ]),
    });
    await assertTrustedStagingParent(dir, { platform: 'win32', run });
  });

  // An (OI)(IO)(NP) grant on the staging parent never reaches staging (a container) or its
  // files (grandchildren), but it IS effective on files directly inside the parent — the
  // download's open directory marker. Rights that can delete, replace, or re-permission that
  // marker reject; data/attribute writes on an empty marker are harmless.
  it.each([
    ['FullControl', 2032127, true],
    ['Delete', 0x10000, true],
    ['ChangePermissions', 0x40000, true],
    ['TakeOwnership', 0x80000, true],
    ['GenericAll', 0x10000000, true],
    ['Write (data and attributes only)', 278, false],
  ] as const)(
    'checks an ObjectInherit+NoPropagate %s ACE on the staging parent against its marker',
    async (_label, rights, rejects) => {
      const dir = await tempDir();
      const { run } = windowsRunner({
        aceLines: chainFixture([
          {
            dir,
            owner: WINDOWS_SID,
            aces: [`${WINDOWS_SID}|Allow|${FULL}`, `S-1-1-0|Allow|${rights}|2|3`].join('\n'),
          },
        ]),
      });
      const check = assertTrustedStagingParent(dir, { platform: 'win32', run });
      if (rejects) await expect(check).rejects.toThrow(/shared writable/u);
      else await check;
    },
  );

  it('rejects an unbounded ObjectInherit ACE that reaches files inside staging', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const grandparent = join(dir, '..', '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        { dir: middle, owner: 'S-1-5-18', aces: 'S-1-5-18|Allow|2032127' },
        {
          dir: grandparent,
          owner: 'S-1-5-18',
          aces: [
            'S-1-5-18|Allow|2032127',
            // (OI)(IO) without NP propagates to leaf objects at every depth — including
            // files created inside the staging directory before its DACL is reset.
            'S-1-1-0|Allow|2032127|2|2',
          ].join('\n'),
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('rejects a ContainerInherit+NoPropagate ACE that lands on a chain directory', async () => {
    const dir = await tempDir();
    const middle = join(dir, '..');
    const grandparent = join(dir, '..', '..');
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        { dir: middle, owner: 'S-1-5-18', aces: 'S-1-5-18|Allow|2032127' },
        {
          dir: grandparent,
          owner: 'S-1-5-18',
          aces: [
            'S-1-5-18|Allow|2032127',
            // (CI)(IO)(NP) reaches only the immediate child container — which here is a
            // directory ON the staging path. Write rights there allow renaming the next
            // path component, so the cutoff does not make it safe.
            'S-1-1-0|Allow|2032127|1|3',
          ].join('\n'),
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  // Rights decimals: 4 = AddSubdirectory, 64 = DeleteChild, 65536 = Delete,
  // -1610612736 = GenericRead|GenericExecute ([int] of 0xA0000000).
  // Flags (.NET order): inheritance 1 = ContainerInherit, 2 = ObjectInherit;
  // propagation 1 = NoPropagateInherit, 2 = InheritOnly.
  function threeLevel(grandparentAce: string, leafAce?: string) {
    return (dir: string) =>
      chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [`${WINDOWS_SID}|Allow|${FULL}`, ...(leafAce ? [leafAce] : [])].join('\n'),
        },
        { dir: join(dir, '..'), owner: 'S-1-5-18', aces: 'S-1-5-18|Allow|2032127' },
        {
          dir: join(dir, '..', '..'),
          owner: 'S-1-5-18',
          aces: `S-1-5-18|Allow|2032127\n${grandparentAce}`,
        },
      ]);
  }

  it.each([
    ['a distant non-inheriting add-subdirectory ACE (stock C:\\ AD grant)', 'S-1-5-11|Allow|4|0|0'],
    [
      'an add-subdirectory ACE that NoPropagate stops on a non-leaf ancestor',
      'S-1-1-0|Allow|4|1|3',
    ],
    ['inherited generic read/execute for Users', 'S-1-5-32-545|Allow|-1610612736|3|2'],
  ])('accepts %s', async (_name, ace) => {
    const dir = await tempDir();
    const { run } = windowsRunner({ aceLines: threeLevel(ace)(dir) });
    await assertTrustedStagingParent(dir, { platform: 'win32', run });
  });

  it.each([
    ['a distant non-inheriting delete-child ACE on the ancestor itself', 'S-1-1-0|Allow|64|0|0'],
    ['a propagated child delete ACE reaching the chain', 'S-1-1-0|Allow|65536|1|2'],
    ['the same add-subdirectory ACE without the NoPropagate cutoff', 'S-1-1-0|Allow|4|1|2'],
  ])('rejects %s', async (_name, ace) => {
    const dir = await tempDir();
    const { run } = windowsRunner({ aceLines: threeLevel(ace)(dir) });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('rejects an add-subdirectory ACE effective on the staging parent itself', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({
      aceLines: threeLevel('S-1-5-18|Allow|2032127|0|0', 'S-1-5-11|Allow|4|0|0')(dir),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });

  it('a protected middle directory cuts off a propagating grandparent delete ACE', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({
      aceLines: chainFixture([
        { dir, owner: WINDOWS_SID, aces: `${WINDOWS_SID}|Allow|${FULL}` },
        {
          dir: join(dir, '..'),
          owner: 'S-1-5-18',
          protected: true,
          aces: 'S-1-5-18|Allow|2032127',
        },
        {
          dir: join(dir, '..', '..'),
          owner: 'S-1-5-18',
          aces: 'S-1-5-18|Allow|2032127\nS-1-1-0|Allow|65536|3|2',
        },
      ]),
    });
    await assertTrustedStagingParent(dir, { platform: 'win32', run });
  });

  it('rejects narrow change-permission and delete rights, not just FullControl', async () => {
    const dir = await tempDir();
    const { run } = windowsRunner({
      aceLines: chainFixture([
        {
          dir,
          owner: WINDOWS_SID,
          aces: [
            `${WINDOWS_SID}|Allow|${FULL}`,
            // Delete (0x10000) | WriteDac (0x40000): no data-write bit, but deleting
            // staging entries and rewriting the DACL are exactly the tampering rights
            // the read-only mask must not excuse.
            'S-1-1-0|Allow|327680|3|2',
          ].join('\n'),
        },
      ]),
    });
    await expect(assertTrustedStagingParent(dir, { platform: 'win32', run })).rejects.toThrow(
      /shared writable/u,
    );
  });
});
