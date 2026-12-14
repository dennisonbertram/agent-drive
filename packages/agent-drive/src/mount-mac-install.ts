import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The signed, notarized Finder app release the CLI installs. Update all four values together
 * from the published release asset (`shasum -a 256`, `codesign -dv`).
 */
export const FINDER_APP_RELEASE = {
  version: '0.3.1',
  url: 'https://github.com/dennisonbertram/agent-drive/releases/download/finder-v0.3.1/Agent-Drive-Finder-0.3.1.zip',
  sha256: 'e3e92e5d8a5cc90b51804475cbc9314ebf75bb1ba32532152e10915d22f71a5f',
  teamId: 'ZJGVG56S32',
} as const;

/**
 * The oldest Finder app the CLI still runs. When an update fails, an installed app below this is
 * refused instead of used as a fallback; raise it to retire a release with a known problem.
 */
export const MIN_SAFE_FINDER_VERSION = '0.3.1';

/**
 * The first Agent Drive.app whose helper mounts every drive in one Finder location
 * (`connect-drives`). Older apps mount one drive per location; the CLI detects that and falls back.
 */
export const FINDER_APP_SINGLE_MOUNT_VERSION = '0.4.0';

/**
 * First Agent Drive.app version whose Finder extension applies offline folders. Once
 * FINDER_APP_RELEASE is at least this version, `mount` upgrades older verified apps to it.
 */
export const MIN_OFFLINE_APP_VERSION = '0.4.0';

const APP_NAME = 'Agent Drive.app';
const APP_BUNDLE_ID = 'xyz.agentdrive.finder';
export const EXTENSION_BUNDLE_ID = 'xyz.agentdrive.finder.fileprovider';
const HELPER_IN_APP = 'Contents/MacOS/AgentDriveFinder';
const EXTENSION_IN_APP = 'Contents/PlugIns/AgentDriveFileProvider.appex';
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** An update has a working fallback, so it gives up sooner than a first install. */
const UPGRADE_DOWNLOAD_TIMEOUT_MS = 60_000;
const BACKUP_PREFIX = '.agent-drive-finder-old-';
const EXEC_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

export type ExecResult = { code: number; stdout: string; stderr: string };

/** Printed while a fresh install waits for the user to turn the Finder extension on. */
export const ENABLE_PROMPT =
  'Click Agent Drive in the Finder sidebar and choose Enable; the mount will continue by itself.';

/** Everything the Finder setup touches outside this module, injectable for tests. */
export type FinderSetupDeps = {
  fetch: typeof fetch;
  exec(file: string, args: string[]): Promise<ExecResult>;
  home: string;
  systemApplications: string;
  progress(line: string): void;
  /** Test seam only; production always uses FINDER_APP_RELEASE. */
  release?: { version: string; url: string; sha256: string; teamId: string };
};

/** A verified Agent Drive.app the mount can use. */
export type FinderApp = {
  /** The bundle's real path. */
  app: string;
  helper: string;
  /** CFBundleShortVersionString, or undefined when it is not a plain x.y.z version. */
  version: string | undefined;
  /** True when this call just installed or upgraded it. */
  installed: boolean;
};

function parseAppVersion(text: string | undefined) {
  const match = /^(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?$/u.exec(text?.trim() ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : undefined;
}

/** Negative when `a` is older than `b`; a missing or unparseable version is older than any x.y.z. */
export function compareAppVersions(a: string | undefined, b: string | undefined): number {
  const left = parseAppVersion(a);
  const right = parseAppVersion(b);
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return 0;
}

/** Reads CFBundleShortVersionString; undefined when unreadable or not x.y.z. */
async function readAppVersion(app: string, deps: FinderSetupDeps) {
  const result = await deps
    .exec('/usr/bin/plutil', [
      '-extract',
      'CFBundleShortVersionString',
      'raw',
      '-o',
      '-',
      join(app, 'Contents', 'Info.plist'),
    ])
    .catch(() => undefined);
  const version = result?.code === 0 ? result.stdout.trim() : '';
  return parseAppVersion(version) ? version : undefined;
}

const versionLabel = (version: string | undefined) => version ?? '(unknown version)';

/** Minimal child environment: never passes AGENT_DRIVE_* or other secrets to helpers. */
export function childEnvironment(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    'USER',
    'LOGNAME',
    'LANG',
    '__CF_USER_TEXT_ENCODING',
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^LC_[A-Z0-9_]+$/.test(key) && value !== undefined) env[key] = value;
  }
  return env as NodeJS.ProcessEnv;
}

export function defaultFinderSetupDeps(): FinderSetupDeps {
  return {
    fetch: (...args) => fetch(...args),
    exec: (file, args) =>
      new Promise((resolveExec) => {
        execFile(
          file,
          args,
          {
            env: childEnvironment(),
            shell: false,
            timeout: EXEC_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
            encoding: 'utf8',
          },
          (error, stdout, stderr) => {
            const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
            resolveExec({ code, stdout, stderr });
          },
        );
      }),
    home: homedir(),
    systemApplications: '/Applications',
    progress: (line) => process.stderr.write(`${line}\n`),
  };
}

function tilde(path: string, home: string) {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

async function exists(path: string) {
  return await lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

function allowedDownloadUrl(url: URL) {
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'))
  );
}

/** Thrown when the mount is cancelled; callers end quietly. */
export function throwIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted)
    throw Object.assign(new Error('Agent Drive mount was cancelled.'), { name: 'AbortError' });
}

/** Errors the update path tells apart: network, a failed check, or a concurrent change. */
function failure(
  name: 'DownloadError' | 'IntegrityError' | 'ChangedError' | 'RestoreError',
  message: string,
) {
  return Object.assign(new Error(message), { name });
}

const OFFLINE =
  'Could not download Agent Drive for Finder; check your internet connection and run `agent-drive mount` again.';

async function download(
  deps: FinderSetupDeps,
  cancel: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Buffer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  let url = new URL((deps.release ?? FINDER_APP_RELEASE).url);
  for (let hop = 0; ; hop += 1) {
    if (!allowedDownloadUrl(url))
      throw failure(
        'IntegrityError',
        `The Agent Drive for Finder download redirected to an unexpected host (${url.host}); nothing was installed.`,
      );
    let response: Response;
    try {
      response = await deps.fetch(url, { redirect: 'manual', signal });
    } catch {
      throwIfAborted(cancel);
      throw failure('DownloadError', OFFLINE);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (!location || hop >= MAX_REDIRECTS) throw failure('DownloadError', OFFLINE);
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw failure('DownloadError', OFFLINE);
    }
    const tooLarge = failure(
      'IntegrityError',
      'The Agent Drive for Finder download is larger than expected; nothing was installed.',
    );
    if (Number(response.headers.get('content-length') ?? 0) > MAX_DOWNLOAD_BYTES) {
      await response.body.cancel().catch(() => undefined);
      throw tooLarge;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > MAX_DOWNLOAD_BYTES) throw tooLarge;
        chunks.push(Buffer.from(next.value));
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (error === tooLarge) throw error;
      throwIfAborted(cancel);
      throw failure('DownloadError', OFFLINE);
    }
    return Buffer.concat(chunks, size);
  }
}

/**
 * The pinned team's Developer ID distribution signature: an Apple anchor, a Developer ID
 * intermediate and a Developer ID Application leaf, so a same-team development build never passes.
 */
function codeRequirement(identifier: string, teamId: string) {
  return `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and identifier "${identifier}" and certificate leaf[subject.OU] = "${teamId}"`;
}

async function mustSucceed(deps: FinderSetupDeps, file: string, args: string[], message: string) {
  const result = await deps.exec(file, args);
  if (result.code !== 0) throw new Error(message);
  return result;
}

/** Checks the app and its extension carry the pinned team's Developer ID signature. */
async function signatureVerifies(app: string, teamId: string, deps: FinderSetupDeps) {
  const appCheck = await deps.exec('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    `-R=${codeRequirement(APP_BUNDLE_ID, teamId)}`,
    app,
  ]);
  if (appCheck.code !== 0) return false;
  const extension = await deps.exec('/usr/bin/codesign', [
    '--verify',
    '--strict',
    `-R=${codeRequirement(EXTENSION_BUNDLE_ID, teamId)}`,
    join(app, EXTENSION_IN_APP),
  ]);
  return extension.code === 0;
}

/** Gatekeeper's verdict: 'ok' only for notarized Developer ID software. */
async function gatekeeper(app: string, deps: FinderSetupDeps) {
  const result = await deps
    .exec('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', app])
    .catch(() => undefined);
  if (result?.code !== 0) return 'rejected';
  return /^source=Notarized Developer ID$/mu.test(`${result.stdout}\n${result.stderr}`)
    ? 'ok'
    : 'unnotarized';
}

type Inspected = FinderApp & { dev: number; ino: number };

/**
 * Verifies the bundle at `path`, resolved to its real path, with the same checks as a fresh
 * download (helper, Developer ID signature, notarization) and reads its version. The result is
 * bound to the bundle's dev/inode; undefined when any check fails or the bundle changed meanwhile.
 */
async function inspectApp(path: string, deps: FinderSetupDeps): Promise<Inspected | undefined> {
  const teamId = (deps.release ?? FINDER_APP_RELEASE).teamId;
  const app = await realpath(path).catch(() => undefined);
  if (!app) return undefined;
  const before = await lstat(app).catch(() => undefined);
  if (!before?.isDirectory()) return undefined;
  const helper = join(app, HELPER_IN_APP);
  const executable = await stat(helper)
    .then((metadata) => metadata.isFile() && access(helper, constants.X_OK).then(() => true))
    .catch(() => false);
  if (
    !executable ||
    !(await signatureVerifies(app, teamId, deps)) ||
    (await gatekeeper(app, deps)) !== 'ok'
  )
    return undefined;
  const version = await readAppVersion(app, deps);
  const after = await lstat(app).catch(() => undefined);
  if (!after || after.dev !== before.dev || after.ino !== before.ino) return undefined;
  return { app, helper, version, installed: false, dev: before.dev, ino: before.ino };
}

/** The ~/Applications entry selected for replacement, as seen before the download. */
type Occupant = { entryDev: number; entryIno: number; app: string; version: string };

async function sameOccupant(path: string, occupant: Occupant, deps: FinderSetupDeps) {
  const entry = await lstat(path).catch(() => undefined);
  if (entry?.dev !== occupant.entryDev || entry.ino !== occupant.entryIno) return false;
  const app = await realpath(path).catch(() => undefined);
  return app === occupant.app && (await readAppVersion(app, deps)) === occupant.version;
}

/**
 * Downloads, verifies and installs the pinned app into ~/Applications. With `replace`, that
 * occupant is moved into a private backup folder only if it is still the same bundle, and is
 * restored on any failure; the backup is deleted only once the new copy is in place, verified and
 * registered. Cancellation is not checked between the renames, so the swap completes or rolls back.
 */
async function installFinderApp(
  deps: FinderSetupDeps,
  signal: AbortSignal | undefined,
  upgrade: { from: string; replace: Occupant | undefined } | undefined,
): Promise<{ app: Inspected; registered: boolean }> {
  const release = deps.release ?? FINDER_APP_RELEASE;
  const userApplications = join(deps.home, 'Applications');
  const target = join(userApplications, APP_NAME);
  deps.progress(
    upgrade
      ? `Updating Agent Drive for Finder from ${upgrade.from} to ${release.version}…`
      : 'Installing Agent Drive for Finder (one time)…',
  );
  // Stage under the home volume so the final rename is atomic; mkdtemp creates the dir 0700.
  const caches = join(deps.home, 'Library', 'Caches');
  await mkdir(caches, { recursive: true });
  const work = await mkdtemp(join(caches, 'agent-drive-finder-'));
  try {
    const zip = await download(
      deps,
      signal,
      upgrade ? UPGRADE_DOWNLOAD_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS,
    );
    throwIfAborted(signal);
    if (createHash('sha256').update(zip).digest('hex') !== release.sha256)
      throw failure(
        'IntegrityError',
        'The Agent Drive for Finder download did not match its pinned checksum; nothing was installed.',
      );
    const zipPath = join(work, 'finder.zip');
    await writeFile(zipPath, zip, { mode: 0o600, flag: 'wx' });
    const extracted = join(work, 'app');
    await mkdir(extracted, { mode: 0o700 });
    await mustSucceed(
      deps,
      '/usr/bin/ditto',
      ['-x', '-k', zipPath, extracted],
      'Could not unpack the Agent Drive for Finder download; nothing was installed.',
    );
    const staged = join(extracted, APP_NAME);
    const stagedMetadata = await lstat(staged).catch(() => undefined);
    if (!stagedMetadata?.isDirectory())
      throw failure(
        'IntegrityError',
        'The Agent Drive for Finder download did not contain Agent Drive.app; nothing was installed.',
      );
    if (!(await signatureVerifies(staged, release.teamId, deps)))
      throw failure(
        'IntegrityError',
        'The downloaded Agent Drive.app is not signed by Agent Drive; nothing was installed.',
      );
    const verdict = await gatekeeper(staged, deps);
    if (verdict === 'rejected')
      throw failure(
        'IntegrityError',
        'macOS Gatekeeper rejected the downloaded Agent Drive.app; nothing was installed.',
      );
    if (verdict !== 'ok')
      throw failure(
        'IntegrityError',
        'The downloaded Agent Drive.app is not notarized by Apple; nothing was installed.',
      );
    // A mismatch would re-download on every mount; refuse it like any other bad download.
    if (compareAppVersions(await readAppVersion(staged, deps), release.version) !== 0)
      throw failure(
        'IntegrityError',
        `The downloaded Agent Drive.app is not version ${release.version}; nothing was installed.`,
      );
    throwIfAborted(signal);
    const changed = failure(
      'ChangedError',
      `${tilde(target, deps.home)} changed during setup; run \`agent-drive mount\` again.`,
    );
    await mkdir(userApplications, { recursive: true });
    let backupDir: string | undefined;
    let backup: string | undefined;
    if (upgrade?.replace) {
      // Never move aside an app this run did not select.
      if (!(await sameOccupant(target, upgrade.replace, deps))) throw changed;
      // mkdtemp names never collide with a leftover backup; the folder is 0700.
      backupDir = await mkdtemp(join(userApplications, BACKUP_PREFIX));
      backup = join(backupDir, APP_NAME);
      try {
        await rename(target, backup);
      } catch (error) {
        await rmdir(backupDir).catch(() => undefined);
        throw new Error(
          `Could not move the old Agent Drive.app aside (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}); nothing was changed.`,
        );
      }
    }
    let placed = false;
    try {
      try {
        await rename(staged, target);
        placed = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') throw changed;
        throw new Error(
          `Could not move Agent Drive.app into ${tilde(userApplications, deps.home)} (${code ?? 'unknown error'}).`,
        );
      }
      // The bundle now at the target must be the one just verified, checked again in place.
      const installed = await inspectApp(target, deps);
      if (
        installed?.dev !== stagedMetadata.dev ||
        installed.ino !== stagedMetadata.ino ||
        compareAppVersions(installed.version, release.version) !== 0
      )
        throw failure(
          'IntegrityError',
          'The installed Agent Drive.app failed verification; nothing was installed.',
        );
      const registered = await registerFinderExtension(installed.app, deps);
      // Keep the old copy until macOS has accepted the new extension.
      if (!registered && backup)
        throw new Error(
          'macOS did not register the updated Finder extension; nothing was installed.',
        );
      if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      return { app: { ...installed, installed: true }, registered };
    } catch (error) {
      // Remove only the bundle this call moved in (same inode), then put the old one back.
      const ours =
        placed &&
        (await lstat(target).then(
          (metadata) => metadata.dev === stagedMetadata.dev && metadata.ino === stagedMetadata.ino,
          () => false,
        ));
      if (!backup) {
        if (ours) await rm(target, { recursive: true, force: true });
        throw error;
      }
      try {
        if (placed && !ours) throw error;
        if (ours) await rm(target, { recursive: true, force: true });
        await rename(backup, target);
      } catch {
        // The caller must not fall back to the old path: it no longer holds the old app.
        throw failure(
          'RestoreError',
          `Could not restore the previous Agent Drive.app; it is saved at ${tilde(backup, deps.home)}.`,
        );
      }
      await rmdir(backupDir!).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Registers the extension of a verified bundle with macOS; true when pluginkit accepted it. */
export async function registerFinderExtension(app: string, deps: FinderSetupDeps) {
  const result = await deps
    .exec('/usr/bin/pluginkit', ['-a', join(app, EXTENSION_IN_APP)])
    .catch(() => undefined);
  return result?.code === 0;
}

/**
 * The user's choice for the Finder extension, from the first column of `pluginkit -m`:
 * `+` on, `-` off, blank the system default, `=` superseded by another copy, `?` unknown.
 * `none` means macOS has not registered it; `error` that pluginkit itself failed.
 */
export type ExtensionElection =
  | 'on'
  | 'off'
  | 'default'
  | 'superseded'
  | 'unknown'
  | 'none'
  | 'error';

export async function extensionElection(deps: FinderSetupDeps): Promise<ExtensionElection> {
  const result = await deps
    .exec('/usr/bin/pluginkit', ['-m', '-i', EXTENSION_BUNDLE_ID])
    .catch(() => undefined);
  if (!result || result.code !== 0) return 'error';
  const line = result.stdout.split('\n').find((entry) => entry.includes(EXTENSION_BUNDLE_ID));
  if (line === undefined) return 'none';
  const marker = /^([+\-=?!])?\s/u.exec(line)?.[1];
  return marker === '+'
    ? 'on'
    : marker === '-'
      ? 'off'
      : marker === '='
        ? 'superseded'
        : marker === undefined
          ? 'default'
          : 'unknown';
}

/**
 * After a crash between the two renames of an update, ~/Applications/Agent Drive.app is missing
 * and the old copy sits in a backup folder. Puts the highest verified backup back.
 */
async function recoverInterruptedUpdate(deps: FinderSetupDeps) {
  const userApplications = join(deps.home, 'Applications');
  const target = join(userApplications, APP_NAME);
  if (await exists(target)) return;
  const names = await readdir(userApplications).catch(() => [] as string[]);
  let restore: { dir: string; app: Inspected } | undefined;
  for (const name of names.filter((entry) => entry.startsWith(BACKUP_PREFIX))) {
    const dir = join(userApplications, name);
    const entry = await lstat(join(dir, APP_NAME)).catch(() => undefined);
    if (!entry?.isDirectory()) continue;
    const app = await inspectApp(join(dir, APP_NAME), deps);
    if (app && (!restore || compareAppVersions(app.version, restore.app.version) > 0))
      restore = { dir, app };
  }
  if (!restore) return;
  const restored = await rename(join(restore.dir, APP_NAME), target).then(
    () => true,
    () => false,
  );
  if (!restored) return;
  await rmdir(restore.dir).catch(() => undefined);
  deps.progress(
    `Restored Agent Drive for Finder ${versionLabel(restore.app.version)} after an interrupted update.`,
  );
}

/**
 * Verifies the copies in /Applications and ~/Applications without changing anything. `blocked`
 * explains why the ~/Applications install target cannot be used; `replace` is the verified older
 * copy there that an update may replace.
 */
async function surveyFinderApps(deps: FinderSetupDeps, signal: AbortSignal | undefined) {
  const userCopy = join(deps.home, 'Applications', APP_NAME);
  const systemReal = await realpath(deps.systemApplications).catch(() => deps.systemApplications);
  const inSystem = (path: string) => path === systemReal || path.startsWith(`${systemReal}/`);
  const verified: Inspected[] = [];
  let replace: Occupant | undefined;
  let blocked: string | undefined;
  let unverifiedUserCopy = false;
  for (const candidate of [join(deps.systemApplications, APP_NAME), userCopy]) {
    const entry = await lstat(candidate).catch(() => undefined);
    if (!entry) continue;
    const found = await inspectApp(candidate, deps);
    throwIfAborted(signal);
    if (candidate !== userCopy) {
      if (found) verified.push(found);
      continue;
    }
    if (!found) {
      unverifiedUserCopy = true;
      blocked = `${tilde(userCopy, deps.home)} failed signature verification`;
    }
    // Classified by real path: a copy reached through a symlink into /Applications is never replaced.
    else if (inSystem(found.app))
      blocked = `${tilde(userCopy, deps.home)} is the copy in ${tilde(deps.systemApplications, deps.home)}`;
    else {
      verified.push(found);
      if (found.version !== undefined)
        replace = {
          entryDev: entry.dev,
          entryIno: entry.ino,
          app: found.app,
          version: found.version,
        };
    }
  }
  // Ties keep the first found, so /Applications wins at equal versions as before.
  const best = verified.reduce<Inspected | undefined>(
    (found, next) => (!found || compareAppVersions(next.version, found.version) > 0 ? next : found),
    undefined,
  );
  return { verified, best, replace, blocked, unverifiedUserCopy, userCopy, inSystem };
}

export type FoundFinderApp =
  | { app: string; helper: string; version: string | undefined }
  /** An unverified copy in ~/Applications: it blocks the install target and is never replaced. */
  | { blocked: string };

/**
 * The verified Agent Drive.app `mount` would use, found without installing, updating or
 * registering anything (for `doctor`). Undefined when there is none and the install target is free.
 */
export async function findFinderApp(
  deps: FinderSetupDeps,
  signal?: AbortSignal,
): Promise<FoundFinderApp | undefined> {
  const { best, unverifiedUserCopy, userCopy } = await surveyFinderApps(deps, signal);
  if (best) return { app: best.app, helper: best.helper, version: best.version };
  return unverifiedUserCopy ? { blocked: userCopy } : undefined;
}

const plain = ({ app, helper, version, installed }: FinderApp): FinderApp => ({
  app,
  helper,
  version,
  installed,
});

/**
 * Returns the highest-version Agent Drive.app in /Applications or ~/Applications that passes the
 * same checks as a fresh download. When every one has a known version older than the pinned
 * release, installs that release into ~/Applications, replacing only the verified older copy it
 * selected there; /Applications is never modified. If the update fails, a verified older app at
 * or above MIN_SAFE_FINDER_VERSION is re-verified and used with a one-line notice. With
 * `upgrade: false` (the background job) it never downloads while a verified app exists.
 * Shared by `mount` and `doctor`; the returned paths are real paths, verified last.
 */
export async function ensureLatestFinderApp(
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
  {
    signal,
    upgrade = true,
  }: { signal?: AbortSignal | undefined; upgrade?: boolean | undefined } = {},
): Promise<FinderApp> {
  const release = deps.release ?? FINDER_APP_RELEASE;
  await recoverInterruptedUpdate(deps);
  throwIfAborted(signal);
  const { verified, best, replace, blocked, inSystem } = await surveyFinderApps(deps, signal);
  const use = async (found: FinderApp) => {
    await registerFinderExtension(found.app, deps);
    return plain(found);
  };
  if (!best) {
    if (blocked)
      throw new Error(
        `${blocked}; remove it or set AGENT_DRIVE_FINDER_HELPER to use your own build.`,
      );
    // First install: fails closed. Only this fresh copy is turned on, and only when macOS holds no
    // choice for the extension yet: an earlier "off" survives reinstalling the app.
    const { app, registered } = await installFinderApp(deps, signal, undefined);
    throwIfAborted(signal);
    if (registered && ['none', 'default'].includes(await extensionElection(deps)))
      await deps
        .exec('/usr/bin/pluginkit', ['-e', 'use', '-i', EXTENSION_BUNDLE_ID])
        .catch(() => undefined);
    throwIfAborted(signal);
    return plain(app);
  }
  // Only positive evidence that every copy is older authorizes an update; unknown means keep it.
  if (
    best.version === undefined ||
    verified.some((found) => found.version === undefined) ||
    compareAppVersions(best.version, release.version) >= 0
  )
    return await use(best);
  const unsupported = compareAppVersions(best.version, MIN_SAFE_FINDER_VERSION) < 0;
  if (!upgrade) {
    if (unsupported)
      throw new Error(
        `Agent Drive for Finder ${best.version} is no longer supported; run \`agent-drive mount\` in a terminal to update it.`,
      );
    return await use(best);
  }
  const fallBack = async (reason: string) => {
    if (unsupported)
      throw new Error(
        `Agent Drive for Finder ${best.version} is no longer supported, and the update to ${release.version} ${reason}.`,
      );
    deps.progress(
      `Using Agent Drive for Finder ${best.version}; the update to ${release.version} ${reason}.`,
    );
    // Select and verify again: the app that receives the mount token is checked last.
    return await ensureLatestFinderApp(deps, { signal, upgrade: false });
  };
  if (blocked) return await fallBack(`could not be installed because ${blocked}`);
  let installed: Inspected;
  try {
    installed = (await installFinderApp(deps, signal, { from: best.version, replace })).app;
  } catch (error) {
    const name = (error as Error).name;
    if (name === 'AbortError' || name === 'RestoreError') throw error;
    return await fallBack(
      name === 'DownloadError'
        ? 'could not be downloaded'
        : name === 'IntegrityError'
          ? 'failed verification and was not installed'
          : 'could not be installed',
    );
  }
  throwIfAborted(signal);
  const older = verified.find((found) => inSystem(found.app));
  if (older)
    deps.progress(
      `An older Agent Drive for Finder ${versionLabel(older.version)} remains in ${tilde(deps.systemApplications, deps.home)}; using the new copy in ~/Applications.`,
    );
  return plain(installed);
}

/** The Finder helper path of {@link ensureLatestFinderApp}'s app. */
export async function ensureFinderHelper(
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
  signal?: AbortSignal,
  options: { upgrade?: boolean } = {},
): Promise<string> {
  return (await ensureLatestFinderApp(deps, { signal, ...options })).helper;
}

/** Shows a mounted folder in Finder (always Finder, never another app); best effort. */
export async function revealInFinder(
  path: string,
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
) {
  await deps.exec('/usr/bin/open', ['-a', 'Finder', path]).catch(() => undefined);
}
