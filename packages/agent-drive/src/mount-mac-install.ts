import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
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

const APP_NAME = 'Agent Drive.app';
const APP_BUNDLE_ID = 'xyz.agentdrive.finder';
export const EXTENSION_BUNDLE_ID = 'xyz.agentdrive.finder.fileprovider';
const HELPER_IN_APP = 'Contents/MacOS/AgentDriveFinder';
const EXTENSION_IN_APP = 'Contents/PlugIns/AgentDriveFileProvider.appex';
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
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
  /** The bundle's path (its real path when it was already installed). */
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

const OFFLINE =
  'Could not download Agent Drive for Finder; check your internet connection and run `agent-drive mount` again.';

async function download(deps: FinderSetupDeps, cancel?: AbortSignal): Promise<Buffer> {
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  let url = new URL((deps.release ?? FINDER_APP_RELEASE).url);
  for (let hop = 0; ; hop += 1) {
    if (!allowedDownloadUrl(url))
      throw new Error(
        `The Agent Drive for Finder download redirected to an unexpected host (${url.host}); nothing was installed.`,
      );
    let response: Response;
    try {
      response = await deps.fetch(url, { redirect: 'manual', signal });
    } catch {
      throwIfAborted(cancel);
      throw new Error(OFFLINE);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (!location || hop >= MAX_REDIRECTS) throw new Error(OFFLINE);
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(OFFLINE);
    }
    const tooLarge = new Error(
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
      throw new Error(OFFLINE);
    }
    return Buffer.concat(chunks, size);
  }
}

function codeRequirement(identifier: string, teamId: string) {
  return `anchor apple generic and identifier "${identifier}" and certificate leaf[subject.OU] = "${teamId}"`;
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

/**
 * Downloads, verifies and installs the pinned app into ~/Applications. Returns the app path.
 * With `replace`, the verified older copy there is moved aside first and restored on any failure;
 * it is deleted only once the new copy is in place and verified.
 */
async function installFinderApp(
  deps: FinderSetupDeps,
  signal: AbortSignal | undefined,
  upgrade: { from: string | undefined; replace: boolean } | undefined,
): Promise<string> {
  const release = deps.release ?? FINDER_APP_RELEASE;
  const userApplications = join(deps.home, 'Applications');
  const target = join(userApplications, APP_NAME);
  deps.progress(
    upgrade
      ? `Updating Agent Drive for Finder from ${versionLabel(upgrade.from)} to ${release.version}…`
      : 'Installing Agent Drive for Finder (one time)…',
  );
  // Stage under the home volume so the final rename is atomic; mkdtemp creates the dir 0700.
  const caches = join(deps.home, 'Library', 'Caches');
  await mkdir(caches, { recursive: true });
  const work = await mkdtemp(join(caches, 'agent-drive-finder-'));
  try {
    const zip = await download(deps, signal);
    throwIfAborted(signal);
    if (createHash('sha256').update(zip).digest('hex') !== release.sha256)
      throw new Error(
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
      throw new Error(
        'The Agent Drive for Finder download did not contain Agent Drive.app; nothing was installed.',
      );
    if (!(await signatureVerifies(staged, release.teamId, deps)))
      throw new Error(
        'The downloaded Agent Drive.app is not signed by Agent Drive; nothing was installed.',
      );
    const gatekeeper = await mustSucceed(
      deps,
      '/usr/sbin/spctl',
      ['--assess', '--type', 'execute', '-vv', staged],
      'macOS Gatekeeper rejected the downloaded Agent Drive.app; nothing was installed.',
    );
    if (!/^source=Notarized Developer ID$/mu.test(`${gatekeeper.stdout}\n${gatekeeper.stderr}`))
      throw new Error(
        'The downloaded Agent Drive.app is not notarized by Apple; nothing was installed.',
      );
    // A mismatch would re-download on every mount; refuse it like any other bad download.
    if (compareAppVersions(await readAppVersion(staged, deps), release.version) !== 0)
      throw new Error(
        `The downloaded Agent Drive.app is not version ${release.version}; nothing was installed.`,
      );
    throwIfAborted(signal);
    await mkdir(userApplications, { recursive: true });
    // mkdtemp names never collide with a leftover backup; the folder is 0700.
    const backupDir = upgrade?.replace
      ? await mkdtemp(join(userApplications, '.agent-drive-finder-old-'))
      : undefined;
    const backup = backupDir && join(backupDir, APP_NAME);
    if (backup)
      await rename(target, backup).catch(async (error: NodeJS.ErrnoException) => {
        await rm(backupDir!, { recursive: true, force: true });
        throw new Error(
          `Could not move the old Agent Drive.app aside (${error.code ?? 'unknown error'}); nothing was changed.`,
        );
      });
    let placed = false;
    try {
      try {
        await rename(staged, target);
        placed = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST')
          throw new Error(
            `${tilde(target, deps.home)} appeared during setup; run \`agent-drive mount\` again.`,
          );
        throw new Error(
          `Could not move Agent Drive.app into ${tilde(userApplications, deps.home)} (${code ?? 'unknown error'}).`,
        );
      }
      if (!(await signatureVerifies(target, release.teamId, deps)))
        throw new Error(
          'The installed Agent Drive.app failed signature verification; nothing was installed.',
        );
    } catch (error) {
      // Only the bundle this call moved in is removed; the old one goes back where it was.
      if (!backup) {
        if (placed) await rm(target, { recursive: true, force: true });
        throw error;
      }
      try {
        if (placed) await rm(target, { recursive: true, force: true });
        await rename(backup, target);
      } catch {
        // The caller must not fall back to the old path: it no longer holds the old app.
        throw Object.assign(
          new Error(
            `Could not restore the previous Agent Drive.app; it is saved at ${tilde(backup, deps.home)}.`,
          ),
          { name: 'RestoreError' },
        );
      }
      await rm(backupDir!, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    return target;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Registers the extension of a verified bundle with macOS; true when pluginkit accepted it. */
async function registerExtension(app: string, deps: FinderSetupDeps) {
  const result = await deps
    .exec('/usr/bin/pluginkit', ['-a', join(app, EXTENSION_IN_APP)])
    .catch(() => undefined);
  return result?.code === 0;
}

/**
 * Returns the highest-version correctly signed Agent Drive.app in /Applications or ~/Applications.
 * When none is at least the pinned release, installs that release into ~/Applications, replacing
 * only a verified older copy there; /Applications is never modified. If an upgrade fails, the
 * verified older app is used with a one-line notice. Shared by `mount` and `doctor`.
 */
export async function ensureLatestFinderApp(
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
  { signal }: { signal?: AbortSignal | undefined } = {},
): Promise<FinderApp> {
  const release = deps.release ?? FINDER_APP_RELEASE;
  const userApplications = join(deps.home, 'Applications');
  const verified: (FinderApp & { inUserApplications: boolean })[] = [];
  let unverifiedUserCopy = false;
  for (const directory of [deps.systemApplications, userApplications]) {
    const candidate = join(directory, APP_NAME);
    if (!(await exists(candidate))) continue;
    const app = await realpath(candidate).catch(() => undefined);
    const helper = app && join(app, HELPER_IN_APP);
    const usable =
      helper !== undefined &&
      (await stat(helper)
        .then((metadata) => metadata.isFile() && access(helper, constants.X_OK).then(() => true))
        .catch(() => false)) &&
      (await signatureVerifies(app!, release.teamId, deps));
    throwIfAborted(signal);
    const inUserApplications = directory === userApplications;
    if (usable)
      verified.push({
        app: app!,
        helper,
        version: await readAppVersion(app!, deps),
        installed: false,
        inUserApplications,
      });
    else if (inUserApplications) unverifiedUserCopy = true;
  }
  throwIfAborted(signal);
  // Ties keep the first found, so /Applications wins at equal versions as before.
  const best = verified.reduce<(typeof verified)[number] | undefined>(
    (found, next) => (!found || compareAppVersions(next.version, found.version) > 0 ? next : found),
    undefined,
  );
  const use = async ({ app, helper, version }: FinderApp): Promise<FinderApp> => {
    await registerExtension(app, deps);
    return { app, helper, version, installed: false };
  };
  if (best && compareAppVersions(best.version, release.version) >= 0) return await use(best);
  const keeping = `Using Agent Drive for Finder ${versionLabel(best?.version)}; the update to ${release.version} could not be installed`;
  // An unverified copy in ~/Applications blocks our install target; never replace it.
  if (unverifiedUserCopy) {
    const blocked = `${tilde(join(userApplications, APP_NAME), deps.home)} failed signature verification`;
    if (!best)
      throw new Error(
        `${blocked}; remove it or set AGENT_DRIVE_FINDER_HELPER to use your own build.`,
      );
    deps.progress(`${keeping} because ${blocked}.`);
    return await use(best);
  }
  let app: string;
  try {
    app = await installFinderApp(
      deps,
      signal,
      best && {
        from: best.version,
        replace: verified.some((found) => found.inUserApplications),
      },
    );
  } catch (error) {
    // Without a usable older app (or when cancelled) the mount fails closed as before.
    const name = (error as Error).name;
    if (!best || name === 'AbortError' || name === 'RestoreError') throw error;
    deps.progress(`${keeping}.`);
    return await use(best);
  }
  throwIfAborted(signal);
  // Enable only a copy this CLI just installed, so a later user "off" choice is respected.
  if ((await registerExtension(app, deps)) && !signal?.aborted)
    await deps
      .exec('/usr/bin/pluginkit', ['-e', 'use', '-i', EXTENSION_BUNDLE_ID])
      .catch(() => undefined);
  throwIfAborted(signal);
  const older = verified.find((found) => !found.inUserApplications);
  if (older)
    deps.progress(
      `An older Agent Drive for Finder ${versionLabel(older.version)} remains in ${tilde(deps.systemApplications, deps.home)}; using the new copy in ~/Applications.`,
    );
  return { app, helper: join(app, HELPER_IN_APP), version: release.version, installed: true };
}

/** The Finder helper path of {@link ensureLatestFinderApp}'s app. */
export async function ensureFinderHelper(
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
  signal?: AbortSignal,
): Promise<string> {
  return (await ensureLatestFinderApp(deps, { signal })).helper;
}

/** Shows a mounted folder in Finder (always Finder, never another app); best effort. */
export async function revealInFinder(
  path: string,
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
) {
  await deps.exec('/usr/bin/open', ['-a', 'Finder', path]).catch(() => undefined);
}
