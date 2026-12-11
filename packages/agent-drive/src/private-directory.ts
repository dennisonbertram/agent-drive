import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';

// Creates (or verifies) a directory only the current user can enter, for staging plaintext
// before it is published. POSIX gets an explicit 0700 mode; Windows gets an explicit DACL
// granting the current user alone — no inherited ACEs and no service principals, because the
// staging directory needs no access beyond the downloading user. Anything that cannot be
// verified fails closed: a staging directory with uncertain permissions is never used.

export type PrivateDirectoryAclResult = { stdout: string; stderr: string };

/** Runs one ACL command. Injectable so tests can observe arguments, environment, and output. */
export type PrivateDirectoryCommandRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options?: { cwd?: string },
) => Promise<PrivateDirectoryAclResult>;

export type EnsurePrivateDirectoryOptions = {
  platform?: NodeJS.Platform;
  run?: PrivateDirectoryCommandRunner;
  /**
   * Whether to tighten permissions on an already-existing directory. Defaults to
   * `true` (for fresh/scratch staging directories). Set to `false` for state
   * directories that may hold security-sensitive files (like account-seal pins)
   * so an existing world/group-writable directory fails closed instead of being
   * silently repaired and trusted.
   */
  repair?: boolean;
};

const ACL_COMMAND_TIMEOUT_MS = 30_000;
const ACL_COMMAND_MAX_BUFFER = 256 * 1024;

// The child environment is an explicit whitelist: OS plumbing only. AGENT_DRIVE_* variables,
// tokens, and every unrelated secret stay out of the ACL helpers' environment.
const ACL_ENV_NAMES = [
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
] as const;

function minimalAclEnvironment(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of ACL_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

const defaultRunner: PrivateDirectoryCommandRunner = (command, args, env, options) =>
  new Promise((resolvePromise, rejectPromise) => {
    // Use spawn with stdio[0] = 'ignore' (NUL on Windows) rather than execFile:
    // Windows PowerShell 5.1 blocks waiting for stdin EOF when stdin is a pipe,
    // even if closed immediately, which otherwise hangs until timeout.
    const child = spawn(command, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const fail = (raw: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = raw.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 400);
      rejectPromise(
        new Error(`Private directory ACL command failed (${command} ${args[0] ?? ''}): ${detail}`),
      );
    };
    const timer = setTimeout(() => {
      child.kill();
      const extra = (stderr || stdout).trim();
      fail(
        `timed out after ${ACL_COMMAND_TIMEOUT_MS}ms${extra ? ` (${extra.slice(0, 200)})` : ''}`,
      );
    }, ACL_COMMAND_TIMEOUT_MS);
    timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > ACL_COMMAND_MAX_BUFFER) {
        child.kill();
        fail('stdout exceeded buffer limit');
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      if (Buffer.byteLength(stderr) > ACL_COMMAND_MAX_BUFFER) {
        child.kill();
        fail('stderr exceeded buffer limit');
      }
    });
    child.once('error', (error) => {
      fail(error.message);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = String(
          stderr || stdout || `exited with code ${code ?? 'null'} (signal ${signal ?? 'none'})`,
        )
          .replace(/[\u0000-\u001f\u007f]/gu, ' ')
          .slice(0, 400);
        rejectPromise(
          new Error(
            `Private directory ACL command failed (${command} ${args[0] ?? ''}): ${detail}`,
          ),
        );
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });

function isEnoent(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function isEexist(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'EEXIST'
  );
}

function system32Directory(env: NodeJS.ProcessEnv) {
  const root = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  return join(root, 'System32');
}

let cachedDefaultUserSid: Promise<string> | undefined;

async function fetchUserSid(run: PrivateDirectoryCommandRunner, env: NodeJS.ProcessEnv) {
  const result = await run(
    join(system32Directory(env), 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    env,
  );
  const match = /"(S-1-[^"]+)"/u.exec(result.stdout) ?? /(S-1-\d[\d-]*)/u.exec(result.stdout);
  if (!match?.[1])
    throw new Error('Could not determine the current user SID for the private directory.');
  return match[1];
}

async function currentUserSid(run: PrivateDirectoryCommandRunner, env: NodeJS.ProcessEnv) {
  if (run !== defaultRunner) return await fetchUserSid(run, env);
  cachedDefaultUserSid ??= fetchUserSid(run, env).catch((error: unknown) => {
    cachedDefaultUserSid = undefined;
    throw error;
  });
  return await cachedDefaultUserSid;
}

// Carries the target path to the PowerShell -Command scripts through the environment, never
// as an interpolated argument: a pathname is data, not code, and $args parsing after -Command
// has edge cases (leading dashes, quoting) that an environment variable does not.
const ACL_TARGET_ENV = 'AGENT_DRIVE_ACL_TARGET';

function aclEnvironment(path: string) {
  return { ...minimalAclEnvironment(), [ACL_TARGET_ENV]: path };
}

// Grants exactly one ACE — full control for the current user — with inheritance removed
// (when `repair` is true), then reads the DACL back and requires every ACE to be that user's
// non-inherited Allow/FullControl. No SYSTEM, Administrators, or TrustedInstaller principal
// is added: the directory needs no access beyond the current user.
async function ensureWindowsPrivateDirectory(
  path: string,
  run: PrivateDirectoryCommandRunner,
  repair: boolean,
) {
  const env = aclEnvironment(path);
  const sid = await currentUserSid(run, env);
  const system32 = system32Directory(env);
  if (repair) {
    // Strip inherited ACEs AND any explicit default-token ACEs (SYSTEM, Administrators,
    // Authenticated Users, Everyone, Users) before granting FullControl exclusively to
    // the current user's SID. Placing /remove:g before /grant:r ensures the current user's
    // grant always survives even if the process runs as SYSTEM or an Administrator.
    await run(
      join(system32, 'icacls.exe'),
      [
        path,
        '/inheritance:r',
        '/remove:g',
        '*S-1-5-18',
        '/remove:g',
        '*S-1-5-32-544',
        '/remove:g',
        '*S-1-5-11',
        '/remove:g',
        '*S-1-1-0',
        '/remove:g',
        '*S-1-5-32-545',
        '/grant:r',
        `*${sid}:(OI)(CI)F`,
      ],
      env,
    );
  }
  // Use .NET's built-in [System.IO.Directory]::GetAccessControl rather than Get-Acl so
  // PowerShell does not need to autoload Microsoft.PowerShell.Security (which fails under
  // stripped environments or when PSModulePath points at PowerShell 7 modules).
  const script = [
    '$p = $env:AGENT_DRIVE_ACL_TARGET;',
    '$acl = [System.IO.Directory]::GetAccessControl($p);',
    'foreach ($ace in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
    "  '{0}|{1}|{2}|{3}' -f $ace.IdentityReference.Value, $ace.AccessControlType, $ace.IsInherited, $ace.FileSystemRights",
    '}',
  ].join(' ');
  const listing = await run(
    join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', script],
    env,
  );
  const aceLines = listing.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.includes('|'));
  if (aceLines.length === 0)
    throw new Error(`Private directory DACL could not be verified (no ACEs reported): ${path}`);
  for (const line of aceLines) {
    const [id, type, inherited, rights] = line.split('|');
    if (id !== sid || type !== 'Allow' || inherited !== 'False' || !rights?.includes('FullControl'))
      throw new Error(
        `Private directory DACL grants more than the current user: ${path} (${line})`,
      );
  }
}

/**
 * Ensures `path` is a real directory only the current user can access. Creates it when missing
 * (never recursively — every ancestor must already exist), rejects symlinks and non-directories,
 * and verifies the resulting permissions instead of trusting the create call. Returns the stats
 * of the verified directory so callers can pin its dev+inode identity across later path lookups.
 */
export async function ensurePrivateDirectory(
  path: string,
  options: EnsurePrivateDirectoryOptions = {},
): Promise<Stats> {
  let created = false;
  try {
    await mkdir(path, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (!isEexist(error)) throw error;
    // Lost a create race or the path already exists: the lstat below decides whether it is
    // usable. EEXIST on a symlink or non-directory still fails closed there.
  }
  const info = await lstat(path).catch((error: unknown) => {
    if (isEnoent(error))
      throw new Error(`Private directory could not be created: ${path}`, { cause: error });
    throw error;
  });
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error(`Private directory path is not a real directory: ${path}`);
  const platform = options.platform ?? process.platform;
  const run = options.run ?? defaultRunner;
  const shouldRepair = created || options.repair !== false;
  if (platform === 'win32') {
    await ensureWindowsPrivateDirectory(path, run, shouldRepair);
  } else if (platform === 'darwin') {
    if (shouldRepair) {
      // Mode bits alone do not remove inherited ACLs on macOS: `chmod -N` strips every ACE,
      // then the mode is set explicitly. The read-back below requires zero remaining ACEs.
      await run('/bin/chmod', ['-N', path], minimalAclEnvironment());
      await chmod(path, 0o700);
    }
  } else if (shouldRepair) {
    await chmod(path, 0o700);
  }
  // Re-verify after securing: permissions must hold AND the path must still resolve to the
  // same inode — a swap during chmod or the (slow) Windows ACL commands fails closed.
  const verified = await lstat(path);
  if (
    verified.isSymbolicLink() ||
    !verified.isDirectory() ||
    verified.dev !== info.dev ||
    verified.ino !== info.ino ||
    (platform !== 'win32' && (verified.mode & 0o777) !== 0o700)
  )
    throw new Error(`Private directory could not be verified: ${path}`);
  if (platform === 'darwin') {
    const aces = await readDarwinAces(path, run);
    if (aces.length > 0)
      throw new Error(
        `Private directory retains ACL entries after chmod -N: ${path} (${aces[0]!.principal})`,
      );
  }
  return verified;
}

// FileSystemRights bits that cannot create, rename, delete, or retag directory entries.
// Any Allow ACE carrying a bit outside this read-only set lets its principal tamper with
// staging entries, so it must belong to a trusted SID.
const FS_READ_ONLY_MASK =
  0x00000001 | // ReadData / ListDirectory
  0x00000008 | // ReadExtendedAttributes
  0x00000020 | // ExecuteFile / Traverse
  0x00000080 | // ReadAttributes
  0x00020000 | // ReadPermissions
  0x00100000 | // Synchronize
  0x20000000 | // GenericExecute (maps to FILE_GENERIC_EXECUTE: traverse/read attributes only)
  0x80000000; // GenericRead (maps to FILE_GENERIC_READ); [int] emits it as a negative number

// Rights that only ADD new entries to a directory. On an ancestor that is not the staging
// parent they cannot rename, delete, or re-permission the existing chain entry beneath it —
// Windows' stock `C:\` "Authenticated Users:(AD)" grant is the common case — so they are
// tolerated there. On the staging parent itself (and anything that reaches staging) every
// write bit still rejects.
const FS_ADD_ENTRY_MASK =
  0x00000002 | // AddFile
  0x00000004; // AddSubdirectory

// Rights that let a principal delete, replace, or re-permission a FILE directly inside the
// staging parent — the download's open directory marker is such a file. An ObjectInherit +
// NoPropagateInherit grant on the staging parent lands on that marker (one hop) but never on
// staging or its files, so only these bits make it unsafe; data/attribute writes on an
// empty marker cannot change its identity.
const FS_REPLACE_FILE_MASK =
  0x00010000 | // Delete
  0x00040000 | // ChangePermissions (WRITE_DAC)
  0x00080000 | // TakeOwnership (WRITE_OWNER)
  0x10000000; // GenericAll

// Principals trusted to hold write-capable rights on a staging parent: SYSTEM and
// Administrators. The current user's SID is trusted in addition to these.
const TRUSTED_PARENT_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544']);

// CREATOR OWNER (S-1-3-0) is trusted only for rights a CHILD inherits: on the staging
// directory it resolves to this process's user — the directory's creator — so it cannot
// expose plaintext to anyone else. On the parent itself it would name the PARENT's
// creator, an unknown principal, so it stays untrusted for applicable ACEs.
const CREATOR_OWNER_SID = 'S-1-3-0';

// Reads the owner, DACL protection flag, and DACL of the path AND every ancestor, and
// requires each directory's owner plus every write-capable Allow ACE — whether it applies
// to the directory itself or can still propagate to a staging directory — to name the
// current user, SYSTEM, or Administrators (CREATOR OWNER additionally counts on inherited
// rights, where it resolves to this process's user). Add-entry-only rights effective on a
// non-leaf ancestor alone are tolerated (see FS_ADD_ENTRY_MASK). The whole chain matters: an
// untrusted-writable ancestor lets another user rename the staging parent itself,
// redirecting every path resolved beneath it. The owner check matters because an owner
// holds implicit WRITE_DAC/WRITE_OWNER rights that never appear as ACEs — an untrusted
// owner could otherwise loosen the DACL after this check and then rename staging entries.
// Deny ACEs cannot grant anything and are ignored. An empty or unparseable listing fails
// closed — an unreadable or NULL DACL cannot be proven safe.
async function assertWindowsTrustedParent(path: string, run: PrivateDirectoryCommandRunner) {
  const env = aclEnvironment(path);
  const sid = await currentUserSid(run, env);
  const script = [
    '$p = $env:AGENT_DRIVE_ACL_TARGET;',
    'while ($p) {',
    '  $acl = [System.IO.Directory]::GetAccessControl($p);',
    "  $owner = '';",
    '  try { $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value } catch {};',
    "  'DIR|{0}|{1}|{2}' -f $p, $owner, $acl.AreAccessRulesProtected;",
    '  foreach ($ace in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
    "    'ACE|{0}|{1}|{2}|{3}|{4}|{5}' -f $p, $ace.IdentityReference.Value, $ace.AccessControlType, [int]$ace.FileSystemRights, [int]$ace.InheritanceFlags, [int]$ace.PropagationFlags",
    '  };',
    '  $parent = [System.IO.Path]::GetDirectoryName($p);',
    '  if (-not $parent -or $parent -eq $p) { break };',
    '  $p = $parent',
    '}',
  ].join(' ');
  const listing = await run(
    join(system32Directory(env), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', script],
    env,
  );
  const lines = listing.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.includes('|'));
  // InheritanceFlags/PropagationFlags travel with every ACE. An ACE applies to this directory
  // object itself unless its PropagationFlags carry InheritOnly (2) — the classic
  // "(OI)(CI)(IO)" CREATOR OWNER entry, which governs children only and cannot grant write
  // access to THIS directory's entries. Whether an inherit-only ACE can still reach the
  // staging directory (or files inside it) is modeled per Microsoft's ACE propagation
  // rules: ContainerInherit is required to enter the directory chain at all — an
  // ObjectInherit-only grant never applies to a subdirectory — while ObjectInherit does
  // reach leaf objects (files) at every depth, which is exactly how a staging directory
  // would expose plaintext to an Everyone/full-control grant before any icacls reset runs.
  // NoPropagateInherit limits that reach to the ACE's own directory: files directly inside
  // an ancestor are not staging content, so an (OI)(IO)(NP) grant is harmless — but a
  // ContainerInherit grant still lands on the next directory down, which sits ON the
  // staging path, so NP never excuses it. Only a proven flag set is trusted; when flags
  // cannot be parsed the ACE is assumed applicable AND propagating, so evaluation stays
  // fail closed.
  // The script emits [int] casts of the .NET enums, whose bit order is the REVERSE of the
  // AceFlags/icacls notation: InheritanceFlags.ContainerInherit=1, ObjectInherit=2;
  // PropagationFlags.NoPropagateInherit=1, InheritOnly=2.
  const CONTAINER_INHERIT = 1;
  const OBJECT_INHERIT = 2;
  const NO_PROPAGATE_INHERIT = 1;
  const INHERIT_ONLY = 2;
  type Ace = {
    id: string | undefined;
    type: string | undefined;
    rightsRaw: string | undefined;
    inheritance: number;
    propagation: number;
  };
  // AreAccessRulesProtected records whether the directory's DACL inherits ACEs from its
  // parent. A protected directory cuts the chain: no ACE above it can reach the leaf, so
  // only ACEs on the protected directory and below can still propagate to staging. A
  // missing or unrecognized flag parses as unprotected — the strict direction, since it
  // keeps every ancestor ACE in scope.
  const entries = new Map<string, { owner: string | undefined; protected: boolean; aces: Ace[] }>();
  for (const line of lines) {
    const parts = line.split('|');
    if (parts[0] === 'DIR' && parts[1] !== undefined) {
      entries.set(parts[1], {
        owner: parts[2] || undefined,
        protected: parts[3] === 'True',
        aces: [],
      });
    } else if (parts[0] === 'ACE' && parts[1] !== undefined) {
      const entry = entries.get(parts[1]) ?? {
        owner: undefined,
        protected: false,
        aces: [],
      };
      entry.aces.push({
        id: parts[2],
        type: parts[3],
        rightsRaw: parts[4],
        inheritance: Number.parseInt(parts[5] ?? '', 10),
        propagation: Number.parseInt(parts[6] ?? '', 10),
      });
      entries.set(parts[1], entry);
    }
  }
  const trusted = (id: string | undefined) =>
    id !== undefined && (id === sid || TRUSTED_PARENT_SIDS.has(id));
  const trustedForChildren = (id: string | undefined) => trusted(id) || id === CREATOR_OWNER_SID;
  // The leaf directory must be the first record — anything less means the script did not
  // cover the path itself and the chain cannot be proven.
  const leaf = lines.find((line) => line.startsWith('DIR|'))?.split('|')[1];
  if (leaf !== path || entries.size === 0)
    throw new Error(`Staging parent DACL could not be verified: ${path}`);
  // Each Allow ACE is evaluated against every object it is effective on — never just the
  // directory that lists it. Chain index 0 is the staging parent (leaf); higher indexes are
  // ancestors. Targets, with the hop count h from the ACE's own directory:
  //   - its own directory (h=0), unless InheritOnly;
  //   - each chain directory below it (h>=1), while no directory on the way — the target
  //     included — has a protected DACL, and only via ContainerInherit; NoPropagateInherit
  //     strips the inherited copy's flags, so it lands on the first child container only;
  //   - the staging directory created in the leaf (h = index+1), same rules;
  //   - files inside staging (h = index+2): ObjectInherit reaches files through any number of
  //     containers (as an inherit-only copy on each), but NoPropagateInherit stops it after
  //     one hop, which is never a staging file;
  //   - files directly inside the leaf (h = 1, leaf ACEs only): the directory marker, which
  //     rejects untrusted delete/replace/re-permission rights (FS_REPLACE_FILE_MASK).
  // The leaf, staging, and staging files reject ANY untrusted write bit. A non-leaf ancestor
  // tolerates add-entry rights (FS_ADD_ENTRY_MASK): they cannot move the chain entry below
  // it. Unparseable flags are assumed to apply everywhere with no NoPropagate cutoff.
  // CREATOR OWNER is trusted only on inherited copies (it resolves to the object's owner,
  // which is verified trusted on every chain directory and is this user on staging).
  const chain = [...entries];
  const refuse = (dir: string, id: string | undefined) =>
    new Error(`Refusing to stage plaintext in a shared writable directory: ${dir} (${id})`);
  for (const [index, [dir, entry]] of chain.entries()) {
    if (!trusted(entry.owner) || entry.aces.length === 0)
      throw new Error(`Staging parent DACL could not be verified: ${dir}`);
    for (const ace of entry.aces) {
      // Deny ACEs cannot grant anything. Read-only Allow ACEs cannot tamper with entries.
      if (ace.type !== 'Allow') continue;
      const rights = Number.parseInt(ace.rightsRaw ?? '', 10);
      if (!Number.isFinite(rights))
        throw new Error(`Staging parent DACL could not be verified: ${dir} (${ace.rightsRaw})`);
      const writes = (rights & ~FS_READ_ONLY_MASK) !== 0;
      if (!writes) continue;
      const tampersAncestor = (rights & ~(FS_READ_ONLY_MASK | FS_ADD_ENTRY_MASK)) !== 0;
      const known = Number.isFinite(ace.inheritance) && Number.isFinite(ace.propagation);
      const containerInherit = !known || (ace.inheritance & CONTAINER_INHERIT) !== 0;
      const objectInherit = !known || (ace.inheritance & OBJECT_INHERIT) !== 0;
      const noPropagate = known && (ace.propagation & NO_PROPAGATE_INHERIT) !== 0;
      const inheritOnly = known && (ace.propagation & INHERIT_ONLY) !== 0;
      // Effective on its own directory.
      if (!inheritOnly && (index === 0 ? writes : tampersAncestor) && !trusted(ace.id))
        throw refuse(dir, ace.id);
      if (trustedForChildren(ace.id)) continue;
      // Inherited copies on chain directories below, then staging and its files.
      let reachesLeaf = true;
      for (let target = index - 1; target >= 0; target--) {
        const [targetDir, targetEntry] = chain[target]!;
        if (targetEntry.protected) {
          reachesLeaf = false;
          break;
        }
        const hops = index - target;
        if (!containerInherit || (noPropagate && hops > 1)) continue;
        if (target === 0 ? writes : tampersAncestor) throw refuse(targetDir, ace.id);
      }
      if (!reachesLeaf) continue;
      const stagingHops = index + 1;
      if (containerInherit && (!noPropagate || stagingHops === 1)) throw refuse(dir, ace.id);
      if (objectInherit && !noPropagate) throw refuse(dir, ace.id);
      // Files directly inside the staging parent (the download's directory marker) receive
      // the parent's own ObjectInherit ACEs even with NoPropagateInherit.
      if (index === 0 && objectInherit && (rights & FS_REPLACE_FILE_MASK) !== 0)
        throw refuse(dir, ace.id);
    }
  }
}

// POSIX predicate for one directory in the chain. Every level must be owned by root or the
// effective user even at 0755: a foreign owner can chmod the directory writable later and
// then rename staging entries. On top of ownership, either only the owner may write, or the
// directory is sticky (a foreign owner could chmod the sticky bit away, so ownership — not
// just the bit — is what makes a shared directory safe).
export function assertPosixTrustedDirectory(dir: string, info: Pick<Stats, 'uid' | 'mode'>) {
  const uid = process.geteuid?.() ?? process.getuid?.() ?? -1;
  if (info.uid !== 0 && info.uid !== uid)
    throw new Error(
      `Refusing to stage plaintext beneath a directory not owned by root or the current user: ${dir}`,
    );
  const mode = info.mode & 0o7777;
  if ((mode & 0o022) === 0) return; // only the owner can create, rename, or delete entries
  if ((mode & 0o1000) !== 0) return; // sticky, and the owner was proven trusted above
  throw new Error(`Refusing to stage plaintext in a shared writable directory: ${dir}`);
}

// macOS ACL rights that let a principal create, rename, delete, or retag directory entries.
// Read/search/list rights cannot tamper with entries and are ignored.
const DARWIN_DANGEROUS_ACL_RIGHTS = new Set([
  'add_file',
  'add_subdirectory',
  'delete_child',
  'delete',
  'write',
  'writeattr',
  'writeextattr',
  'writesecurity',
  'writeacl',
  'chown',
]);

type DarwinAce = { principal: string; allow: boolean; rights: string[] };

// The directory's own `ls -l` entry line: a mode string (type char + 9 permission chars,
// with the optional @/+ extended-attribute marker), the link count, owner, group, size,
// date, and name. `ls -led` on a directory always emits it first.
const DARWIN_LISTING_HEADER = /^[d-][rwxstST-]{9}[+@]?\s+\d+\s/u;

// Parses `ls -le` output: the directory's own entry line followed by indented ACE lines of
// the form `<n>: user:<name> allow <rights>` / `<n>: group:<name> deny <rights>` /
// `<n>: everyone allow <rights>`. The listing must contain the directory header and every
// other line must parse as an ACE — empty or unrecognized output fails closed rather than
// reporting a verified "zero ACLs" read-back.
function parseDarwinAcls(stdout: string): DarwinAce[] {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (!lines.some((line) => DARWIN_LISTING_HEADER.test(line)))
    throw new Error('Unrecognized directory listing: missing directory entry header');
  const aces: DarwinAce[] = [];
  for (const line of lines) {
    if (DARWIN_LISTING_HEADER.test(line)) continue;
    // Inherited entries carry an `inherited` marker between the principal and the action.
    const named = /^\d+:\s+(user|group):(.+?)\s+(?:inherited\s+)?(allow|deny)\s+(.+)$/u.exec(line);
    const everyone = /^\d+:\s+everyone\s+(?:inherited\s+)?(allow|deny)\s+(.+)$/u.exec(line);
    if (!named && !everyone)
      throw new Error(`Unrecognized ACL entry in directory listing: ${line.slice(0, 120)}`);
    const principal = named ? `${named[1]}:${named[2]}` : 'everyone';
    const action = named ? named[3] : everyone![1];
    const rightsText = named ? named[4] : everyone![2];
    aces.push({
      principal,
      allow: action === 'allow',
      // macOS prints ACE rights comma-separated on current releases and
      // space-separated on older ones; right names never contain either, so split on both.
      rights: (rightsText ?? '').split(/[\s,]+/u).filter(Boolean),
    });
  }
  return aces;
}

async function readDarwinAces(dir: string, run: PrivateDirectoryCommandRunner) {
  // `ls -led .` with the directory as the child's cwd: the listing header then carries the
  // fixed operand "." instead of the raw pathname, so a newline (or any byte) in the
  // directory name cannot split the header line and break the proof parser. The parsed
  // fields — mode, link count, owner, ACE lines — are identical to a path-form listing.
  const listing = await run('/bin/ls', ['-led', '.'], minimalAclEnvironment(), { cwd: dir });
  return parseDarwinAcls(listing.stdout);
}

// macOS mode bits do not see ACLs: an inherited `group:everyone allow add_file,delete_child…`
// entry grants write/delete regardless of 0700. Every Allow ACE carrying a dangerous right
// must name the current user or root; group/everyone entries cannot be membership-verified
// cheaply, so they fail closed. Deny ACEs cannot grant anything and are ignored.
async function assertDarwinTrustedAcls(dir: string, run: PrivateDirectoryCommandRunner) {
  const username = userInfo().username;
  for (const ace of await readDarwinAces(dir, run)) {
    if (!ace.allow) continue;
    if (!ace.rights.some((right) => DARWIN_DANGEROUS_ACL_RIGHTS.has(right))) continue;
    if (ace.principal === `user:${username}` || ace.principal === 'user:root') continue;
    throw new Error(
      `Refusing to stage plaintext in a shared writable directory: ${dir} (${ace.principal})`,
    );
  }
}

/**
 * macOS only: refuses a file that carries any Allow ACE for a principal other than the current
 * user or root. A file created by name receives its directory's inheritable ACEs, which mode
 * 0600 does not override, so a file about to receive plaintext is checked before any is written.
 */
export async function assertDarwinFilePrivate(
  directory: string,
  name: string,
  options: Pick<EnsurePrivateDirectoryOptions, 'run'> = {},
) {
  const run = options.run ?? defaultRunner;
  // -q prints non-graphic filename bytes (e.g. a newline) as `?`, keeping the header one line.
  const listing = await run('/bin/ls', ['-leq', '--', name], minimalAclEnvironment(), {
    cwd: directory,
  });
  const username = userInfo().username;
  for (const ace of parseDarwinAcls(listing.stdout)) {
    if (!ace.allow) continue;
    if (ace.principal === `user:${username}` || ace.principal === 'user:root') continue;
    throw new Error(
      `Refusing to write plaintext into a file that grants access to another principal: ${join(directory, name)} (${ace.principal})`,
    );
  }
}

/**
 * Proves the directory that will parent a staging directory — and every ancestor up to the
 * filesystem root — resists rename/delete of its entries by other local users, BEFORE any
 * ciphertext is fetched. The full chain is required because an untrusted-writable ancestor
 * can rename the staging parent itself and redirect every path beneath it. POSIX accepts a
 * directory only the owner can write, or a sticky shared directory owned by root or the
 * current user; on macOS, inherited ACLs are checked per directory as well. Windows requires
 * each directory's owner plus every write-capable Allow ACE on its DACL to name the current
 * user, SYSTEM, or Administrators; when a DACL cannot be read back it fails closed. Anything
 * else is rejected as shared-writable.
 */
export async function assertTrustedStagingParent(
  path: string,
  options: EnsurePrivateDirectoryOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    await assertWindowsTrustedParent(path, options.run ?? defaultRunner);
    return;
  }
  const run = options.run ?? defaultRunner;
  for (let dir = path; ; dir = dirname(dir)) {
    assertPosixTrustedDirectory(dir, await stat(dir));
    if (platform === 'darwin') await assertDarwinTrustedAcls(dir, run);
    if (dirname(dir) === dir) return;
  }
}
