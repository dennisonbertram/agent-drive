import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { AgentDriveApiError, AgentDriveClient, type FetchLike, type FileEntry } from './client.js';
import {
  canonicalDriveId,
  configPath,
  DEFAULT_API_URL,
  keysForOrigin,
  originOf,
  readConfig,
  resolveConnection,
  resolveDriveKey,
  type AgentDriveConfig,
} from './config.js';
import { envelopeVersion, unwrapFileKey } from './crypto.js';
import {
  defaultFinderSetupDeps,
  electedFinderExtension,
  ENABLE_PROMPT,
  extensionElection,
  findFinderApp,
  switchFinderExtension,
  type FinderSetupDeps,
} from './mount-mac-install.js';
import {
  defaultMountJobDeps,
  describeMountJobStatus,
  inspectMountJob,
  mountJobStartedSince,
  mountJobStatus,
  redactLogLine,
  removeStaleMountJob,
  restartMountJob,
  type MountJobDeps,
  type MountJobInfo,
} from './mount-mac-service.js';

// `agent-drive doctor`: finds why mounting or using Agent Drive does not work and fixes what is
// safe to fix. It never changes credentials and never deletes user files.

export type DoctorCheck = {
  id: string;
  status: 'ok' | 'fixed' | 'problem';
  detail: string;
  fix?: string;
};
/** `stalled` is internal: a filesystem probe was abandoned, so the CLI must exit explicitly. */
export type DoctorReport = { ok: boolean; checks: DoctorCheck[]; stalled?: boolean };

export type ProbeResult = 'ok' | 'missing' | 'timeout';

export type DoctorDeps = {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  configPath: string;
  /** The --api flag, if any. */
  requestedApiUrl?: string | undefined;
  connection(): Promise<{ apiUrl: string; apiKey: string; config: AgentDriveConfig }>;
  /** The saved config file alone, to explain a key saved for another API. */
  savedConfig(): Promise<AgentDriveConfig>;
  fetch: FetchLike;
  /** Per network request; offline must not hang. */
  timeoutMs: number;
  /** macOS only. */
  finder?: FinderSetupDeps;
  job?: MountJobDeps;
  access(path: string, mode: number): Promise<void>;
  /** Rejects with the errno code (ENOENT, EACCES, ...) when `path` cannot be stat'ed. */
  statPath(path: string): Promise<void>;
  /** Whether a mount folder answers, checked outside this process so a hang cannot hold it. */
  probePath(path: string, timeoutMs: number): Promise<ProbeResult>;
  /** Linux only: the packaged FUSE helper path (throws for an unsupported architecture). */
  mountHelper(): string;
};

const LOGIN = 'Run `agent-drive login`.';
const RESTART_WAIT_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * `test -e PATH` in a detached child. A File Provider that hangs blocks that child's syscall,
 * not Node's thread pool; on timeout the child is killed and unref'd so doctor can still exit.
 */
export function probeInChild(path: string, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolveProbe) => {
    const child = spawn('/bin/test', ['-e', path], {
      detached: true,
      stdio: 'ignore',
      env: {} as NodeJS.ProcessEnv,
    });
    child.unref();
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolveProbe('timeout');
    }, timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolveProbe('missing');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveProbe(code === 0 ? 'ok' : 'missing');
    });
  });
}

export async function defaultDoctorDeps(apiUrl?: string): Promise<DoctorDeps> {
  const mac = process.platform === 'darwin';
  const { resolveMountHelper } = await import('./mount.js');
  return {
    platform: process.platform,
    env: process.env,
    configPath: configPath(),
    requestedApiUrl: apiUrl,
    connection: () => resolveConnection(apiUrl),
    savedConfig: () => readConfig(),
    fetch: (...args) => fetch(...args),
    timeoutMs: 5_000,
    ...(mac ? { finder: defaultFinderSetupDeps(), job: defaultMountJobDeps() } : {}),
    access: (path, mode) => access(path, mode),
    statPath: async (path) => void (await stat(path)),
    probePath: probeInChild,
    mountHelper: () => resolveMountHelper(),
  };
}

function tilde(path: string, home: string) {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * Every detail is redacted like a log line (it can quote launchd's log or an error message) and
 * ends as a sentence, so a fix appended after it reads cleanly.
 */
const check = (
  id: string,
  status: DoctorCheck['status'],
  detail: string,
  fix?: string,
): DoctorCheck => {
  const safe = redactLogLine(detail);
  return {
    id,
    status,
    detail: /[.!?…]$/u.test(safe) ? safe : `${safe}.`,
    ...(fix ? { fix } : {}),
  };
};
const ok = (id: string, detail: string) => check(id, 'ok', detail);
const fixed = (id: string, detail: string, fix?: string) => check(id, 'fixed', detail, fix);
const problem = (id: string, detail: string, fix?: string) => check(id, 'problem', detail, fix);
const message = (error: unknown) => (error instanceof Error ? error.message : 'unknown error');

const isTimeout = (error: unknown) =>
  error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);

/** Why whoami failed, in words that never repeat the key or a full URL. */
function apiProblem(error: unknown, origin: string): DoctorCheck {
  // Only a JSON error body makes this an Agent Drive answer; the client reports anything else
  // (an HTML page, an empty body) as `internal_error`.
  if (error instanceof AgentDriveApiError && error.code !== 'internal_error') {
    if (error.status === 401 || error.status === 403)
      return problem(
        'api-key',
        `${origin} rejected the saved API key (revoked or invalid).`,
        LOGIN,
      );
    if (error.status === 429)
      return problem(
        'api-key',
        `${origin} answered "too many requests".`,
        'Try again in a minute.',
      );
    return problem(
      'api-key',
      `${origin} answered with error ${error.code} (HTTP ${error.status}).`,
      'Try again in a minute.',
    );
  }
  if (error instanceof AgentDriveApiError && error.status >= 500)
    return problem(
      'api-key',
      `${origin} answered with an error (HTTP ${error.status}).`,
      'Try again in a minute.',
    );
  if (!(error instanceof AgentDriveApiError)) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    if (isTimeout(error) || (error instanceof TypeError && !/redirect/iu.test(cause)))
      return problem(
        'api-key',
        `Could not reach ${origin}.`,
        'Check your internet connection and run `agent-drive doctor` again.',
      );
  }
  return problem(
    'api-key',
    `${origin} did not answer like the Agent Drive API.`,
    'Check AGENT_DRIVE_API_URL or --api, or run `agent-drive login` again.',
  );
}

function validWhoami(value: unknown): value is { scopes: string[]; driveIds: string[] | null } {
  if (!value || typeof value !== 'object') return false;
  const who = value as Record<string, unknown>;
  return (
    typeof who.accountId === 'string' &&
    Array.isArray(who.scopes) &&
    who.scopes.every((scope) => typeof scope === 'string') &&
    (who.driveIds === null ||
      (Array.isArray(who.driveIds) &&
        who.driveIds.every((id) => typeof id === 'string' && UUID.test(id))))
  );
}

type Probe = 'opens' | 'empty' | 'mismatch' | { untested: string };

/**
 * Proves a drive key opens the drive's newest live file (current version, pinned) by unwrapping
 * its file key; nothing is downloaded. Anything that prevents the test is reported, not passed.
 */
async function keyOpensDrive(
  client: AgentDriveClient,
  driveId: string,
  key: string,
): Promise<Probe> {
  try {
    const page = await client.browse(driveId, { sort: 'modified', limit: 5 });
    const files = page.items.filter((item): item is FileEntry => !('kind' in item));
    if (!files.length) return 'empty';
    for (const file of files) {
      const version = await client
        .getVersionMetadata(driveId, file.path, { versionId: file.versionId })
        .catch((error: unknown) => {
          // Deleted or replaced since the listing: try the next newest.
          if (error instanceof AgentDriveApiError && error.status === 404) return undefined;
          throw error;
        });
      if (!version) continue;
      let inbox;
      try {
        if (envelopeVersion(version.wrappedKey) === 2) {
          const record = await client.traceInbox(driveId);
          if (!record) return { untested: 'its newest file needs a trace inbox it does not have' };
          inbox = { driveId, ...record };
        }
      } catch (error) {
        if (error instanceof AgentDriveApiError || isTimeout(error)) throw error;
        return { untested: 'its newest file has an unreadable key envelope' };
      }
      return await unwrapFileKey(version.wrappedKey, key, inbox).then(
        () => 'opens' as const,
        () => 'mismatch' as const,
      );
    }
    return { untested: 'its newest files changed during the check' };
  } catch (error) {
    if (error instanceof AgentDriveApiError && (error.status === 401 || error.status === 403))
      return { untested: 'the API key may not read it' };
    if (isTimeout(error) || error instanceof TypeError)
      return { untested: 'the API did not answer in time' };
    return { untested: error instanceof AgentDriveApiError ? `HTTP ${error.status}` : 'error' };
  }
}

/** What doctor proved about the credentials of this shell; a restart needs the same ones. */
type Verified = {
  origin: string;
  configPath: string;
  envCredentials: boolean;
  drives: Set<string>;
};

function usesEnvironmentCredentials(env: DoctorDeps['env']) {
  return Object.entries(env).some(
    ([name, value]) =>
      Boolean(value) &&
      ([
        'AGENT_DRIVE_API_KEY',
        'AGENT_DRIVE_API_URL',
        'AGENT_DRIVE_KEY',
        'AGENT_DRIVE_CREDENTIALS',
      ].includes(name) ||
        name.startsWith('AGENT_DRIVE_KEY_')),
  );
}

async function accountChecks(
  deps: DoctorDeps,
): Promise<{ checks: DoctorCheck[]; verified?: Verified }> {
  const checks: DoctorCheck[] = [];
  let connection: Awaited<ReturnType<DoctorDeps['connection']>>;
  const shownConfig = tilde(deps.configPath, deps.finder?.home ?? homedir());
  try {
    connection = await deps.connection();
  } catch (error) {
    if (!message(error).startsWith('API configuration is missing'))
      return {
        checks: [
          problem(
            'config',
            `Could not load ${shownConfig}: ${message(error)}`,
            'Fix or move that file, then run `agent-drive login`.',
          ),
        ],
      };
    checks.push(ok('config', `Config loads (${shownConfig}).`));
    // The CLI withholds a key saved for one API from any other; say so instead of "no key".
    const saved = await deps.savedConfig().catch((): AgentDriveConfig => ({}));
    const requested = originOf(
      deps.requestedApiUrl || deps.env.AGENT_DRIVE_API_URL || saved.apiUrl || DEFAULT_API_URL,
    );
    const savedOrigin = saved.apiKey ? originOf(saved.apiUrl ?? DEFAULT_API_URL) : undefined;
    checks.push(
      savedOrigin && requested && savedOrigin !== requested
        ? problem(
            'api-key',
            `No API key is saved for ${requested}; the saved key is for ${savedOrigin}.`,
            `Drop --api and AGENT_DRIVE_API_URL to use it, or run \`agent-drive login\` for ${requested}.`,
          )
        : problem('api-key', 'No API key is saved on this machine.', LOGIN),
    );
    return { checks };
  }
  checks.push(ok('config', `Config loads (${shownConfig}).`));
  const origin = originOf(connection.apiUrl) ?? 'The API URL';
  const timeoutMs = deps.timeoutMs;
  const timed: FetchLike = (input, init) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    return deps.fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
  };
  let client: AgentDriveClient | undefined;
  let driveIds: string[] | null = null;
  let canRead = false;
  try {
    client = new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      fetch: timed,
    });
    const who: unknown = await client.whoami();
    if (!validWhoami(who)) throw new Error('not an Agent Drive answer');
    driveIds = who.driveIds;
    canRead = who.scopes.includes('read');
    checks.push(
      canRead
        ? ok('api-key', `API key works with ${origin}.`)
        : problem(
            'api-key',
            `The API key works with ${origin} but cannot read drives.`,
            'Run `agent-drive login` again and approve read access.',
          ),
    );
  } catch (error) {
    checks.push(apiProblem(error, origin));
    client = undefined;
  }
  const candidates = driveIds ?? Object.keys(keysForOrigin(connection.config, origin));
  const keyed: [string, string][] = [];
  for (const id of candidates) {
    const key = await resolveDriveKey(id, connection.apiUrl, undefined, connection.config);
    if (key) keyed.push([id, key]);
  }
  if (!keyed.length) {
    checks.push(
      problem(
        'drive-key',
        `No drive key is saved for ${origin}.`,
        'Run `agent-drive login` again to receive it, or import a recovery file from the console with `agent-drive credentials import --from FILE`.',
      ),
    );
    return { checks };
  }
  const ids = keyed.map(([id]) => id).join(', ');
  if (!client || !canRead) {
    checks.push(
      problem(
        'drive-key',
        `Drive key for ${ids} is saved but was not tested because the API key check failed.`,
        'Fix the API key first.',
      ),
    );
    return { checks };
  }
  const tested = client;
  const results = await Promise.all(keyed.map(([id, key]) => keyOpensDrive(tested, id, key)));
  const phrases = keyed.map(([id], index) => {
    const result = results[index]!;
    if (result === 'opens') return `drive key for ${id} opens its newest file`;
    if (result === 'empty')
      return `drive key for ${id} is saved; the drive has no files to test yet`;
    if (result === 'mismatch') return `the saved key for ${id} cannot open its newest file`;
    return `the key for ${id} could not be tested (${result.untested})`;
  });
  const failed = phrases.filter(
    (_, index) => !['opens', 'empty'].includes(results[index] as string),
  );
  const sentence = (parts: string[]) => {
    const text = parts.join('; ');
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
  };
  if (failed.length) {
    checks.push(
      problem(
        'drive-key',
        sentence(failed),
        results.includes('mismatch')
          ? `Copy ${deps.configPath}, remove this drive's entry from "driveKeys" in it, then run \`agent-drive credentials import --from FILE\` with the recovery file from the console.`
          : 'Run `agent-drive doctor` again; if it repeats, check the key with `agent-drive whoami`.',
      ),
    );
    return { checks };
  }
  checks.push(ok('drive-key', sentence(phrases)));
  return {
    checks,
    verified: {
      origin,
      configPath: resolve(deps.configPath),
      envCredentials: usesEnvironmentCredentials(deps.env),
      drives: new Set(keyed.map(([id]) => canonicalDriveId(id))),
    },
  };
}

const EXTENSION_OFF_FIX =
  'Turn on Agent Drive in System Settings > General > Login Items & Extensions > File Providers.';

async function finderHelperOverride(helper: string): Promise<DoctorCheck> {
  const fix =
    'Point AGENT_DRIVE_FINDER_HELPER at the absolute path of an executable AgentDriveFinder, or unset it.';
  if (!isAbsolute(helper))
    return problem('finder-app', 'AGENT_DRIVE_FINDER_HELPER is not an absolute path.', fix);
  const usable = await stat(helper)
    .then((info) => info.isFile() && access(helper, constants.X_OK).then(() => true))
    .catch(() => false);
  return usable
    ? ok('finder-app', 'Using the Finder helper set in AGENT_DRIVE_FINDER_HELPER.')
    : problem(
        'finder-app',
        `AGENT_DRIVE_FINDER_HELPER (${helper}) is missing, not a file, or not executable.`,
        fix,
      );
}

async function finderChecks(deps: DoctorDeps, fix: boolean): Promise<DoctorCheck[]> {
  const finder = deps.finder!;
  const override = deps.env.AGENT_DRIVE_FINDER_HELPER;
  if (override) return [await finderHelperOverride(override)];
  const found = await findFinderApp(finder).catch(() => undefined);
  if (found && 'blocked' in found)
    return [
      problem(
        'finder-app',
        `${tilde(found.blocked, finder.home)} is not signed by Agent Drive.`,
        'Move it to the Trash and run `agent-drive doctor` again.',
      ),
    ];
  // Installing downloads a large app with a long timeout; `mount` does that, doctor stays quick.
  if (!found)
    return [
      problem(
        'finder-app',
        'Agent Drive for Finder is not installed.',
        'Run `agent-drive mount`; it installs the signed app.',
      ),
    ];
  const checks = [ok('finder-app', 'Agent Drive for Finder is installed and signed.')];
  const describe = (path: string, version: string | undefined) =>
    `Agent Drive for Finder ${version ?? '(unknown version)'} at ${tilde(path.replace(/\/Contents\/PlugIns\/[^/]+$/u, ''), finder.home)}`;
  let election = await extensionElection(finder);
  let state = await electedFinderExtension(found, finder).catch(() => undefined);
  const wrongCopy = state?.elected !== undefined && !state.serves;
  if ((election === 'none' || wrongCopy) && fix) {
    // The same routine `mount` runs: it unregisters only verified older copies, never files.
    try {
      await switchFinderExtension(found, finder);
    } catch (error) {
      checks.push(problem('finder-extension', (error as Error).message));
      return checks;
    }
    election = await extensionElection(finder);
    state = await electedFinderExtension(found, finder).catch(() => undefined);
    if (state?.serves && (election === 'on' || election === 'default')) {
      checks.push(
        fixed(
          'finder-extension',
          wrongCopy
            ? `Switched Finder to ${describe(found.app, found.version)}.`
            : 'Registered the Finder extension with macOS.',
        ),
      );
      return checks;
    }
  }
  const elected = state?.elected;
  if (elected && !state?.serves) {
    checks.push(
      problem(
        'finder-extension',
        `Finder runs ${describe(elected.path, elected.version)}, not the installed ${found.version ?? '(unknown version)'} at ${tilde(found.app, finder.home)}.`,
        'Run `agent-drive doctor` to switch it.',
      ),
    );
    return checks;
  }
  checks.push(
    election === 'on' || election === 'default'
      ? ok(
          'finder-extension',
          elected
            ? `The Finder extension is on (${describe(elected.path, elected.version)}).`
            : 'The Finder extension is on.',
        )
      : election === 'off'
        ? problem('finder-extension', 'The Finder extension is turned off.', EXTENSION_OFF_FIX)
        : election === 'superseded'
          ? problem(
              'finder-extension',
              'Another copy of the Agent Drive Finder extension is in use.',
              'Remove other copies of Agent Drive.app and run `agent-drive doctor` again.',
            )
          : election === 'none'
            ? problem(
                'finder-extension',
                'The Finder extension is not registered with macOS.',
                fix
                  ? 'Restart the Mac and run `agent-drive doctor` again.'
                  : 'Run `agent-drive doctor` to register it.',
              )
            : problem(
                'finder-extension',
                election === 'error'
                  ? 'macOS did not report the Finder extension state.'
                  : 'macOS reports an unknown state for the Finder extension.',
                'Run `agent-drive doctor` again; if it repeats, restart the Mac.',
              ),
  );
  return checks;
}

async function backgroundMountCheck(
  deps: DoctorDeps,
  fix: boolean,
  accountReady: boolean,
  verified: Verified | undefined,
): Promise<{ check: DoctorCheck; mountpoint?: string }> {
  const job = deps.job!;
  const id = 'background-mount';
  // Errors here are a job or plist under our label that is not ours (the message says how to
  // remove it), a busy lock, launchctl failing, or a path doctor could not check. All are
  // reported, never acted on.
  const failed = (error: unknown) => ({ check: problem(id, message(error)) });
  let installed: MountJobInfo | undefined;
  try {
    installed = (await inspectMountJob(job)).job;
  } catch (error) {
    return failed(error);
  }
  if (!installed)
    return {
      check: ok(id, 'No background mount is set up; `agent-drive mount` starts one.'),
    };
  // Only ENOENT proves the program is gone; EACCES, EIO and the rest say nothing about it.
  const isStale = async (programArguments: string[]) => {
    let missing = false;
    for (const path of programArguments.slice(0, 2)) {
      try {
        await deps.statPath(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT')
          throw new Error(
            `Could not check ${tilde(path, job.home)} (${code ?? 'unknown error'}); the background mount was left alone`,
          );
        missing = true;
      }
    }
    return missing;
  };
  try {
    if (await isStale(installed.programArguments)) {
      if (!fix)
        return {
          check: problem(
            id,
            'The background mount points at an agent-drive install that no longer exists.',
            'Run `agent-drive doctor` to remove it, then `agent-drive mount`.',
          ),
        };
      if (await removeStaleMountJob(job, isStale))
        return {
          check: fixed(
            id,
            'Removed a background mount that pointed at a missing agent-drive install.',
            'Run `agent-drive mount` to set it up again.',
          ),
        };
    }
  } catch (error) {
    return failed(error);
  }
  let status;
  try {
    status = await mountJobStatus(job);
  } catch (error) {
    return failed(error);
  }
  if (status.mounted)
    return {
      check: ok(id, describeMountJobStatus(status, job.home)),
      mountpoint: status.mountpoint!,
    };
  if (status.state === 'running')
    return {
      check:
        status.lastError === ENABLE_PROMPT
          ? problem(
              id,
              'The background mount is waiting for you to enable it in Finder.',
              ENABLE_PROMPT,
            )
          : problem(
              id,
              describeMountJobStatus(status, job.home),
              `Run \`agent-drive mount\` again; details are in ${tilde(status.log, job.home)}.`,
            ),
    };
  const stopped = describeMountJobStatus(status, job.home);
  if (!accountReady)
    return {
      check: problem(id, stopped, 'Fix the problems above, then run `agent-drive mount`.'),
    };
  // The job reads its own config, API and drive; restart it only if those are what was checked.
  const checkedFor = (candidate: MountJobInfo) =>
    verified !== undefined &&
    !verified.envCredentials &&
    candidate.driveId !== undefined &&
    verified.drives.has(canonicalDriveId(candidate.driveId)) &&
    originOf(candidate.apiUrl ?? DEFAULT_API_URL) === verified.origin &&
    candidate.configPath !== undefined &&
    resolve(candidate.configPath) === verified.configPath;
  if (!checkedFor(installed))
    return {
      check: problem(
        id,
        stopped,
        'It uses other credentials than doctor checked; run `agent-drive mount` to check them and start it again.',
      ),
    };
  if (!fix) return { check: problem(id, stopped, 'Run `agent-drive doctor` to restart it.') };
  let started = false;
  try {
    const mark = await restartMountJob(job, checkedFor);
    const deadline = job.now() + RESTART_WAIT_MS;
    for (;;) {
      // Only lines from the new run count; the previous run's "Mounted" line proves nothing.
      started = started || (await mountJobStartedSince(job, mark));
      status = await mountJobStatus(job);
      if (started && (status.mounted || status.lastError === ENABLE_PROMPT)) break;
      if (job.now() >= deadline) break;
      await job.sleep(500);
    }
  } catch (error) {
    return failed(error);
  }
  if (started && status.mounted)
    return {
      check: fixed(
        id,
        `Restarted the background mount. ${describeMountJobStatus(status, job.home)}`,
      ),
      mountpoint: status.mountpoint!,
    };
  return {
    check: problem(
      id,
      started
        ? `The background mount did not start again. ${describeMountJobStatus(status, job.home)}`
        : 'The background mount did not report a new start after the restart.',
      'Run `agent-drive mount` in a terminal to see the full error.',
    ),
  };
}

async function mountFolderCheck(deps: DoctorDeps, mountpoint: string, home: string) {
  const shown = tilde(mountpoint, home);
  const result = await deps.probePath(mountpoint, deps.timeoutMs);
  return {
    stalled: result === 'timeout',
    check:
      result === 'ok'
        ? ok('mount-folder', `${shown} responds.`)
        : problem(
            'mount-folder',
            result === 'timeout' ? `${shown} does not respond.` : `${shown} is missing.`,
            'Run `agent-drive unmount`, then `agent-drive mount`.',
          ),
  };
}

async function linuxChecks(deps: DoctorDeps): Promise<DoctorCheck[]> {
  const usable = (path: string, mode: number) =>
    deps.access(path, mode).then(
      () => true,
      () => false,
    );
  const fuse3 = 'Install FUSE 3 (for example `sudo apt install fuse3`)';
  const checks: DoctorCheck[] = [];
  let helper: string | undefined;
  try {
    helper = deps.mountHelper();
  } catch (error) {
    checks.push(problem('fuse-helper', message(error)));
  }
  if (helper !== undefined)
    checks.push(
      (await usable(helper, constants.X_OK))
        ? ok('fuse-helper', 'The FUSE mount helper is installed.')
        : problem(
            'fuse-helper',
            `The FUSE mount helper is missing or not executable (${helper}).`,
            'Reinstall the CLI with `npm install -g @dennisonbertram/agent-drive`.',
          ),
    );
  checks.push(
    (await usable('/dev/fuse', constants.R_OK | constants.W_OK))
      ? ok('dev-fuse', '/dev/fuse is accessible.')
      : problem(
          'dev-fuse',
          '/dev/fuse is missing or not accessible to this user.',
          `${fuse3}; in a container, start it with \`--device /dev/fuse --cap-add SYS_ADMIN\`.`,
        ),
  );
  // The same search as the helper's fuser: FUSERMOUNT_PATH, else these names on PATH, then
  // fixed locations in /sbin and /bin.
  const directories = (deps.env.PATH ?? '').split(':').filter(Boolean);
  const onPath = async (name: string) => {
    for (const directory of directories)
      if (await usable(join(directory, name), constants.X_OK)) return true;
    return false;
  };
  const runnable = (name: string) =>
    name.includes('/') ? usable(name, constants.X_OK) : onPath(name);
  const override = deps.env.FUSERMOUNT_PATH;
  if (override) {
    checks.push(
      (await runnable(override))
        ? ok('fusermount', `FUSERMOUNT_PATH (${override}) is available.`)
        : problem(
            'fusermount',
            `FUSERMOUNT_PATH (${override}) is not an executable file.`,
            'Fix or unset FUSERMOUNT_PATH.',
          ),
    );
    return checks;
  }
  const names = ['fusermount3', 'fusermount', 'mount_fusefs'];
  let found: string | undefined;
  for (const candidate of [
    ...names,
    ...names.map((name) => `/sbin/${name}`),
    ...names.slice(0, 2).map((name) => `/bin/${name}`),
  ])
    if (!found && (await runnable(candidate))) found = candidate;
  checks.push(
    found
      ? ok('fusermount', `${found} is available.`)
      : problem('fusermount', 'Neither fusermount3 nor fusermount is installed.', `${fuse3}.`),
  );
  return checks;
}

/** A check that throws becomes a problem line, so the report (and its JSON) always completes. */
async function guarded<T>(id: string, work: () => Promise<T>, fallback: (check: DoctorCheck) => T) {
  try {
    return await work();
  } catch (error) {
    return fallback(problem(id, `Could not run this check: ${message(error)}`));
  }
}

export async function runDoctor(
  deps: DoctorDeps,
  options: { fix: boolean },
): Promise<DoctorReport> {
  const account = await guarded(
    'api-key',
    () => accountChecks(deps),
    (failure): { checks: DoctorCheck[]; verified?: Verified } => ({ checks: [failure] }),
  );
  const checks = [...account.checks];
  const accountReady = checks.every((entry) => entry.status === 'ok');
  let stalled = false;
  if (deps.platform === 'darwin' && deps.finder && deps.job) {
    checks.push(
      ...(await guarded(
        'finder-app',
        () => finderChecks(deps, options.fix),
        (failure) => [failure],
      )),
    );
    const background = await guarded(
      'background-mount',
      () => backgroundMountCheck(deps, options.fix, accountReady, account.verified),
      (failure): { check: DoctorCheck; mountpoint?: string } => ({ check: failure }),
    );
    checks.push(background.check);
    if (background.mountpoint) {
      const folder = await mountFolderCheck(deps, background.mountpoint, deps.job.home);
      stalled = folder.stalled;
      checks.push(folder.check);
    }
  } else if (deps.platform === 'linux')
    checks.push(
      ...(await guarded(
        'fuse-helper',
        () => linuxChecks(deps),
        (failure) => [failure],
      )),
    );
  return {
    ok: checks.every((entry) => entry.status !== 'problem'),
    checks,
    ...(stalled ? { stalled } : {}),
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map(
    (entry) => `${entry.status.padEnd(8)}${entry.detail}${entry.fix ? ` ${entry.fix}` : ''}`,
  );
  const problems = report.checks.filter((entry) => entry.status === 'problem').length;
  lines.push(
    problems
      ? `${problems} problem${problems === 1 ? '' : 's'} left; see the fix on each line.`
      : 'Everything works.',
  );
  return `${lines.join('\n')}\n`;
}
