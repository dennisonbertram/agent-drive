import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir, uptime } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultFinderSetupDeps, ENABLE_PROMPT, type ExecResult } from './mount-mac-install.js';

// The macOS background mount: one per-user LaunchAgent that runs `agent-drive mount ...
// --foreground` at login and keeps it running. The plist holds paths and IDs only; the job
// reads the CLI's saved config like any other run.

export const MOUNT_JOB_LABEL = 'xyz.agentdrive.mount';
/** Set only in the LaunchAgent's environment; marks the process as the background job. */
export const MOUNT_JOB_ENV = 'AGENT_DRIVE_MOUNT_JOB';
/** The job writes this to its log at every start; later lines belong to that run. */
export const MOUNT_JOB_STARTED = 'Agent Drive background mount starting.';

const LAUNCHCTL = '/bin/launchctl';
const LAUNCHCTL_NOT_FOUND = 113;
const LOG_LIMIT_BYTES = 1024 * 1024;
const THROTTLE_SECONDS = 30;
const START_WAIT_MS = 30_000;
// Longer than the job's own 120 s Enable wait, so one full attempt fits.
const ENABLE_WAIT_MS = 150_000;
const STOP_WAIT_MS = 30_000;
const POLL_MS = 500;
const NOFOLLOW = constants.O_NOFOLLOW;

export type MountJobDeps = {
  home: string;
  uid: number;
  exec(file: string, args: string[]): Promise<ExecResult>;
  sleep(ms: number): Promise<void>;
  now(): number;
  progress(line: string): void;
  /** Whether the process holding the lock is still running. */
  isAlive(pid: number): boolean;
};

function processAlive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function defaultMountJobDeps(): MountJobDeps {
  const setup = defaultFinderSetupDeps();
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Could not determine the current user for launchctl.');
  return {
    home: homedir(),
    uid,
    exec: setup.exec,
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
    progress: setup.progress,
    isAlive: processAlive,
  };
}

/** The plist, plus a private 0700 folder for the log, the mount record and the lock. */
export function mountJobPaths(home: string) {
  const dir = join(home, 'Library', 'Logs', 'agent-drive');
  return {
    plist: join(home, 'Library', 'LaunchAgents', `${MOUNT_JOB_LABEL}.plist`),
    dir,
    log: join(dir, 'mount.log'),
    state: join(dir, 'mount-state.json'),
    lock: join(dir, 'mount.lock'),
  };
}

function tilde(path: string, home: string) {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function xml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function unxml(value: string) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export type MountJobSpec = { programArguments: string[]; configPath: string };

export function renderMountJob(spec: MountJobSpec & { logPath: string }): string {
  const values = [...spec.programArguments, spec.configPath, spec.logPath];
  if (values.some((value) => /[\u0000-\u001f\u007f]/u.test(value)))
    throw new Error('Background mount arguments cannot contain control characters.');
  const [node, cli] = spec.programArguments;
  for (const path of [node, cli, spec.configPath, spec.logPath])
    if (!path || !isAbsolute(path)) throw new Error('Background mount paths must be absolute.');
  const string = (value: string) => `<string>${xml(value)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${string(MOUNT_JOB_LABEL)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...spec.programArguments.map((arg) => `    ${string(arg)}`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>PATH</key>${string('/usr/bin:/bin:/usr/sbin:/sbin')}`,
    `    <key>AGENT_DRIVE_CONFIG</key>${string(spec.configPath)}`,
    `    <key>${MOUNT_JOB_ENV}</key>${string('1')}`,
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    // Restart only after a failed exit; the job exits 0 on errors a restart cannot fix.
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key><false/>',
    '  </dict>',
    `  <key>ThrottleInterval</key><integer>${THROTTLE_SECONDS}</integer>`,
    // Room for the Finder helper's graceful stop before launchd escalates to SIGKILL.
    '  <key>ExitTimeOut</key><integer>30</integer>',
    // 077: anything launchd or the job creates (including the log) is private to the user.
    '  <key>Umask</key><integer>63</integer>',
    `  <key>StandardOutPath</key>${string(spec.logPath)}`,
    `  <key>StandardErrorPath</key>${string(spec.logPath)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** Why a login item cannot point at this CLI copy, or undefined when it can. */
export async function temporaryInstallReason(
  cliPath: string,
  temporary = tmpdir(),
): Promise<string | undefined> {
  const real = resolve(cliPath);
  const temp = await realpath(temporary).catch(() => resolve(temporary));
  if (/\/_npx\/|\/pnpm\/dlx\/|\/bunx-/u.test(real) || real.startsWith(`${temp}/`))
    return 'Running in this terminal because this is a temporary npx copy of agent-drive; run `npm install -g @dennisonbertram/agent-drive` and mount again to keep the drive mounted after you close this terminal.';
  return undefined;
}

/** Prefers a version-independent node symlink so `brew upgrade node` does not break the job. */
export async function stableNodePath(
  execPath: string,
  candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node'],
): Promise<string> {
  const real = await realpath(execPath).catch(() => execPath);
  for (const candidate of candidates)
    if ((await realpath(candidate).catch(() => undefined)) === real) return candidate;
  return execPath;
}

/**
 * Classifies a failure of the background job. Permanent failures exit 0 so launchd's
 * KeepAlive (SuccessfulExit=false) stops; transient ones exit 1 and are retried.
 */
export function mountJobFailureIsPermanent(error: unknown, preflightDone: boolean): boolean {
  if (!(error instanceof Error)) return !preflightDone;
  if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error.name))
    return false;
  const status = (error as { status?: unknown }).status;
  if (error.name === 'AgentDriveApiError' && typeof status === 'number')
    return [401, 403, 404].includes(status);
  // An I/O error reading the config (EBUSY, EAGAIN, an ENOENT race) can clear by itself.
  const cause = error.cause as { code?: unknown } | undefined;
  if (typeof (error as { code?: unknown }).code === 'string' || typeof cause?.code === 'string')
    return false;
  if ((error as { permanent?: unknown }).permanent === true) return true;
  // Before the mount starts, the rest are local key, config and scope errors; after, a helper
  // crash or other runtime failure is worth a restart.
  return !preflightDone;
}

/** Open a file without following symlinks, and only if it is a regular file the user owns. */
async function openPrivate(path: string, flags: number, uid: number, mode = 0o600) {
  const handle = await open(path, flags | NOFOLLOW, mode);
  const info = await handle.stat();
  if (!info.isFile() || info.uid !== uid) {
    await handle.close();
    throw new Error(`${path} is not a private regular file.`);
  }
  return handle;
}

async function readPrivate(path: string, uid: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await openPrivate(path, constants.O_RDONLY, uid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function ensurePrivateDir(path: string, uid: number) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== uid)
    throw new Error(`${path} is not a private folder owned by you.`);
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700);
}

async function writeAtomically(path: string, content: string, mode: number) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${MOUNT_JOB_LABEL}.${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function printJob(deps: MountJobDeps) {
  const result = await deps.exec(LAUNCHCTL, ['print', `gui/${deps.uid}/${MOUNT_JOB_LABEL}`]);
  if (result.code === 0)
    return {
      state: /^\s*state = running\s*$/mu.test(result.stdout)
        ? ('running' as const)
        : ('loaded' as const),
      stdout: result.stdout,
    };
  if (result.code === LAUNCHCTL_NOT_FOUND || /Could not find service/u.test(result.stderr))
    return { state: 'unloaded' as const, stdout: '' };
  // A timeout or permission failure says nothing about the job; never act as if it is gone.
  throw new Error(`Could not check the background mount (launchctl exited ${result.code}).`);
}

async function jobState(deps: MountJobDeps): Promise<'running' | 'loaded' | 'unloaded'> {
  return (await printJob(deps)).state;
}

/** The `arguments = { ... }` block of `launchctl print`: what launchd will actually run. */
function loadedArguments(printed: string): string[] | undefined {
  const block = /^\s*arguments = \{\n([\s\S]*?)^\s*\}/mu.exec(printed)?.[1];
  return block
    ?.split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Refuses to act on a loaded service whose program and arguments differ from the plist we
 * inspected: kickstart and bootout act on what is loaded, not on the file.
 */
async function assertLoadedIsOurs(deps: MountJobDeps, job: InstalledJob) {
  const printed = await printJob(deps);
  if (printed.state === 'unloaded') return printed.state;
  const loaded = loadedArguments(printed.stdout);
  if (
    !loaded ||
    loaded.length !== job.programArguments.length ||
    loaded.some((arg, index) => arg !== job.programArguments[index]?.trim())
  )
    throw new Error(
      `The loaded ${MOUNT_JOB_LABEL} job runs a different program than ${tilde(mountJobPaths(deps.home).plist, deps.home)}, so it was left alone; run \`agent-drive mount\` to replace it.`,
    );
  return printed.state;
}

type InstalledJob = {
  programArguments: string[];
  mountpoint: string;
  driveId?: string;
  apiUrl?: string;
  configPath?: string;
};

/** Parses a plist this CLI wrote; undefined for anything else, including other jobs. */
function parseOwnedJob(text: string): InstalledJob | undefined {
  if (
    !new RegExp(
      `<key>Label</key>\\s*<string>${MOUNT_JOB_LABEL.replaceAll('.', '\\.')}</string>`,
      'u',
    ).test(text)
  )
    return undefined;
  if (!new RegExp(`<key>${MOUNT_JOB_ENV}</key>\\s*<string>1</string>`, 'u').test(text))
    return undefined;
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(text)?.[1];
  if (!block) return undefined;
  const programArguments = [...block.matchAll(/<string>([^<]*)<\/string>/gu)].map((match) =>
    unxml(match[1]!),
  );
  if (!programArguments.includes('--foreground')) return undefined;
  const mountpoint = programArguments[programArguments.indexOf('mount') + 1];
  if (!mountpoint || !isAbsolute(mountpoint)) return undefined;
  const drive = programArguments.indexOf('--drive');
  const api = programArguments.indexOf('--api');
  const config = /<key>AGENT_DRIVE_CONFIG<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1];
  return {
    programArguments,
    mountpoint,
    ...(drive >= 0 && programArguments[drive + 1] ? { driveId: programArguments[drive + 1] } : {}),
    ...(api >= 0 && programArguments[api + 1] ? { apiUrl: programArguments[api + 1] } : {}),
    ...(config !== undefined ? { configPath: unxml(config) } : {}),
  };
}

/**
 * The installed job, if it is ours. A plist or loaded job under our label that this CLI did
 * not write is never stopped, replaced or deleted.
 */
async function inspectJob(deps: MountJobDeps) {
  const paths = mountJobPaths(deps.home);
  const state = await jobState(deps);
  const plistShown = tilde(paths.plist, deps.home);
  const foreign = (detail: string) =>
    new Error(
      `${detail}, so it was left alone; remove it with \`launchctl bootout gui/${deps.uid}/${MOUNT_JOB_LABEL}\` and \`rm ${plistShown}\`, then try again.`,
    );
  const info = await lstat(paths.plist).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) {
    if (state !== 'unloaded')
      throw foreign(`A launchd job named ${MOUNT_JOB_LABEL} is loaded without ${plistShown}`);
    return { state, job: undefined };
  }
  const text =
    info.isFile() && info.uid === deps.uid ? await readPrivate(paths.plist, deps.uid) : undefined;
  const job = text === undefined ? undefined : parseOwnedJob(text);
  if (!job) throw foreign(`${plistShown} is not an Agent Drive mount job`);
  return { state, job };
}

/** Serializes install, restart and unmount; a lock left by a dead process is cleared once. */
async function withLock<T>(deps: MountJobDeps, work: () => Promise<T>): Promise<T> {
  const paths = mountJobPaths(deps.home);
  await ensurePrivateDir(paths.dir, deps.uid);
  // The PID is written to a private file first and hard-linked into place, so the lock never
  // exists without its holder's PID: a racer cannot read an empty lock as a dead holder.
  const pending = join(paths.dir, `.mount.lock.${randomUUID()}`);
  await writeFile(pending, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await link(pending, paths.lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = Number((await readPrivate(paths.lock, deps.uid).catch(() => ''))?.trim());
        // The file outlives a restart, after which its PID may belong to an unrelated process.
        const written = await lstat(paths.lock).catch(() => undefined);
        const beforeRestart =
          written !== undefined && written.mtimeMs < Date.now() - uptime() * 1000;
        // ponytail: two racers can both clear the same stale lock; rare and only after a crash.
        if (attempt === 0 && (beforeRestart || !deps.isAlive(holder))) {
          await rm(paths.lock, { force: true });
          continue;
        }
        throw new Error(
          'Another `agent-drive mount` or `unmount` is running; try again when it finishes.',
        );
      }
    }
  } finally {
    await rm(pending, { force: true });
  }
  try {
    return await work();
  } finally {
    await rm(paths.lock, { force: true });
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_LOG_LINE = 300;

/**
 * A log line made safe to print: bearer tokens, API keys, credential bundles, URL paths,
 * queries and fragments (share keys live in `#k=`), and long key-shaped strings are removed,
 * and the line is capped. Drive IDs (UUIDs) stay.
 */
export function redactLogLine(line: string): string {
  const redacted = line
    .replace(/\bBearer\s+\S+/giu, '[redacted token]')
    .replace(/\badk_[A-Za-z0-9]+/gu, 'adk_[redacted]')
    .replace(/\badcred1\.\S+/gu, 'adcred1.[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/giu, (url) => {
      try {
        const parsed = new URL(url);
        return parsed.pathname === '/' && !parsed.search && !parsed.hash
          ? parsed.origin
          : `${parsed.origin}/[redacted]`;
      } catch {
        return '[redacted URL]';
      }
    })
    // No `/` in the run, so file paths survive; keys are base64url and have none.
    .replace(/[A-Za-z0-9_+=-]{32,}/gu, (run) => (UUID.test(run) ? run : '[redacted]'));
  return redacted.length > MAX_LOG_LINE ? `${redacted.slice(0, MAX_LOG_LINE - 1)}…` : redacted;
}

function logLines(log: string | undefined) {
  return (log ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Lines written since the job last started. */
/** Lines a healthy mount writes to its log; never reported as the last error. */
const SUCCESS_LINE =
  /^(Mounted .+ at |Tidied up \d+ old Agent Drive |macOS kept changes from an old location|Kept the old location for |Agent Drive\.app is older than )/u;

function lastRun(lines: string[]) {
  return lines.slice(lines.lastIndexOf(MOUNT_JOB_STARTED) + 1);
}

/**
 * The job's last mounted line: `Mounted Research at ~/AgentDrive` (one drive) or `Mounted 3
 * drives at ~/AgentDrive: a, b, c.` (one location for every drive).
 */
function mountedLine(lines: string[], shown: string) {
  const at = ` at ${shown}`;
  const line = lines
    .filter(
      (line) =>
        line.startsWith('Mounted ') &&
        (line.endsWith(at) || line.endsWith(`${at}.`) || line.includes(`${at}: `)),
    )
    .at(-1);
  if (!line) return undefined;
  const label = line.slice('Mounted '.length, line.indexOf(at));
  return { label, summary: line.endsWith('.') ? line : `${line}.` };
}

async function stopJob(deps: MountJobDeps, state: Awaited<ReturnType<typeof jobState>>) {
  if (state === 'unloaded') return;
  // bootout sends SIGTERM; the job's own teardown disconnects the Finder domain.
  await deps.exec(LAUNCHCTL, ['bootout', `gui/${deps.uid}/${MOUNT_JOB_LABEL}`]);
  const deadline = deps.now() + STOP_WAIT_MS;
  while ((await jobState(deps)) !== 'unloaded') {
    if (deps.now() >= deadline)
      throw new Error('Could not stop the background mount; run `agent-drive unmount` again.');
    await deps.sleep(POLL_MS);
  }
}

/** Creates a fresh, empty private log; an old file or symlink at the path is unlinked, never followed. */
async function resetLog(deps: MountJobDeps) {
  const { log } = mountJobPaths(deps.home);
  await rm(log, { force: true });
  const handle = await openPrivate(
    log,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    deps.uid,
  );
  await handle.close();
}

export type MountJobStart =
  /** `summary` is the job's mounted line, ending with a period. */
  { state: 'mounted'; driveName: string; summary: string } | { state: 'waiting-for-enable' };

/**
 * Installs (or restarts) the LaunchAgent and waits until the job reports its mount. It always
 * restarts a running job, so a changed key takes effect. A job that fails or never mounts is
 * removed so nothing crash-loops; a job waiting for the user's one-time Finder Enable click stays
 * installed and mounts by itself afterwards.
 */
export async function startMountJob(
  spec: MountJobSpec,
  deps: MountJobDeps,
): Promise<MountJobStart> {
  const paths = mountJobPaths(deps.home);
  const content = renderMountJob({ ...spec, logPath: paths.log });
  const wanted = parseOwnedJob(content);
  if (!wanted) throw new Error('Background mount arguments must name an absolute mountpoint.');
  const shown = tilde(wanted.mountpoint, deps.home);
  return await withLock(deps, async () => {
    const current = await inspectJob(deps);
    await stopJob(deps, current.state);
    await resetLog(deps);
    await writeAtomically(paths.plist, content, 0o644);
    const removeOurs = async () => {
      await stopJob(deps, await jobState(deps));
      await rm(paths.plist, { force: true });
    };
    const boot = await deps.exec(LAUNCHCTL, ['bootstrap', `gui/${deps.uid}`, paths.plist]);
    if (boot.code !== 0) {
      await rm(paths.plist, { force: true });
      throw new Error(
        `macOS could not start the background mount (launchctl exited ${boot.code}).`,
      );
    }
    let deadline = deps.now() + START_WAIT_MS;
    let waitingForEnable = false;
    for (;;) {
      const run = lastRun(logLines(await readPrivate(paths.log, deps.uid)));
      const mounted = mountedLine(run, shown);
      if (mounted) return { state: 'mounted', driveName: mounted.label, summary: mounted.summary };
      if (!waitingForEnable && run.includes(ENABLE_PROMPT)) {
        waitingForEnable = true;
        deps.progress(ENABLE_PROMPT);
        deadline = deps.now() + ENABLE_WAIT_MS;
      }
      const last = run.at(-1);
      if (!waitingForEnable && last && (await jobState(deps)) !== 'running') {
        await removeOurs();
        throw new Error(redactLogLine(last));
      }
      if (deps.now() >= deadline) {
        if (waitingForEnable) return { state: 'waiting-for-enable' };
        await removeOurs();
        throw new Error(
          `The background mount did not start within ${START_WAIT_MS / 1000} seconds; details are in ${tilde(paths.log, deps.home)}.`,
        );
      }
      await deps.sleep(POLL_MS);
    }
  });
}

type MountState = {
  mountpoint: string;
  actualPath: string;
  /** The alias symlink this job created, identified by device and inode. */
  created?: { dev: number; ino: number };
  /** The mounted drives, by id, folder name and local folder. */
  drives?: { id: string; name: string; path: string }[];
};

async function readMountState(home: string, uid: number): Promise<MountState | undefined> {
  const text = await readPrivate(mountJobPaths(home).state, uid).catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as MountState;
    return typeof value.mountpoint === 'string' && typeof value.actualPath === 'string'
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Written by the job once the Finder helper reports its path. When this run found the alias
 * already in place, ownership recorded by an earlier run is kept only if that link is unchanged.
 */
export async function recordMountState(
  home: string,
  state: MountState,
  uid = process.getuid?.() ?? -1,
) {
  const paths = mountJobPaths(home);
  await ensurePrivateDir(paths.dir, uid);
  let created = state.created;
  if (!created) {
    const previous = await readMountState(home, uid);
    const link = await lstat(state.mountpoint).catch(() => undefined);
    if (
      previous?.created &&
      previous.mountpoint === state.mountpoint &&
      link?.isSymbolicLink() &&
      link.dev === previous.created.dev &&
      link.ino === previous.created.ino
    )
      created = previous.created;
  }
  await writeAtomically(
    paths.state,
    `${JSON.stringify({ mountpoint: state.mountpoint, actualPath: state.actualPath, ...(created ? { created } : {}), ...(state.drives ? { drives: state.drives } : {}) })}\n`,
    0o600,
  );
}

/** Whether the mountpoint is (or links to) the Finder location the job reported. */
async function aliasProblem(state: MountState | undefined, mountpoint: string, home: string) {
  const problem = `${tilde(mountpoint, home)} is missing or no longer points to the Finder location.`;
  if (!state || state.mountpoint !== mountpoint) return problem;
  const info = await lstat(mountpoint).catch(() => undefined);
  if (!info) return problem;
  if (mountpoint === state.actualPath) return info.isDirectory() ? undefined : problem;
  if (!info.isSymbolicLink()) return problem;
  const target = resolve(dirname(mountpoint), await readlink(mountpoint));
  return target === state.actualPath ? undefined : problem;
}

export type MountJobStatus = {
  installed: boolean;
  state: 'running' | 'stopped';
  mounted: boolean;
  driveId?: string;
  driveName?: string;
  /** The mounted drives with each one's local folder; empty when unknown. */
  drives: { id: string; name: string; path: string }[];
  mountpoint?: string;
  /** API origin and config file the job mounts with (from its plist). */
  apiOrigin?: string;
  configPath?: string;
  lastError?: string;
  log: string;
};

export async function mountJobStatus(deps: MountJobDeps): Promise<MountJobStatus> {
  const paths = mountJobPaths(deps.home);
  const { state, job } = await inspectJob(deps);
  const running = state === 'running';
  if (!job)
    return {
      installed: false,
      state: running ? 'running' : 'stopped',
      mounted: false,
      drives: [],
      log: paths.log,
    };
  const lines = logLines(await readPrivate(paths.log, deps.uid).catch(() => undefined));
  const shown = tilde(job.mountpoint, deps.home);
  const run = lastRun(lines);
  const reported = running && mountedLine(run, shown) !== undefined;
  const mountState = await readMountState(deps.home, deps.uid);
  const problem = reported ? await aliasProblem(mountState, job.mountpoint, deps.home) : undefined;
  const mounted = reported && problem === undefined;
  // "3 drives" is a count, not a name; the drive folders are listed under `drives`.
  const label = mountedLine(lines, shown)?.label;
  const driveName = label && !/^\d+ drives?$/u.test(label) ? label : undefined;
  const drives = Array.isArray(mountState?.drives)
    ? mountState.drives.filter(
        (drive) =>
          typeof drive?.id === 'string' &&
          typeof drive?.name === 'string' &&
          typeof drive?.path === 'string',
      )
    : [];
  // The last line that is not a success or progress note; an old "Mounted" line is no error.
  const last = run.filter((line) => !SUCCESS_LINE.test(line)).at(-1);
  const lastError = mounted ? undefined : (problem ?? (last && redactLogLine(last)));
  return {
    installed: true,
    state: running ? 'running' : 'stopped',
    mounted,
    ...(job.driveId ? { driveId: job.driveId } : {}),
    ...(driveName ? { driveName } : {}),
    drives,
    mountpoint: job.mountpoint,
    ...(job.apiUrl ? { apiOrigin: job.apiUrl } : {}),
    ...(job.configPath ? { configPath: job.configPath } : {}),
    ...(lastError ? { lastError } : {}),
    log: paths.log,
  };
}

export function describeMountJobStatus(status: MountJobStatus, home: string): string {
  if (!status.installed || !status.mountpoint)
    return 'Stopped: no background mount is set up; run `agent-drive mount` to start one.';
  const drive = status.drives.length
    ? `Agent Drive (${status.drives.map((entry) => entry.name).join(', ')})`
    : status.driveName && status.driveId
      ? `${status.driveName} (${status.driveId})`
      : (status.driveName ?? status.driveId ?? 'Agent Drive');
  const shown = tilde(status.mountpoint, home);
  if (status.mounted) return `Running: ${drive} is mounted at ${shown}.`;
  const detail = status.lastError ? ` Last message: ${status.lastError}` : '';
  return status.state === 'running'
    ? `Running: ${drive} is not mounted at ${shown} yet.${detail}`
    : `Stopped: ${drive} is not mounted at ${shown}.${status.lastError ? ` Last error: ${status.lastError}` : ''}`;
}

/** Removes the alias only if this job created it and it is still that same link. */
async function removeOwnedAlias(mountpoint: string, deps: MountJobDeps) {
  const state = await readMountState(deps.home, deps.uid);
  if (state?.created && state.mountpoint === mountpoint) {
    const info = await lstat(mountpoint).catch(() => undefined);
    if (
      info?.isSymbolicLink() &&
      info.dev === state.created.dev &&
      info.ino === state.created.ino &&
      resolve(dirname(mountpoint), await readlink(mountpoint)) === state.actualPath
    )
      await unlink(mountpoint);
  }
  await rm(mountJobPaths(deps.home).state, { force: true });
}

/**
 * Read-only: the launchd state and the installed job if it is ours. Throws when a job or plist
 * under our label is not ours, or when launchctl cannot tell.
 */
export async function inspectMountJob(deps: MountJobDeps) {
  return await inspectJob(deps);
}

export type MountJobInfo = InstalledJob;

/** Byte length of the job's log: lines after this mark belong to later runs. */
async function logSize(deps: MountJobDeps) {
  const text = await readPrivate(mountJobPaths(deps.home).log, deps.uid).catch(() => undefined);
  return Buffer.byteLength(text ?? '');
}

/** Whether a run has started since `mark` (a truncated log counts any start marker). */
export async function mountJobStartedSince(deps: MountJobDeps, mark: number): Promise<boolean> {
  const text = await readPrivate(mountJobPaths(deps.home).log, deps.uid).catch(() => undefined);
  const bytes = Buffer.from(text ?? '');
  const since = bytes.length < mark ? bytes : bytes.subarray(mark);
  return logLines(since.toString('utf8')).includes(MOUNT_JOB_STARTED);
}

/**
 * Starts our installed, stopped job again (bootstrap if unloaded, kickstart if loaded), under
 * the lock and only while `accept` still approves the job. Returns the log mark to wait past.
 */
export async function restartMountJob(
  deps: MountJobDeps,
  accept: (job: MountJobInfo) => boolean,
): Promise<number> {
  return await withLock(deps, async () => {
    const { job } = await inspectJob(deps);
    if (!job || !accept(job))
      throw new Error('The background mount changed while doctor checked it; run doctor again.');
    const state = await assertLoadedIsOurs(deps, job);
    if (state === 'running') throw new Error('The background mount is already starting.');
    const mark = await logSize(deps);
    const target = `gui/${deps.uid}`;
    const result =
      state === 'unloaded'
        ? await deps.exec(LAUNCHCTL, ['bootstrap', target, mountJobPaths(deps.home).plist])
        : await deps.exec(LAUNCHCTL, ['kickstart', `${target}/${MOUNT_JOB_LABEL}`]);
    if (result.code !== 0)
      throw new Error(
        `macOS could not restart the background mount (launchctl exited ${result.code}).`,
      );
    return mark;
  });
}

/** Device, inode and content hash of the plist, to prove it is the same file later. */
async function plistIdentity(deps: MountJobDeps) {
  const path = mountJobPaths(deps.home).plist;
  const info = await lstat(path).catch(() => undefined);
  const text = info?.isFile()
    ? await readPrivate(path, deps.uid).catch(() => undefined)
    : undefined;
  return info && text !== undefined
    ? `${info.dev}:${info.ino}:${createHash('sha256').update(text).digest('hex')}`
    : undefined;
}

/**
 * Removes our job when `isStale` says its program is gone, re-checked under the lock. It refuses
 * a loaded service that runs something else, and deletes the plist only if it is still the exact
 * file inspected (same inode and contents) after the job stopped. Returns whether it removed it.
 */
export async function removeStaleMountJob(
  deps: MountJobDeps,
  isStale: (programArguments: string[]) => Promise<boolean>,
): Promise<boolean> {
  return await withLock(deps, async () => {
    const { job } = await inspectJob(deps);
    if (!job || !(await isStale(job.programArguments))) return false;
    const identity = await plistIdentity(deps);
    const state = await assertLoadedIsOurs(deps, job);
    await stopJob(deps, state);
    if (identity === undefined || (await plistIdentity(deps)) !== identity)
      throw new Error(
        `${tilde(mountJobPaths(deps.home).plist, deps.home)} changed while doctor stopped the old job, so it was left alone; run \`agent-drive doctor\` again.`,
      );
    // ponytail: a swap between this check and unlink is still possible; only a rename-based
    // install could do it, and it would need to land in that instant.
    await unlink(mountJobPaths(deps.home).plist);
    await removeOwnedAlias(job.mountpoint, deps);
    return true;
  });
}

export async function unmountJob(
  mountpoint: string | undefined,
  deps: MountJobDeps,
): Promise<string> {
  const paths = mountJobPaths(deps.home);
  return await withLock(deps, async () => {
    const { state, job } = await inspectJob(deps);
    if (mountpoint !== undefined && (!job || resolve(mountpoint) !== job.mountpoint))
      return `Nothing is mounted at ${tilde(resolve(mountpoint), deps.home)} in the background.`;
    if (!job) return 'Nothing is mounted in the background.';
    await stopJob(deps, state);
    await rm(paths.plist, { force: true });
    await removeOwnedAlias(job.mountpoint, deps);
    return `Unmounted ${tilde(job.mountpoint, deps.home)}.`;
  });
}

/** Run by the job at each start: cap the log (never through a symlink), then mark the run. */
export async function beginMountJobRun(home: string, uid = process.getuid?.() ?? -1) {
  const { log } = mountJobPaths(home);
  const handle = await openPrivate(log, constants.O_WRONLY, uid).catch(() => undefined);
  if (handle) {
    try {
      if ((await handle.stat()).size > LOG_LIMIT_BYTES) await handle.truncate(0);
    } finally {
      await handle.close();
    }
  }
  process.stderr.write(`${MOUNT_JOB_STARTED}\n`);
}
