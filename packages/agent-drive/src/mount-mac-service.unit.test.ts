import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENABLE_PROMPT, type ExecResult } from './mount-mac-install.js';
import {
  beginMountJobRun,
  describeMountJobStatus,
  MOUNT_JOB_LABEL,
  MOUNT_JOB_STARTED,
  mountJobPaths,
  mountJobStatus,
  renderMountJob,
  startMountJob,
  temporaryInstallReason,
  unmountJob,
  type MountJobDeps,
} from './mount-mac-service.js';

const DRIVE = '11111111-1111-4111-8111-111111111111';
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

type Job = { loaded: boolean; running: boolean };

/**
 * Synthetic launchd: a temp home, a fake /bin/launchctl and a fake clock. `onBootstrap` plays the
 * job's side of the story by writing to its log, as the real launchd job would.
 */
async function fakeLaunchd(onBootstrap: (log: string, job: Job) => Promise<void> = async () => {}) {
  const home = await mkdtemp(join(tmpdir(), 'agent-drive-launchd-'));
  directories.push(home);
  const job: Job = { loaded: false, running: false };
  let clock = 0;
  const progress: string[] = [];
  const paths = mountJobPaths(home);
  const exec = vi.fn(async (file: string, args: string[]): Promise<ExecResult> => {
    expect(file).toBe('/bin/launchctl');
    const [verb, target, plist] = args;
    if (verb === 'print') {
      expect(target).toBe(`gui/501/${MOUNT_JOB_LABEL}`);
      return job.loaded
        ? { code: 0, stdout: `state = ${job.running ? 'running' : 'not running'}\n`, stderr: '' }
        : { code: 113, stdout: '', stderr: 'Could not find service' };
    }
    if (verb === 'bootstrap') {
      expect(target).toBe('gui/501');
      expect(plist).toBe(paths.plist);
      job.loaded = true;
      job.running = true;
      await appendFile(paths.log, `${MOUNT_JOB_STARTED}\n`);
      await onBootstrap(paths.log, job);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (verb === 'bootout') {
      expect(target).toBe(`gui/501/${MOUNT_JOB_LABEL}`);
      job.loaded = false;
      job.running = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected launchctl ${args.join(' ')}`);
  });
  const deps: MountJobDeps = {
    home,
    uid: 501,
    exec,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    progress: (line) => progress.push(line),
  };
  const mountpoint = join(home, 'AgentDrive');
  const spec = {
    programArguments: [
      '/opt/homebrew/bin/node',
      '/opt/homebrew/lib/node_modules/@dennisonbertram/agent-drive/dist/cli.js',
      'mount',
      mountpoint,
      '--drive',
      DRIVE,
      '--api',
      'https://agentdrive.xyz/api',
      '--foreground',
    ],
    configPath: join(home, '.config', 'agent-drive', 'config.json'),
  };
  const verbs = () => exec.mock.calls.map(([, args]) => args[0]);
  return { home, job, exec, deps, paths, spec, mountpoint, progress, verbs };
}

const mounted = async (log: string) => appendFile(log, 'Mounted Research at ~/AgentDrive\n');

describe('renderMountJob', () => {
  it('runs the CLI in foreground mode at login, restarts only after failures, and holds no secrets', async () => {
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'ad_live_secret_token');
    vi.stubEnv('AGENT_DRIVE_KEY', 'drive-key-material');
    const { spec, paths } = await fakeLaunchd();
    const plist = renderMountJob({ ...spec, logPath: paths.log });
    expect(plist).toContain(`<key>Label</key><string>${MOUNT_JOB_LABEL}</string>`);
    for (const arg of spec.programArguments) expect(plist).toContain(`<string>${arg}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>/u);
    expect(plist).toContain('<key>ThrottleInterval</key><integer>30</integer>');
    expect(plist).toContain(`<key>StandardErrorPath</key><string>${paths.log}</string>`);
    expect(plist).toContain(`<key>AGENT_DRIVE_CONFIG</key><string>${spec.configPath}</string>`);
    expect(plist).toContain('<key>AGENT_DRIVE_MOUNT_JOB</key><string>1</string>');
    expect(plist).not.toMatch(/secret|drive-key-material|AGENT_DRIVE_API_KEY|AGENT_DRIVE_KEY</u);
  });

  it('escapes XML and rejects relative or control-character paths', async () => {
    const { spec, paths } = await fakeLaunchd();
    const odd = {
      ...spec,
      programArguments: [...spec.programArguments.slice(0, 3), '/Users/a&b/<x>'],
    };
    expect(renderMountJob({ ...odd, logPath: paths.log })).toContain('/Users/a&amp;b/&lt;x&gt;');
    expect(() =>
      renderMountJob({
        ...spec,
        programArguments: ['node', ...spec.programArguments.slice(1)],
        logPath: paths.log,
      }),
    ).toThrow(/absolute/u);
    expect(() =>
      renderMountJob({
        ...spec,
        programArguments: [...spec.programArguments, 'a\nb'],
        logPath: paths.log,
      }),
    ).toThrow(/control/u);
  });
});

describe('startMountJob', () => {
  it('installs the LaunchAgent atomically, waits for the job to mount, and reports the drive name', async () => {
    const fake = await fakeLaunchd(mounted);
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toEqual({
      state: 'mounted',
      driveName: 'Research',
    });
    expect(fake.verbs()).toContain('bootstrap');
    expect((await stat(fake.paths.plist)).mode & 0o777).toBe(0o644);
    expect((await stat(fake.paths.log)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(fake.home, 'Library', 'LaunchAgents'))).toEqual([
      `${MOUNT_JOB_LABEL}.plist`,
    ]);
  });

  it('leaves an already-mounted identical job alone', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    fake.exec.mockClear();
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toEqual({
      state: 'mounted',
      driveName: 'Research',
    });
    expect(fake.verbs()).not.toContain('bootstrap');
    expect(fake.verbs()).not.toContain('bootout');
  });

  it('replaces a job with different arguments', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    fake.exec.mockClear();
    const readOnly = {
      ...fake.spec,
      programArguments: [...fake.spec.programArguments, '--read-only'],
    };
    await startMountJob(readOnly, fake.deps);
    expect(fake.verbs().filter((verb) => verb !== 'print')).toEqual(['bootout', 'bootstrap']);
    expect(await readFile(fake.paths.plist, 'utf8')).toContain('<string>--read-only</string>');
  });

  it('reports the job error in one line and removes the job so it cannot crash-loop', async () => {
    const fake = await fakeLaunchd(async (log, job) => {
      await appendFile(
        log,
        'This API key lacks read access. Use a key with read access to the selected drive.\n',
      );
      job.running = false;
    });
    await expect(startMountJob(fake.spec, fake.deps)).rejects.toThrow(
      /^This API key lacks read access\. Use a key with read access to the selected drive\.$/u,
    );
    expect(fake.job.loaded).toBe(false);
    await expect(lstat(fake.paths.plist)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes a job that never mounts within the bounded wait', async () => {
    const fake = await fakeLaunchd();
    await expect(startMountJob(fake.spec, fake.deps)).rejects.toThrow(
      /did not start within 30 seconds/u,
    );
    expect(fake.job.loaded).toBe(false);
    await expect(lstat(fake.paths.plist)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('relays the one-time Enable prompt and keeps the job installed while it waits for the click', async () => {
    const fake = await fakeLaunchd(async (log) => appendFile(log, `${ENABLE_PROMPT}\n`));
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toEqual({
      state: 'waiting-for-enable',
    });
    expect(fake.progress).toEqual([ENABLE_PROMPT]);
    expect(fake.job.loaded).toBe(true);
    expect((await lstat(fake.paths.plist)).isFile()).toBe(true);
  });
});

describe('mountJobStatus', () => {
  it('reports a running mount with drive name, id and mountpoint', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    const status = await mountJobStatus(fake.deps);
    expect(status).toMatchObject({
      installed: true,
      state: 'running',
      mounted: true,
      driveId: DRIVE,
      driveName: 'Research',
      mountpoint: fake.mountpoint,
    });
    expect(describeMountJobStatus(status, fake.home)).toBe(
      `Running: Research (${DRIVE}) is mounted at ~/AgentDrive.`,
    );
  });

  it('reports a stopped mount with the last error line from the log', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    await appendFile(fake.paths.log, `${MOUNT_JOB_STARTED}\nThe API key was revoked.\n`);
    fake.job.running = false;
    const status = await mountJobStatus(fake.deps);
    expect(status).toMatchObject({
      state: 'stopped',
      mounted: false,
      lastError: 'The API key was revoked.',
    });
    expect(describeMountJobStatus(status, fake.home)).toBe(
      `Stopped: Research (${DRIVE}) is not mounted at ~/AgentDrive. Last error: The API key was revoked.`,
    );
  });

  it('reports no background mount when none is installed', async () => {
    const fake = await fakeLaunchd();
    const status = await mountJobStatus(fake.deps);
    expect(status).toMatchObject({ installed: false, state: 'stopped', mounted: false });
    expect(describeMountJobStatus(status, fake.home)).toMatch(/^Stopped: no background mount/u);
  });
});

describe('unmountJob', () => {
  it('stops the job, removes the plist and the Finder alias, and is idempotent', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    const cloud = join(fake.home, 'Library', 'CloudStorage', 'AgentDrive-Research');
    await mkdir(cloud, { recursive: true });
    await symlink(cloud, fake.mountpoint);
    await expect(unmountJob(undefined, fake.deps)).resolves.toBe('Unmounted ~/AgentDrive.');
    expect(fake.job.loaded).toBe(false);
    await expect(lstat(fake.paths.plist)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fake.mountpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(unmountJob(undefined, fake.deps)).resolves.toBe(
      'Nothing is mounted in the background.',
    );
  });

  it('never removes a mountpoint that is not a Finder alias', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    await symlink(fake.home, fake.mountpoint);
    await unmountJob(fake.mountpoint, fake.deps);
    expect((await lstat(fake.mountpoint)).isSymbolicLink()).toBe(true);
  });

  it('leaves the job alone when asked for a different mountpoint', async () => {
    const fake = await fakeLaunchd(mounted);
    await startMountJob(fake.spec, fake.deps);
    await expect(unmountJob(join(fake.home, 'Elsewhere'), fake.deps)).resolves.toBe(
      'Nothing is mounted at ~/Elsewhere in the background.',
    );
    expect(fake.job.loaded).toBe(true);
  });
});

describe('temporaryInstallReason', () => {
  it('refuses to point a login item at a temporary npx copy', () => {
    expect(
      temporaryInstallReason(
        '/Users/a/.npm/_npx/abc123/node_modules/@dennisonbertram/agent-drive/dist/cli.js',
      ),
    ).toMatch(/^Running in this terminal because .*npm install -g/u);
    expect(
      temporaryInstallReason(
        '/opt/homebrew/lib/node_modules/@dennisonbertram/agent-drive/dist/cli.js',
      ),
    ).toBeUndefined();
  });
});

describe('beginMountJobRun', () => {
  it('truncates a log over 1 MiB and marks the start of a run', async () => {
    const fake = await fakeLaunchd();
    await mkdir(join(fake.home, 'Library', 'Logs'), { recursive: true });
    await writeFile(fake.paths.log, Buffer.alloc(1024 * 1024 + 1, 'x'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await beginMountJobRun(fake.home);
    expect((await stat(fake.paths.log)).size).toBe(0);
    expect(stderr).toHaveBeenCalledWith(`${MOUNT_JOB_STARTED}\n`);
    stderr.mockRestore();
  });
});
