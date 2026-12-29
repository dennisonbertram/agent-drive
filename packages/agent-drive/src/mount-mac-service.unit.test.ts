import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDriveApiError } from './client.js';
import { ENABLE_PROMPT, type ExecResult } from './mount-mac-install.js';
import {
  beginMountJobRun,
  describeMountJobStatus,
  MOUNT_JOB_LABEL,
  MOUNT_JOB_STARTED,
  mountJobFailureIsPermanent,
  mountJobPaths,
  mountJobStatus,
  recordMountState,
  redactLogLine,
  renderMountJob,
  startMountJob,
  temporaryInstallReason,
  unmountJob,
  type MountJobDeps,
} from './mount-mac-service.js';

const DRIVE = '11111111-1111-4111-8111-111111111111';
const UID = process.getuid!();
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

type Job = { loaded: boolean; running: boolean; printFails?: boolean };

/**
 * Synthetic launchd: a temp home, a fake /bin/launchctl and a fake clock. `onBootstrap` plays the
 * job's side of the story by writing to its log, as the real launchd job would.
 */
async function fakeLaunchd(
  onBootstrap: (log: string, job: Job, home: string) => Promise<void> = async () => {},
) {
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
      expect(target).toBe(`gui/${UID}/${MOUNT_JOB_LABEL}`);
      if (job.printFails) return { code: 1, stdout: '', stderr: 'Operation not permitted' };
      return job.loaded
        ? { code: 0, stdout: `state = ${job.running ? 'running' : 'not running'}\n`, stderr: '' }
        : { code: 113, stdout: '', stderr: 'Could not find service' };
    }
    if (verb === 'bootstrap') {
      expect(target).toBe(`gui/${UID}`);
      expect(plist).toBe(paths.plist);
      job.loaded = true;
      job.running = true;
      await appendFile(paths.log, `${MOUNT_JOB_STARTED}\n`);
      await onBootstrap(paths.log, job, home);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (verb === 'bootout') {
      expect(target).toBe(`gui/${UID}/${MOUNT_JOB_LABEL}`);
      job.loaded = false;
      job.running = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected launchctl ${args.join(' ')}`);
  });
  const deps: MountJobDeps = {
    home,
    uid: UID,
    exec,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    progress: (line) => progress.push(line),
    isAlive: (pid) => pid === process.pid,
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
      'https://agentdrive.xyz',
      '--foreground',
    ],
    configPath: join(home, '.config', 'agent-drive', 'config.json'),
  };
  const verbs = () => exec.mock.calls.map(([, args]) => args[0]);
  return { home, job, exec, deps, paths, spec, mountpoint, progress, verbs };
}

/** The job's side of a successful start: create the Finder alias, record it, report it. */
async function mountedJob(log: string, _job: Job, home: string) {
  const actualPath = join(home, 'Library', 'CloudStorage', 'AgentDrive-Research');
  const mountpoint = join(home, 'AgentDrive');
  await mkdir(actualPath, { recursive: true });
  await symlink(actualPath, mountpoint);
  const created = await lstat(mountpoint);
  await recordMountState(home, {
    mountpoint,
    actualPath,
    created: { dev: created.dev, ino: created.ino },
  });
  await appendFile(log, 'Mounted Research at ~/AgentDrive\n');
}

const FOREIGN = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<plist version="1.0"><dict>',
  `<key>Label</key><string>${MOUNT_JOB_LABEL}</string>`,
  '<key>ProgramArguments</key><array><string>/usr/bin/true</string></array>',
  '</dict></plist>',
  '',
].join('\n');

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
    // launchd creates the log itself; a 077 umask keeps it private.
    expect(plist).toContain('<key>Umask</key><integer>63</integer>');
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
  it('installs the LaunchAgent atomically in private files, waits for the mount, and reports the drive name', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toEqual({
      state: 'mounted',
      driveName: 'Research',
      summary: 'Mounted Research at ~/AgentDrive.',
    });
    expect(fake.verbs()).toContain('bootstrap');
    expect((await stat(fake.paths.plist)).mode & 0o777).toBe(0o644);
    expect((await stat(fake.paths.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(fake.paths.log)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(fake.home, 'Library', 'LaunchAgents'))).toEqual([
      `${MOUNT_JOB_LABEL}.plist`,
    ]);
    await expect(lstat(fake.paths.lock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restarts an identical running job so a changed key takes effect', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    await rm(fake.mountpoint);
    fake.exec.mockClear();
    await startMountJob(fake.spec, fake.deps);
    expect(fake.verbs().filter((verb) => verb !== 'print')).toEqual(['bootout', 'bootstrap']);
  });

  it('replaces a job with different arguments', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    await rm(fake.mountpoint);
    const readOnly = {
      ...fake.spec,
      programArguments: [...fake.spec.programArguments, '--read-only'],
    };
    await startMountJob(readOnly, fake.deps);
    expect(await readFile(fake.paths.plist, 'utf8')).toContain('<string>--read-only</string>');
  });

  it('never writes through a symlinked log', async () => {
    const fake = await fakeLaunchd(mountedJob);
    const victim = join(fake.home, 'victim.txt');
    await writeFile(victim, 'keep me');
    await mkdir(fake.paths.dir, { recursive: true });
    await symlink(victim, fake.paths.log);
    await startMountJob(fake.spec, fake.deps);
    expect(await readFile(victim, 'utf8')).toBe('keep me');
    expect((await lstat(fake.paths.log)).isFile()).toBe(true);
  });

  it('refuses to touch a plist with our label that is not an Agent Drive mount job', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await mkdir(join(fake.home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(fake.paths.plist, FOREIGN);
    fake.job.loaded = true;
    await expect(startMountJob(fake.spec, fake.deps)).rejects.toThrow(
      /xyz\.agentdrive\.mount\.plist is not an Agent Drive mount job.*launchctl bootout/u,
    );
    expect(await readFile(fake.paths.plist, 'utf8')).toBe(FOREIGN);
    expect(fake.verbs()).not.toContain('bootout');
  });

  it('refuses to replace a loaded job whose plist is missing', async () => {
    const fake = await fakeLaunchd(mountedJob);
    fake.job.loaded = true;
    await expect(startMountJob(fake.spec, fake.deps)).rejects.toThrow(/is loaded without/u);
    expect(fake.verbs()).not.toContain('bootout');
  });

  it('refuses to run while another mount or unmount holds the lock, and clears a stale lock', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await mkdir(fake.paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(fake.paths.lock, `${process.pid}\n`);
    await expect(startMountJob(fake.spec, fake.deps)).rejects.toThrow(/Another .* is running/u);
    expect(fake.verbs()).not.toContain('bootstrap');
    await writeFile(fake.paths.lock, '999999\n');
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toMatchObject({ state: 'mounted' });
  });

  it('clears a lock from before the last restart even when its PID is in use again', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await mkdir(fake.paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(fake.paths.lock, `${process.pid}\n`);
    const beforeRestart = new Date('2001-01-01');
    await utimes(fake.paths.lock, beforeRestart, beforeRestart);
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toMatchObject({ state: 'mounted' });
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
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    const status = await mountJobStatus(fake.deps);
    expect(status).toMatchObject({
      installed: true,
      state: 'running',
      mounted: true,
      driveId: DRIVE,
      driveName: 'Research',
      mountpoint: fake.mountpoint,
      // `offline` signals Finder only for a job serving the same API origin and config file.
      apiOrigin: 'https://agentdrive.xyz',
      configPath: fake.spec.configPath,
    });
    expect(describeMountJobStatus(status, fake.home)).toBe(
      `Running: Research (${DRIVE}) is mounted at ~/AgentDrive.`,
    );
  });

  it('reports every drive of the one Finder location under drives', async () => {
    const fake = await fakeLaunchd(async (log, job, home) => {
      await mountedJob(log, job, home);
      const state = JSON.parse(await readFile(mountJobPaths(home).state, 'utf8'));
      await recordMountState(home, {
        ...state,
        drives: [
          { id: DRIVE, name: 'free-pi Claude Code', path: '/x/free-pi Claude Code' },
          { id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'Notes', path: '/x/Notes' },
        ],
      });
      await appendFile(log, 'Mounted 2 drives at ~/AgentDrive: free-pi Claude Code, Notes.\n');
    });
    await expect(startMountJob(fake.spec, fake.deps)).resolves.toMatchObject({
      summary: 'Mounted 2 drives at ~/AgentDrive: free-pi Claude Code, Notes.',
    });
    const status = await mountJobStatus(fake.deps);
    expect(status).toMatchObject({
      mounted: true,
      driveId: DRIVE,
      drives: [
        { id: DRIVE, name: 'free-pi Claude Code', path: '/x/free-pi Claude Code' },
        { id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'Notes', path: '/x/Notes' },
      ],
    });
    expect(status.driveName).toBeUndefined();
    expect(describeMountJobStatus(status, fake.home)).toBe(
      'Running: Agent Drive (free-pi Claude Code, Notes) is mounted at ~/AgentDrive.',
    );
  });

  it('is not mounted when the alias is gone or points somewhere else', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    await rm(fake.mountpoint);
    await expect(mountJobStatus(fake.deps)).resolves.toMatchObject({
      mounted: false,
      lastError: '~/AgentDrive is missing or no longer points to the Finder location.',
    });
    await symlink(fake.home, fake.mountpoint);
    await expect(mountJobStatus(fake.deps)).resolves.toMatchObject({ mounted: false });
  });

  it('never reports an old success line as the error of a stopped mount', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    fake.job.running = false;
    const status = await mountJobStatus(fake.deps);
    expect(status).toMatchObject({ state: 'stopped', mounted: false });
    expect(status.lastError).toBeUndefined();
    expect(describeMountJobStatus(status, fake.home)).toBe(
      `Stopped: Research (${DRIVE}) is not mounted at ~/AgentDrive.`,
    );
    await appendFile(
      fake.paths.log,
      'The Finder helper stopped unexpectedly (exit code 1).\nTidied up 2 old Agent Drive locations.\n',
    );
    expect((await mountJobStatus(fake.deps)).lastError).toBe(
      'The Finder helper stopped unexpectedly (exit code 1).',
    );
  });

  it('reports a stopped mount with the last error line from the log', async () => {
    const fake = await fakeLaunchd(mountedJob);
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
  it('stops the job, removes the plist and the alias the job created, and is idempotent', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    await expect(unmountJob(undefined, fake.deps)).resolves.toBe('Unmounted ~/AgentDrive.');
    expect(fake.job.loaded).toBe(false);
    await expect(lstat(fake.paths.plist)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fake.mountpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(unmountJob(undefined, fake.deps)).resolves.toBe(
      'Nothing is mounted in the background.',
    );
  });

  it('keeps a link the job did not create, even one into CloudStorage', async () => {
    const fake = await fakeLaunchd(async (log, _job, home) => {
      const actualPath = join(home, 'Library', 'CloudStorage', 'AgentDrive-Research');
      await mkdir(actualPath, { recursive: true });
      await symlink(actualPath, join(home, 'AgentDrive'));
      // The link already existed, so the job records no ownership of it.
      await recordMountState(home, { mountpoint: join(home, 'AgentDrive'), actualPath });
      await appendFile(log, 'Mounted Research at ~/AgentDrive\n');
    });
    await startMountJob(fake.spec, fake.deps);
    await unmountJob(undefined, fake.deps);
    expect((await lstat(fake.mountpoint)).isSymbolicLink()).toBe(true);
  });

  it('keeps a link that was replaced after the job created it', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    await rm(fake.mountpoint);
    const dropbox = join(fake.home, 'Library', 'CloudStorage', 'Dropbox');
    await mkdir(dropbox, { recursive: true });
    await symlink(dropbox, fake.mountpoint);
    await unmountJob(fake.mountpoint, fake.deps);
    expect((await lstat(fake.mountpoint)).isSymbolicLink()).toBe(true);
  });

  it('leaves the job alone when asked for a different mountpoint', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    await expect(unmountJob(join(fake.home, 'Elsewhere'), fake.deps)).resolves.toBe(
      'Nothing is mounted at ~/Elsewhere in the background.',
    );
    expect(fake.job.loaded).toBe(true);
  });

  it('never deletes an unparseable or foreign plist', async () => {
    const fake = await fakeLaunchd();
    await mkdir(join(fake.home, 'Library', 'LaunchAgents'), { recursive: true });
    for (const text of ['not a plist', FOREIGN]) {
      await writeFile(fake.paths.plist, text);
      await expect(unmountJob(undefined, fake.deps)).rejects.toThrow(
        /not an Agent Drive mount job/u,
      );
      expect(await readFile(fake.paths.plist, 'utf8')).toBe(text);
    }
    expect(fake.verbs()).not.toContain('bootout');
  });

  it('surfaces a launchctl failure instead of treating the job as unloaded', async () => {
    const fake = await fakeLaunchd(mountedJob);
    await startMountJob(fake.spec, fake.deps);
    fake.job.printFails = true;
    await expect(unmountJob(undefined, fake.deps)).rejects.toThrow(/launchctl exited 1/u);
    expect((await lstat(fake.paths.plist)).isFile()).toBe(true);
  });
});

describe('temporaryInstallReason', () => {
  it('refuses to point a login item at a temporary npx copy', async () => {
    await expect(
      temporaryInstallReason(
        '/Users/a/.npm/_npx/abc123/node_modules/@dennisonbertram/agent-drive/dist/cli.js',
      ),
    ).resolves.toMatch(/^Running in this terminal because .*npm install -g/u);
    await expect(
      temporaryInstallReason(
        '/opt/homebrew/lib/node_modules/@dennisonbertram/agent-drive/dist/cli.js',
      ),
    ).resolves.toBeUndefined();
  });

  it('compares real paths, so /private/var and /var both count as the temp folder', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'agent-drive-temp-cli-'));
    directories.push(temp);
    await expect(
      temporaryInstallReason(join(await realpath(temp), 'cli.js')),
    ).resolves.toBeDefined();
  });
});

describe('mountJobFailureIsPermanent', () => {
  const io = (code: string) =>
    new Error('Unable to read Agent Drive configuration.', {
      cause: Object.assign(new Error(code), { code }),
    });
  it.each([
    ['revoked API key (401)', new AgentDriveApiError('unauthorized', 401, 'revoked'), true, true],
    ['forbidden (403)', new AgentDriveApiError('forbidden', 403, 'no'), true, true],
    ['deleted drive (404)', new AgentDriveApiError('not_found', 404, 'gone'), true, true],
    ['missing key', new Error('A drive key is required.'), false, true],
    ['scope failure', new Error('This API key lacks read access.'), false, true],
    [
      'invalid config',
      new Error('Agent Drive configuration is malformed; refusing to overwrite it.'),
      false,
      true,
    ],
    [
      'occupied mountpoint',
      Object.assign(new Error('Requested mountpoint is already occupied'), { permanent: true }),
      true,
      true,
    ],
    ['network', new TypeError('fetch failed'), false, false],
    ['timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), false, false],
    ['server error (503)', new AgentDriveApiError('unavailable', 503, 'down'), false, false],
    ['config read race (EBUSY)', io('EBUSY'), false, false],
    ['config read race (ENOENT)', io('ENOENT'), false, false],
    ['helper crash', new Error('The Finder helper stopped unexpectedly (SIGKILL).'), true, false],
  ])('%s', (_label, error, preflightDone, permanent) => {
    expect(mountJobFailureIsPermanent(error, preflightDone)).toBe(permanent);
  });
});

describe('beginMountJobRun', () => {
  it('truncates a log over 1 MiB and marks the start of a run', async () => {
    const fake = await fakeLaunchd();
    await mkdir(fake.paths.dir, { recursive: true });
    await writeFile(fake.paths.log, Buffer.alloc(1024 * 1024 + 1, 'x'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await beginMountJobRun(fake.home);
    expect((await stat(fake.paths.log)).size).toBe(0);
    expect(stderr).toHaveBeenCalledWith(`${MOUNT_JOB_STARTED}\n`);
    stderr.mockRestore();
  });

  it('never truncates through a symlink', async () => {
    const fake = await fakeLaunchd();
    await mkdir(fake.paths.dir, { recursive: true });
    const victim = join(fake.home, 'victim.bin');
    await writeFile(victim, Buffer.alloc(1024 * 1024 + 1, 'x'));
    await symlink(victim, fake.paths.log);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await beginMountJobRun(fake.home);
    stderr.mockRestore();
    expect((await stat(victim)).size).toBe(1024 * 1024 + 1);
  });

  it('redacts tokens, URL queries and fragments, and key-shaped strings from log lines', () => {
    const token = `adk_${'0123456789abcdef'.repeat(4)}`;
    const line = redactLogLine(
      `Bearer ${token} at https://s.test/s/abc?sig=SIG#k=KEY for drive ${DRIVE} ${'Q'.repeat(43)} ${'x'.repeat(400)}`,
    );
    for (const secret of [token, 'SIG', 'KEY', 'Q'.repeat(43)]) expect(line).not.toContain(secret);
    expect(line).toContain('https://s.test');
    expect(line).toContain(DRIVE);
    expect(line.length).toBeLessThanOrEqual(300);
  });
});
