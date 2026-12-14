import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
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
const LOG_LIMIT_BYTES = 1024 * 1024;
const THROTTLE_SECONDS = 30;
const START_WAIT_MS = 30_000;
// Longer than the job's own 120 s Enable wait, so one full attempt fits.
const ENABLE_WAIT_MS = 150_000;
const STOP_WAIT_MS = 30_000;
const POLL_MS = 500;

export type MountJobDeps = {
  home: string;
  uid: number;
  exec(file: string, args: string[]): Promise<ExecResult>;
  sleep(ms: number): Promise<void>;
  now(): number;
  progress(line: string): void;
};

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
  };
}

export function mountJobPaths(home: string) {
  return {
    plist: join(home, 'Library', 'LaunchAgents', `${MOUNT_JOB_LABEL}.plist`),
    log: join(home, 'Library', 'Logs', 'agent-drive-mount.log'),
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
    `  <key>StandardOutPath</key>${string(spec.logPath)}`,
    `  <key>StandardErrorPath</key>${string(spec.logPath)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** Why a login item cannot point at this CLI copy, or undefined when it can. */
export function temporaryInstallReason(cliPath: string, temporary = tmpdir()): string | undefined {
  const real = resolve(cliPath);
  if (/\/_npx\/|\/pnpm\/dlx\/|\/bunx-/u.test(real) || real.startsWith(`${resolve(temporary)}/`))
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

type InstalledJob = { programArguments: string[]; mountpoint: string; driveId?: string };

function parseJob(text: string): InstalledJob | undefined {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(text)?.[1];
  if (!block) return undefined;
  const programArguments = [...block.matchAll(/<string>([^<]*)<\/string>/gu)].map((match) =>
    unxml(match[1]!),
  );
  const mountpoint = programArguments[programArguments.indexOf('mount') + 1];
  if (!mountpoint || !isAbsolute(mountpoint)) return undefined;
  const drive = programArguments.indexOf('--drive');
  return {
    programArguments,
    mountpoint,
    ...(drive >= 0 && programArguments[drive + 1] ? { driveId: programArguments[drive + 1] } : {}),
  };
}

async function readOptional(path: string) {
  return await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

async function jobState(deps: MountJobDeps): Promise<'running' | 'loaded' | 'unloaded'> {
  const result = await deps.exec(LAUNCHCTL, ['print', `gui/${deps.uid}/${MOUNT_JOB_LABEL}`]);
  if (result.code !== 0) return 'unloaded';
  return /^\s*state = running\s*$/mu.test(result.stdout) ? 'running' : 'loaded';
}

function logLines(log: string | undefined) {
  return (log ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Lines written since the job last started. */
function lastRun(lines: string[]) {
  return lines.slice(lines.lastIndexOf(MOUNT_JOB_STARTED) + 1);
}

function mountedName(lines: string[], shown: string) {
  const suffix = ` at ${shown}`;
  const line = lines.filter((line) => line.startsWith('Mounted ') && line.endsWith(suffix)).at(-1);
  return line?.slice('Mounted '.length, -suffix.length);
}

async function stopJob(deps: MountJobDeps) {
  if ((await jobState(deps)) === 'unloaded') return;
  // bootout sends SIGTERM; the job's own teardown disconnects the Finder domain.
  await deps.exec(LAUNCHCTL, ['bootout', `gui/${deps.uid}/${MOUNT_JOB_LABEL}`]);
  const deadline = deps.now() + STOP_WAIT_MS;
  while ((await jobState(deps)) !== 'unloaded') {
    if (deps.now() >= deadline)
      throw new Error('Could not stop the background mount; run `agent-drive unmount` again.');
    await deps.sleep(POLL_MS);
  }
}

async function removeJob(deps: MountJobDeps) {
  await stopJob(deps);
  await rm(mountJobPaths(deps.home).plist, { force: true });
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

export type MountJobStart =
  | { state: 'mounted'; driveName: string }
  | { state: 'waiting-for-enable' };

/**
 * Installs (or replaces) the LaunchAgent and waits until the job reports its mount. A job that
 * fails or never mounts is removed so nothing crash-loops; a job waiting for the user's one-time
 * Finder Enable click stays installed and mounts by itself afterwards.
 */
export async function startMountJob(
  spec: MountJobSpec,
  deps: MountJobDeps,
): Promise<MountJobStart> {
  const paths = mountJobPaths(deps.home);
  const content = renderMountJob({ ...spec, logPath: paths.log });
  const job = parseJob(content);
  if (!job) throw new Error('Background mount arguments must name an absolute mountpoint.');
  const shown = tilde(job.mountpoint, deps.home);
  if ((await readOptional(paths.plist)) === content) {
    const current = await mountJobStatus(deps);
    if (current.mounted) return { state: 'mounted', driveName: current.driveName! };
  }
  await stopJob(deps);
  // A fresh private log per install, so every line read below belongs to this job.
  await mkdir(dirname(paths.log), { recursive: true });
  await rm(paths.log, { force: true });
  await writeFile(paths.log, '', { mode: 0o600, flag: 'wx' });
  await writeAtomically(paths.plist, content, 0o644);
  const boot = await deps.exec(LAUNCHCTL, ['bootstrap', `gui/${deps.uid}`, paths.plist]);
  if (boot.code !== 0) {
    await rm(paths.plist, { force: true });
    throw new Error(`macOS could not start the background mount (launchctl exited ${boot.code}).`);
  }
  const fail = async (reason: string): Promise<never> => {
    await removeJob(deps);
    throw new Error(reason);
  };
  let deadline = deps.now() + START_WAIT_MS;
  let waitingForEnable = false;
  for (;;) {
    const run = lastRun(logLines(await readOptional(paths.log)));
    const driveName = mountedName(run, shown);
    if (driveName !== undefined) return { state: 'mounted', driveName };
    if (!waitingForEnable && run.includes(ENABLE_PROMPT)) {
      waitingForEnable = true;
      deps.progress(ENABLE_PROMPT);
      deadline = deps.now() + ENABLE_WAIT_MS;
    }
    const last = run.at(-1);
    if (!waitingForEnable && last && (await jobState(deps)) !== 'running') return await fail(last);
    if (deps.now() >= deadline) {
      if (waitingForEnable) return { state: 'waiting-for-enable' };
      return await fail(
        `The background mount did not start within ${START_WAIT_MS / 1000} seconds; details are in ${tilde(paths.log, deps.home)}.`,
      );
    }
    await deps.sleep(POLL_MS);
  }
}

export type MountJobStatus = {
  installed: boolean;
  state: 'running' | 'stopped';
  mounted: boolean;
  driveId?: string;
  driveName?: string;
  mountpoint?: string;
  lastError?: string;
  log: string;
};

export async function mountJobStatus(deps: MountJobDeps): Promise<MountJobStatus> {
  const paths = mountJobPaths(deps.home);
  const text = await readOptional(paths.plist);
  const job = text === undefined ? undefined : parseJob(text);
  const running = (await jobState(deps)) === 'running';
  if (!job)
    return {
      installed: false,
      state: running ? 'running' : 'stopped',
      mounted: false,
      log: paths.log,
    };
  const lines = logLines(await readOptional(paths.log));
  const shown = tilde(job.mountpoint, deps.home);
  const run = lastRun(lines);
  const mounted = running && mountedName(run, shown) !== undefined;
  const driveName = mountedName(lines, shown);
  const lastError = mounted ? undefined : run.at(-1);
  return {
    installed: true,
    state: running ? 'running' : 'stopped',
    mounted,
    ...(job.driveId ? { driveId: job.driveId } : {}),
    ...(driveName ? { driveName } : {}),
    mountpoint: job.mountpoint,
    ...(lastError ? { lastError } : {}),
    log: paths.log,
  };
}

export function describeMountJobStatus(status: MountJobStatus, home: string): string {
  if (!status.installed || !status.mountpoint)
    return 'Stopped: no background mount is set up; run `agent-drive mount` to start one.';
  const drive =
    status.driveName && status.driveId
      ? `${status.driveName} (${status.driveId})`
      : (status.driveName ?? status.driveId ?? 'Agent Drive');
  const shown = tilde(status.mountpoint, home);
  if (status.mounted) return `Running: ${drive} is mounted at ${shown}.`;
  const detail = status.lastError ? ` Last message: ${status.lastError}` : '';
  return status.state === 'running'
    ? `Running: ${drive} is not mounted at ${shown} yet.${detail}`
    : `Stopped: ${drive} is not mounted at ${shown}.${status.lastError ? ` Last error: ${status.lastError}` : ''}`;
}

/** Removes the Finder alias the job left behind, but only a symlink into ~/Library/CloudStorage. */
async function removeFinderAlias(mountpoint: string, home: string) {
  const info = await lstat(mountpoint).catch(() => undefined);
  if (!info?.isSymbolicLink()) return;
  const target = resolve(dirname(mountpoint), await readlink(mountpoint));
  if (target.startsWith(`${join(home, 'Library', 'CloudStorage')}/`)) await unlink(mountpoint);
}

export async function unmountJob(
  mountpoint: string | undefined,
  deps: MountJobDeps,
): Promise<string> {
  const paths = mountJobPaths(deps.home);
  const text = await readOptional(paths.plist);
  const job = text === undefined ? undefined : parseJob(text);
  if (mountpoint !== undefined && (!job || resolve(mountpoint) !== job.mountpoint))
    return `Nothing is mounted at ${tilde(resolve(mountpoint), deps.home)} in the background.`;
  await stopJob(deps);
  if (!job) {
    await rm(paths.plist, { force: true });
    return 'Nothing is mounted in the background.';
  }
  await rm(paths.plist, { force: true });
  await removeFinderAlias(job.mountpoint, deps.home);
  return `Unmounted ${tilde(job.mountpoint, deps.home)}.`;
}

/** Run by the job at each start: cap the log, then mark where this run's lines begin. */
export async function beginMountJobRun(home: string) {
  const { log } = mountJobPaths(home);
  const info = await stat(log).catch(() => undefined);
  if (info && info.size > LOG_LIMIT_BYTES) await truncate(log, 0);
  process.stderr.write(`${MOUNT_JOB_STARTED}\n`);
}
