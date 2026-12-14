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
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * The signed, notarized Finder app release the CLI installs. Update all four values together
 * from the published release asset (`shasum -a 256`, `codesign -dv`).
 */
export const FINDER_APP_RELEASE = {
  version: '0.4.1',
  url: 'https://github.com/dennisonbertram/agent-drive/releases/download/finder-v0.4.1/Agent-Drive-Finder-0.4.1.zip',
  sha256: '5ef12faf21fdaa8343bb99c878458ee06fac58ea8868a7c01463ca5b6158ad99',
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
      // LaunchServices first: a later mount skips registering a copy pluginkit already lists.
      await deps.exec(LSREGISTER, ['-f', installed.app]).catch(() => undefined);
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

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/** One copy of the Finder extension macOS has registered, from `pluginkit -m -v`. */
export type RegisteredExtension = {
  /** The .appex path. */
  path: string;
  version: string | undefined;
  /** The election column: `+`, `-`, ` ` (default), `=` or another marker. */
  marker: string;
};

/**
 * Parses `pluginkit -m -v -i <id>` lines:
 * `<marker>    <id>(<version>)\t<uuid>\t<date>\t<path>`; other lines are ignored.
 */
export function parseExtensionListing(stdout: string): RegisteredExtension[] {
  const found: RegisteredExtension[] = [];
  for (const line of stdout.split('\n')) {
    const fields = line.split('\t');
    const head = /^([+\-=?!])?\s*([\w.-]+)\(([^)]*)\)$/u.exec(fields[0] ?? '');
    const path = fields.at(-1) ?? '';
    // Exactly four fields, so a path cannot be read from the middle of an ambiguous row.
    if (!head || head[2] !== EXTENSION_BUNDLE_ID || fields.length !== 4 || !path.startsWith('/'))
      continue;
    found.push({
      path,
      version: parseAppVersion(head[3]) ? head[3] : undefined,
      marker: head[1] ?? ' ',
    });
  }
  return found;
}

/** Every registered copy with `all`, otherwise the one macOS elects; undefined when pluginkit failed. */
async function listExtensions(deps: FinderSetupDeps, all: boolean) {
  const result = await deps
    .exec('/usr/bin/pluginkit', ['-m', ...(all ? ['-D'] : []), '-v', '-i', EXTENSION_BUNDLE_ID])
    .catch(() => undefined);
  return result?.code === 0 ? parseExtensionListing(result.stdout) : undefined;
}

type Selected = { app: string; version: string | undefined };

/**
 * How a registered copy other than the selected app's relates to it: `older` (a verified older
 * Agent Drive app, safe to unregister), `same` (it serves the same version), or why it is left alone.
 */
async function compareRegistered(
  entry: RegisteredExtension,
  selected: Selected,
  deps: FinderSetupDeps,
) {
  const suffix = `/${EXTENSION_IN_APP}`;
  const app = entry.path.endsWith(suffix) ? entry.path.slice(0, -suffix.length) : undefined;
  // Re-verified with the same checks as a download before its registration is touched.
  const verified = app ? await inspectApp(app, deps) : undefined;
  if (!verified) return 'it is not a verified Agent Drive app';
  if (verified.app === selected.app) return 'same';
  // Unregister only the canonical path that was verified, never one reached through a symlink.
  if (join(verified.app, EXTENSION_IN_APP) !== entry.path) return 'it is not at its real path';
  if (verified.version === undefined || selected.version === undefined)
    return 'its version could not be read';
  const order = compareAppVersions(verified.version, selected.version);
  return order < 0 ? 'older' : order === 0 ? 'same' : `it is newer (${verified.version})`;
}

/** The copy macOS elects and whether it serves `selected`; undefined when pluginkit failed. */
export async function electedFinderExtension(selected: Selected, deps: FinderSetupDeps) {
  const listing = await listExtensions(deps, false);
  if (!listing) return undefined;
  const elected = listing[0];
  // After an in-place update the same path must also report the new version.
  const serves =
    elected !== undefined &&
    (elected.path === join(selected.app, EXTENSION_IN_APP)
      ? elected.version === undefined ||
        selected.version === undefined ||
        compareAppVersions(elected.version, selected.version) === 0
      : (await compareRegistered(elected, selected, deps)) === 'same');
  return { elected, serves };
}

/**
 * True when the selected copy is the only registered one, at its own version, with a plain
 * election: nothing to switch or repair. Registering it again would give it a new pluginkit UUID
 * and make the File Provider briefly report the extension as unavailable.
 */
async function onlyRegisteredCopy(selected: Selected, deps: FinderSetupDeps) {
  const result = await deps
    .exec('/usr/bin/pluginkit', ['-m', '-D', '-v', '-i', EXTENSION_BUNDLE_ID])
    .catch(() => undefined);
  if (result?.code !== 0) return false;
  // Every row naming the extension must parse, so an unreadable second copy is never missed.
  const rows = result.stdout.split('\n').filter((line) => line.includes(EXTENSION_BUNDLE_ID));
  const listing = parseExtensionListing(result.stdout);
  const entry = rows.length === 1 && listing.length === 1 ? listing[0] : undefined;
  return (
    entry !== undefined &&
    entry.path === join(selected.app, EXTENSION_IN_APP) &&
    ['+', '-', ' '].includes(entry.marker) &&
    entry.version !== undefined &&
    selected.version !== undefined &&
    compareAppVersions(entry.version, selected.version) === 0
  );
}

const shellQuote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;
/** Paths come from the file system; control characters must not reach the terminal. */
const printable = (path: string) => path.replace(/[\u0000-\u001f\u007f]/gu, '?');

/**
 * Makes macOS run the selected app's Finder extension: registers the app with LaunchServices,
 * unregisters (never deletes) other registered copies that are verified older Agent Drive apps,
 * registers the selected extension and confirms macOS elects it. Leaves unverified, unreadable and
 * newer copies alone with one line each, never changes the user's on/off choice, and throws a
 * `permanent` error when macOS still elects another copy. Cancellation stops it only before
 * anything is unregistered.
 */
export async function switchFinderExtension(
  selected: Selected,
  deps: FinderSetupDeps,
  signal?: AbortSignal,
) {
  const appex = join(selected.app, EXTENSION_IN_APP);
  // Without a LaunchServices record macOS ignores the extension of an app outside /Applications.
  await deps.exec(LSREGISTER, ['-f', selected.app]).catch(() => undefined);
  throwIfAborted(signal);
  const older: string[] = [];
  for (const entry of (await listExtensions(deps, true)) ?? []) {
    if (entry.path === appex) continue;
    const relation = await compareRegistered(entry, selected, deps);
    throwIfAborted(signal);
    if (relation === 'older') older.push(entry.path);
    else if (relation !== 'same')
      deps.progress(
        `Left the Agent Drive Finder extension at ${printable(tilde(entry.path, deps.home))} registered because ${relation}.`,
      );
  }
  // No cancellation check from here on: an unregister is always followed by the registration.
  const removed: string[] = [];
  for (const path of older) {
    const result = await deps.exec('/usr/bin/pluginkit', ['-r', path]).catch(() => undefined);
    if (result?.code === 0) removed.push(path);
  }
  await registerFinderExtension(selected.app, deps);
  let state = await electedFinderExtension(selected, deps);
  // macOS can take a moment to elect a copy it has just registered.
  for (let attempt = 0; attempt < 3 && !state?.serves; attempt += 1) {
    await delay(500);
    state = await electedFinderExtension(selected, deps);
  }
  if (!state?.serves) {
    // Never leave the Mac with fewer registered copies than before.
    for (const path of removed)
      await deps.exec('/usr/bin/pluginkit', ['-a', path]).catch(() => undefined);
    const elected = state?.elected;
    throw Object.assign(
      new Error(
        elected
          ? `Finder is using the Agent Drive extension at ${printable(elected.path)} (${versionLabel(elected.version)}) instead of ${printable(appex)}; run \`pluginkit -r ${printable(shellQuote(elected.path))}\` and then \`agent-drive mount\` again.`
          : `macOS has not registered the Agent Drive Finder extension in ${tilde(selected.app, deps.home)}; restart the Mac and run \`agent-drive mount\` again.`,
      ),
      // A restart cannot fix this; the background job stops instead of looping.
      { permanent: true },
    );
  }
  for (const path of removed)
    deps.progress(
      `Switched Finder to Agent Drive for Finder ${versionLabel(selected.version)} (the older copy in ${tilde(dirname(path.slice(0, -EXTENSION_IN_APP.length - 1)), deps.home)} stays on disk but is no longer registered).`,
    );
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
  const { verified, best, replace, blocked } = await surveyFinderApps(deps, signal);
  // Every mount re-checks which copy macOS runs, which also repairs an earlier failed switch;
  // a copy that is already the only one registered is left as it is. Installs always register.
  const use = async (found: FinderApp) => {
    if (!(await onlyRegisteredCopy(found, deps))) await switchFinderExtension(found, deps, signal);
    throwIfAborted(signal);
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
    await switchFinderExtension(app, deps, signal);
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
  await switchFinderExtension(installed, deps, signal);
  throwIfAborted(signal);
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
