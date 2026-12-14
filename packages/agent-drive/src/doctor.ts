import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentDriveApiError, AgentDriveClient, type FetchLike } from './client.js';
import {
  configPath,
  keysForOrigin,
  originOf,
  resolveConnection,
  resolveDriveKey,
  type AgentDriveConfig,
} from './config.js';
import { envelopeVersion, unwrapFileKey } from './crypto.js';
import {
  defaultFinderSetupDeps,
  ENABLE_PROMPT,
  ensureFinderHelper,
  EXTENSION_BUNDLE_ID,
  findFinderApp,
  registerFinderExtension,
  type FinderSetupDeps,
} from './mount-mac-install.js';
import {
  defaultMountJobDeps,
  describeMountJobStatus,
  inspectMountJob,
  mountJobStatus,
  removeStaleMountJob,
  restartMountJob,
  type MountJobDeps,
} from './mount-mac-service.js';

// `agent-drive doctor`: finds why mounting or using Agent Drive does not work and fixes what is
// safe to fix. It never changes credentials and never deletes user files.

export type DoctorCheck = {
  id: string;
  status: 'ok' | 'fixed' | 'problem';
  detail: string;
  fix?: string;
};
export type DoctorReport = { ok: boolean; checks: DoctorCheck[] };

export type DoctorDeps = {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  configPath: string;
  connection(): Promise<{ apiUrl: string; apiKey: string; config: AgentDriveConfig }>;
  fetch: FetchLike;
  /** Per network request; offline must not hang. */
  timeoutMs: number;
  /** macOS only. */
  finder?: FinderSetupDeps;
  job?: MountJobDeps;
  access(path: string, mode: number): Promise<void>;
  /** Linux only: the packaged FUSE helper path (throws for an unsupported architecture). */
  mountHelper(): string;
};

const LOGIN = 'Run `agent-drive login`.';
const RESTART_WAIT_MS = 15_000;

export async function defaultDoctorDeps(apiUrl?: string): Promise<DoctorDeps> {
  const mac = process.platform === 'darwin';
  const { resolveMountHelper } = await import('./mount.js');
  return {
    platform: process.platform,
    env: process.env,
    configPath: configPath(),
    connection: () => resolveConnection(apiUrl),
    fetch: (...args) => fetch(...args),
    timeoutMs: 5_000,
    ...(mac ? { finder: defaultFinderSetupDeps(), job: defaultMountJobDeps() } : {}),
    access: (path, mode) => access(path, mode),
    mountHelper: () => resolveMountHelper(),
  };
}

function tilde(path: string, home: string) {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Every detail ends as a sentence, so a fix appended after it reads cleanly. */
const check = (
  id: string,
  status: DoctorCheck['status'],
  detail: string,
  fix?: string,
): DoctorCheck => ({
  id,
  status,
  detail: /[.!?]$/u.test(detail) ? detail : `${detail}.`,
  ...(fix ? { fix } : {}),
});
const ok = (id: string, detail: string) => check(id, 'ok', detail);
const fixed = (id: string, detail: string, fix?: string) => check(id, 'fixed', detail, fix);
const problem = (id: string, detail: string, fix?: string) => check(id, 'problem', detail, fix);

/** Why whoami failed, in words that never repeat the key or a full URL. */
function apiProblem(error: unknown, origin: string): DoctorCheck {
  if (error instanceof AgentDriveApiError) {
    if (error.status === 401 || error.status === 403)
      return problem(
        'api-key',
        `${origin} rejected the saved API key (revoked or invalid).`,
        LOGIN,
      );
    if (error.status >= 500)
      return problem(
        'api-key',
        `${origin} answered with an error (HTTP ${error.status}).`,
        'Try again in a minute.',
      );
  } else {
    const name = error instanceof Error ? error.name : '';
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    if (
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      (error instanceof TypeError && !/redirect/iu.test(cause))
    )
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

/** Proves a drive key opens the drive's newest file by unwrapping its file key (no download). */
async function keyOpensDrive(
  client: AgentDriveClient,
  driveId: string,
  key: string,
): Promise<'opens' | 'mismatch' | 'empty' | 'untested'> {
  let wrappedKey: string;
  try {
    const events = (await client.recent(driveId, undefined, 20)).items;
    const newest = events.find(
      (event) =>
        event.versionId &&
        ['put', 'copy', 'restore'].includes(event.operation) &&
        !event.path.endsWith('/.agent-drive/check.txt'),
    );
    if (!newest) return 'empty';
    wrappedKey = (
      await client.getVersionMetadata(driveId, newest.path, { versionId: newest.versionId! })
    ).wrappedKey;
    // ponytail: trace-inbox (v2) files are not tested; add the inbox unwrap if they ever dominate.
    if (envelopeVersion(wrappedKey) !== 1) return 'untested';
  } catch {
    return 'untested';
  }
  return await unwrapFileKey(wrappedKey, key).then(
    () => 'opens' as const,
    () => 'mismatch' as const,
  );
}

async function accountChecks(deps: DoctorDeps) {
  const checks: DoctorCheck[] = [];
  let connection: Awaited<ReturnType<DoctorDeps['connection']>>;
  const shownConfig = tilde(deps.configPath, deps.finder?.home ?? homedir());
  try {
    connection = await deps.connection();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    if (!message.startsWith('API configuration is missing'))
      return {
        checks: [
          problem(
            'config',
            `Could not load ${shownConfig}: ${message}`,
            'Fix or move that file, then run `agent-drive login`.',
          ),
        ],
        ready: false,
      };
    checks.push(ok('config', `Config loads (${shownConfig}).`));
    checks.push(problem('api-key', 'No API key is saved on this machine.', LOGIN));
    return { checks, ready: false };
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
  try {
    client = new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      fetch: timed,
    });
    const who = await client.whoami();
    if (!who || !Array.isArray(who.scopes) || typeof who.accountId !== 'string')
      throw new Error('not an Agent Drive answer');
    driveIds = Array.isArray(who.driveIds) ? who.driveIds : null;
    checks.push(ok('api-key', `API key works with ${origin}.`));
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
    return { checks, ready: false };
  }
  const results = client
    ? await Promise.all(keyed.map(([id, key]) => keyOpensDrive(client, id, key)))
    : keyed.map(() => 'untested' as const);
  const mismatched = keyed.filter((_, index) => results[index] === 'mismatch').map(([id]) => id);
  if (mismatched.length)
    checks.push(
      problem(
        'drive-key',
        `The saved key for drive ${mismatched.join(', ')} cannot open its files.`,
        'Import the right key with `agent-drive credentials import --from FILE` (the recovery file from the console).',
      ),
    );
  else {
    const ids = keyed.map(([id]) => id).join(', ');
    checks.push(
      ok(
        'drive-key',
        results.some((result) => result === 'opens')
          ? `Drive key for ${ids} opens its files.`
          : results.every((result) => result === 'empty')
            ? `Drive key for ${ids} is saved; the drive has no file to test it on yet.`
            : `Drive key for ${ids} is saved; it could not be tested right now.`,
      ),
    );
  }
  return { checks, ready: checks.every((check) => check.status === 'ok') };
}

async function exists(path: string) {
  return await access(path).then(
    () => true,
    () => false,
  );
}

const EXTENSION_OFF_FIX =
  'Turn on Agent Drive in System Settings > General > Login Items & Extensions > File Providers.';

async function finderChecks(deps: DoctorDeps, fix: boolean): Promise<DoctorCheck[]> {
  const finder = deps.finder!;
  if (deps.env.AGENT_DRIVE_FINDER_HELPER)
    return [ok('finder-app', 'Using the Finder helper set in AGENT_DRIVE_FINDER_HELPER.')];
  let found = await findFinderApp(finder).catch(() => undefined);
  if (found && 'blocked' in found)
    return [
      problem(
        'finder-app',
        `${tilde(found.blocked, finder.home)} is not signed by Agent Drive.`,
        'Move it to the Trash and run `agent-drive doctor` again.',
      ),
    ];
  const checks: DoctorCheck[] = [];
  if (!found) {
    if (!fix)
      return [
        problem(
          'finder-app',
          'Agent Drive for Finder is not installed.',
          'Run `agent-drive doctor` to install it.',
        ),
      ];
    try {
      // A fresh install also registers and turns on the Finder extension.
      await ensureFinderHelper(finder);
    } catch (error) {
      return [
        problem(
          'finder-app',
          error instanceof Error ? error.message : 'Could not install Agent Drive for Finder.',
        ),
      ];
    }
    found = await findFinderApp(finder).catch(() => undefined);
    if (!found || 'blocked' in found)
      return [problem('finder-app', 'Agent Drive for Finder did not install.')];
    checks.push(fixed('finder-app', 'Installed Agent Drive for Finder into ~/Applications.'));
  } else checks.push(ok('finder-app', 'Agent Drive for Finder is installed and signed.'));
  const election = async () => {
    const listed = await finder.exec('/usr/bin/pluginkit', ['-m', '-i', EXTENSION_BUNDLE_ID]);
    const line = listed.stdout.split('\n').find((entry) => entry.includes(EXTENSION_BUNDLE_ID));
    // The first column is the user's choice: + on, - off, blank for the default (on).
    return line === undefined ? 'none' : line.trimStart().startsWith('-') ? 'off' : 'on';
  };
  const state = await election();
  if (state === 'on') checks.push(ok('finder-extension', 'The Finder extension is on.'));
  else if (state === 'off')
    checks.push(
      problem('finder-extension', 'The Finder extension is turned off.', EXTENSION_OFF_FIX),
    );
  else if (!fix)
    checks.push(
      problem(
        'finder-extension',
        'The Finder extension is not registered with macOS.',
        'Run `agent-drive doctor` to register it.',
      ),
    );
  else if ((await registerFinderExtension(found.app, finder)) && (await election()) === 'on')
    checks.push(fixed('finder-extension', 'Registered the Finder extension with macOS.'));
  else
    checks.push(
      problem(
        'finder-extension',
        'macOS did not accept the Finder extension.',
        'Restart the Mac and run `agent-drive doctor` again.',
      ),
    );
  return checks;
}

async function backgroundMountCheck(
  deps: DoctorDeps,
  fix: boolean,
  accountReady: boolean,
): Promise<{ check: DoctorCheck; mountpoint?: string }> {
  const job = deps.job!;
  const id = 'background-mount';
  // Errors here are a job or plist under our label that is not ours (the message says how to
  // remove it), a busy lock, or launchctl failing; all are reported, never acted on.
  const failed = (error: unknown) => ({
    check: problem(
      id,
      error instanceof Error ? error.message : 'Could not check the background mount.',
    ),
  });
  let installed;
  try {
    installed = (await inspectMountJob(job)).job;
  } catch (error) {
    return failed(error);
  }
  if (!installed)
    return {
      check: ok(id, 'No background mount is set up; `agent-drive mount` starts one.'),
    };
  const isStale = async (programArguments: string[]) =>
    !(await Promise.all(programArguments.slice(0, 2).map(exists))).every(Boolean);
  if (await isStale(installed.programArguments)) {
    if (!fix)
      return {
        check: problem(
          id,
          'The background mount points at an agent-drive install that no longer exists.',
          'Run `agent-drive doctor` to remove it, then `agent-drive mount`.',
        ),
      };
    try {
      if (await removeStaleMountJob(job, isStale))
        return {
          check: fixed(
            id,
            'Removed a background mount that pointed at a missing agent-drive install.',
            'Run `agent-drive mount` to set it up again.',
          ),
        };
    } catch (error) {
      return failed(error);
    }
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
  if (!fix) return { check: problem(id, stopped, 'Run `agent-drive doctor` to restart it.') };
  try {
    await restartMountJob(job);
    const deadline = job.now() + RESTART_WAIT_MS;
    for (;;) {
      status = await mountJobStatus(job);
      if (status.mounted || status.lastError === ENABLE_PROMPT || job.now() >= deadline) break;
      await job.sleep(500);
    }
  } catch (error) {
    return failed(error);
  }
  if (status.mounted)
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
      `The background mount did not start again. ${describeMountJobStatus(status, job.home)}`,
      'Run `agent-drive mount` in a terminal to see the full error.',
    ),
  };
}

async function mountFolderCheck(mountpoint: string, home: string, timeoutMs: number) {
  const shown = tilde(mountpoint, home);
  // ponytail: a hung File Provider can leave this stat pending in the thread pool; the race
  // only stops doctor waiting for it.
  const responds = await Promise.race([
    stat(mountpoint).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolveRace) => setTimeout(() => resolveRace(false), timeoutMs).unref()),
  ]);
  return responds
    ? ok('mount-folder', `${shown} responds.`)
    : problem(
        'mount-folder',
        `${shown} does not respond.`,
        'Run `agent-drive unmount`, then `agent-drive mount`.',
      );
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
    checks.push(
      problem('fuse-helper', error instanceof Error ? error.message : 'No mount helper.'),
    );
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
  const directories = (deps.env.PATH ?? '').split(':').filter(Boolean);
  let fusermount: string | undefined;
  for (const name of ['fusermount3', 'fusermount'])
    for (const directory of directories)
      if (!fusermount && (await usable(join(directory, name), constants.X_OK))) fusermount = name;
  checks.push(
    fusermount
      ? ok('fusermount', `${fusermount} is available.`)
      : problem('fusermount', 'Neither fusermount3 nor fusermount is installed.', `${fuse3}.`),
  );
  return checks;
}

export async function runDoctor(
  deps: DoctorDeps,
  options: { fix: boolean },
): Promise<DoctorReport> {
  const account = await accountChecks(deps);
  const checks = [...account.checks];
  if (deps.platform === 'darwin' && deps.finder && deps.job) {
    checks.push(...(await finderChecks(deps, options.fix)));
    const background = await backgroundMountCheck(deps, options.fix, account.ready);
    checks.push(background.check);
    if (background.mountpoint)
      checks.push(await mountFolderCheck(background.mountpoint, deps.job.home, deps.timeoutMs));
  } else if (deps.platform === 'linux') checks.push(...(await linuxChecks(deps)));
  return { ok: checks.every((check) => check.status !== 'problem'), checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map(
    (check) => `${check.status.padEnd(8)}${check.detail}${check.fix ? ` ${check.fix}` : ''}`,
  );
  const problems = report.checks.filter((check) => check.status === 'problem').length;
  lines.push(
    problems
      ? `${problems} problem${problems === 1 ? '' : 's'} left; see the fix on each line.`
      : 'Everything works.',
  );
  return `${lines.join('\n')}\n`;
}
