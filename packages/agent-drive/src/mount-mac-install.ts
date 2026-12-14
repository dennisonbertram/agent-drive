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
  release?: { url: string; sha256: string; teamId: string };
};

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

/** Downloads, verifies and installs the pinned app into ~/Applications. Returns the app path. */
async function installFinderApp(deps: FinderSetupDeps, signal?: AbortSignal): Promise<string> {
  const release = deps.release ?? FINDER_APP_RELEASE;
  const userApplications = join(deps.home, 'Applications');
  const target = join(userApplications, APP_NAME);
  deps.progress('Installing Agent Drive for Finder (one time)…');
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
    throwIfAborted(signal);
    await mkdir(userApplications, { recursive: true });
    try {
      await rename(staged, target);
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
    return target;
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

export type FoundFinderApp =
  | { app: string; helper: string }
  /** An unverified copy in ~/Applications: it blocks the install target and is never replaced. */
  | { blocked: string };

/**
 * Looks for a correctly signed Agent Drive.app in /Applications, then ~/Applications, without
 * changing anything. Undefined when neither holds a usable copy and the install target is free.
 */
export async function findFinderApp(
  deps: FinderSetupDeps,
  signal?: AbortSignal,
): Promise<FoundFinderApp | undefined> {
  const teamId = (deps.release ?? FINDER_APP_RELEASE).teamId;
  const userApplications = join(deps.home, 'Applications');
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
      (await signatureVerifies(app!, teamId, deps));
    throwIfAborted(signal);
    if (usable) return { app: app!, helper };
    if (directory === userApplications) return { blocked: candidate };
  }
  return undefined;
}

/**
 * Finds a correctly signed Agent Drive.app in /Applications or ~/Applications, installing the
 * pinned, verified release into ~/Applications when neither has one, and returns the Finder
 * helper path. Existing bundles are verified at their real path and never modified.
 */
export async function ensureFinderHelper(
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
  signal?: AbortSignal,
): Promise<string> {
  const found = await findFinderApp(deps, signal);
  if (found && 'blocked' in found)
    throw new Error(
      `${tilde(found.blocked, deps.home)} failed signature verification; remove it or set AGENT_DRIVE_FINDER_HELPER to use your own build.`,
    );
  if (found) {
    await registerFinderExtension(found.app, deps);
    return found.helper;
  }
  const app = await installFinderApp(deps, signal);
  throwIfAborted(signal);
  // Enable only a copy this CLI just installed, and only when macOS holds no choice for the
  // extension yet: an earlier "off" survives reinstalling the app and is respected.
  if (
    (await registerFinderExtension(app, deps)) &&
    !signal?.aborted &&
    ['none', 'default'].includes(await extensionElection(deps))
  )
    await deps
      .exec('/usr/bin/pluginkit', ['-e', 'use', '-i', EXTENSION_BUNDLE_ID])
      .catch(() => undefined);
  throwIfAborted(signal);
  return join(app, HELPER_IN_APP);
}

/** Shows a mounted folder in Finder (always Finder, never another app); best effort. */
export async function revealInFinder(
  path: string,
  deps: FinderSetupDeps = defaultFinderSetupDeps(),
) {
  await deps.exec('/usr/bin/open', ['-a', 'Finder', path]).catch(() => undefined);
}
