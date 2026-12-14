import { createHash } from 'node:crypto';
import { access, appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptFile, generateDriveKey } from './crypto.js';
import { FINDER_APP_RELEASE, type ExecResult } from './mount-mac-install.js';
import { MOUNT_JOB_STARTED, mountJobPaths, renderMountJob } from './mount-mac-service.js';
import { formatDoctorReport, runDoctor, type DoctorDeps, type DoctorReport } from './doctor.js';

const DRIVE = '11111111-1111-4111-8111-111111111111';
const VERSION = '22222222-2222-4222-8222-222222222222';
const API_KEY = 'adk_synthetic_secret_api_key';
const KEY = generateDriveKey();
const ZIP = Buffer.from('synthetic finder zip');
const EXTENSION = 'xyz.agentdrive.finder.fileprovider';

const directories: string[] = [];
beforeEach(() => {
  vi.stubEnv('AGENT_DRIVE_KEY', '');
  vi.stubEnv(`AGENT_DRIVE_KEY_${DRIVE.toUpperCase().replaceAll('-', '_')}`, '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

type World = {
  platform?: NodeJS.Platform;
  configError?: string;
  apiKey?: boolean;
  driveKey?: boolean;
  /** Key the drive's newest file was encrypted with; defaults to the saved key. */
  fileKey?: string;
  whoami?: (signal: AbortSignal | undefined) => Response | Promise<Response>;
  app?: 'installed' | 'missing' | 'unsigned';
  extension?: '+' | '-' | ' ' | 'none';
  /** 'foreign' is a plist under our label that this CLI did not write. */
  job?: 'none' | 'mounted' | 'stopped' | 'stale' | 'foreign';
  /** launchctl print fails with something other than "not found". */
  launchctlBroken?: boolean;
  /** PID written into the mount lock before doctor runs. */
  lockedBy?: number;
  linux?: { helper?: boolean; devFuse?: boolean; fusermount?: boolean };
};

async function makeApp(applications: string) {
  const app = join(applications, 'Agent Drive.app');
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(join(app, 'Contents', 'PlugIns', 'AgentDriveFileProvider.appex'), {
    recursive: true,
  });
  const helper = join(app, 'Contents', 'MacOS', 'AgentDriveFinder');
  await writeFile(helper, '#!/bin/sh\nexit 0\n');
  await chmod(helper, 0o700);
}

/** A synthetic machine: temp home, fake API, fake macOS tools and launchd, fake Linux FS. */
async function world(w: World = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-doctor-'));
  directories.push(root);
  const home = join(root, 'home');
  const systemApplications = join(root, 'Applications');
  await mkdir(home);
  await mkdir(systemApplications);
  if ((w.app ?? 'installed') !== 'missing') await makeApp(join(home, 'Applications'));
  let extension = w.extension ?? '+';
  const job = {
    loaded: w.job === 'mounted',
    running: w.job === 'mounted',
  };
  const paths = mountJobPaths(home);
  const cli = join(root, 'cli.js');
  await writeFile(cli, '');
  if (w.job && w.job !== 'none') {
    await mkdir(join(home, 'AgentDrive'));
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    // The job records where Finder put the drive; here the mountpoint is that folder itself.
    await writeFile(
      paths.state,
      JSON.stringify({
        mountpoint: join(home, 'AgentDrive'),
        actualPath: join(home, 'AgentDrive'),
      }),
      { mode: 0o600 },
    );
    if (w.lockedBy !== undefined) await writeFile(paths.lock, `${w.lockedBy}\n`, { mode: 0o600 });
    const content = renderMountJob({
      programArguments: [
        process.execPath,
        w.job === 'stale' ? join(root, 'gone', 'cli.js') : cli,
        'mount',
        join(home, 'AgentDrive'),
        '--drive',
        DRIVE,
        '--api',
        'https://x.test/api',
        '--foreground',
      ],
      configPath: join(root, 'config.json'),
      logPath: paths.log,
    });
    await writeFile(
      paths.plist,
      w.job === 'foreign' ? content.replace('AGENT_DRIVE_MOUNT_JOB', 'SOMEONE_ELSE') : content,
    );
    await writeFile(
      paths.log,
      w.job === 'mounted'
        ? `${MOUNT_JOB_STARTED}\nMounted Research at ~/AgentDrive\n`
        : `${MOUNT_JOB_STARTED}\nconnection reset\n`,
      { mode: 0o600 },
    );
  }
  const exec = vi.fn(async (file: string, args: string[]): Promise<ExecResult> => {
    const done = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });
    if (file === '/usr/bin/ditto') {
      await makeApp(args[3]!);
      return done();
    }
    if (file === '/usr/bin/codesign')
      // Paths arrive resolved (/private/var/...), so match the home's Applications folder by name.
      return done('', w.app === 'unsigned' && args.at(-1)!.includes('/home/Applications/') ? 3 : 0);
    if (file === '/usr/sbin/spctl')
      return { code: 0, stdout: '', stderr: 'accepted\nsource=Notarized Developer ID\n' };
    if (file === '/usr/bin/pluginkit' && args[0] === '-m')
      return done(extension === 'none' ? '' : `${extension}    ${EXTENSION}(0.3.1)\n`);
    if (file === '/usr/bin/pluginkit' && args[0] === '-a') {
      if (extension === 'none') extension = ' ';
      return done();
    }
    if (file === '/usr/bin/pluginkit') return done();
    if (file === '/bin/launchctl') {
      const verb = args[0];
      if (verb === 'print' && w.launchctlBroken) return done('', 5);
      if (verb === 'print')
        return job.loaded
          ? done(`state = ${job.running ? 'running' : 'not running'}\n`)
          : done('', 113);
      if (verb === 'bootstrap' || verb === 'kickstart') {
        job.loaded = true;
        job.running = true;
        await appendFile(paths.log, `${MOUNT_JOB_STARTED}\nMounted Research at ~/AgentDrive\n`);
        return done();
      }
      if (verb === 'bootout') {
        job.loaded = false;
        job.running = false;
        return done();
      }
    }
    throw new Error(`unexpected ${file} ${args.join(' ')}`);
  });
  const encrypted = await encryptFile(new Uint8Array([1, 2, 3]), w.fileKey ?? KEY);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'github.com' || url.hostname.endsWith('githubusercontent.com'))
      return new Response(ZIP, { status: 200 });
    const path = url.pathname.replace('/api/v1/', '');
    if (path === 'whoami')
      return w.whoami
        ? await w.whoami(init?.signal ?? undefined)
        : json({
            accountId: 'acct',
            agentId: 'agent',
            keyId: 'key',
            scopes: ['read', 'write'],
            driveIds: [DRIVE],
          });
    if (path === `drives/${DRIVE}/recent`)
      return json({
        items: [
          {
            id: 'e1',
            operation: 'put',
            path: '/notes.md',
            previousPath: null,
            versionId: VERSION,
            agentId: 'agent',
            agentName: null,
            machineId: null,
            userId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        nextCursor: null,
        latestCursor: null,
      });
    if (path === `drives/${DRIVE}/get`)
      return json({ id: VERSION, path: '/notes.md', wrappedKey: encrypted.wrappedKey });
    return json({ error: { code: 'not_found', message: 'Not found.' } }, 404);
  });
  const linux = { helper: true, devFuse: true, fusermount: true, ...w.linux };
  const helperPath = '/pkg/native/linux-x64/agent-drive-mount';
  const present = new Set(
    [
      linux.helper && helperPath,
      linux.devFuse && '/dev/fuse',
      linux.fusermount && '/usr/bin/fusermount3',
    ].filter(Boolean),
  );
  let clock = 0;
  const deps: DoctorDeps = {
    platform: w.platform ?? 'darwin',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    configPath: join(home, '.config', 'agent-drive', 'config.json'),
    connection: async () => {
      if (w.configError) throw new Error(w.configError);
      if (w.apiKey === false)
        throw new Error(
          'API configuration is missing. Run `agent-drive login` or set AGENT_DRIVE_API_URL and AGENT_DRIVE_API_KEY.',
        );
      return {
        apiUrl: 'https://x.test/api',
        apiKey: API_KEY,
        config:
          w.driveKey === false
            ? {}
            : {
                driveKeys: { [DRIVE]: KEY },
                driveKeyOrigins: { [DRIVE]: 'https://x.test' },
                driveKeyOriginsComplete: true,
              },
      };
    },
    fetch: fetch as unknown as DoctorDeps['fetch'],
    timeoutMs: 5_000,
    finder: {
      fetch: fetch as unknown as typeof globalThis.fetch,
      exec,
      home,
      systemApplications,
      progress: vi.fn(),
      release: { ...FINDER_APP_RELEASE, sha256: createHash('sha256').update(ZIP).digest('hex') },
    },
    job: {
      home,
      // The real uid: the service checks that the plist, log and lock are owned by the user.
      uid: process.getuid!(),
      exec,
      sleep: async (ms) => void (clock += ms),
      now: () => clock,
      progress: vi.fn(),
      isAlive: (pid) => pid === w.lockedBy,
    },
    access: async (path) => {
      if (!present.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    mountHelper: () => helperPath,
  };
  const ran = () => exec.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`);
  return { deps, exec, fetch, home, paths, ran };
}

const byId = (report: DoctorReport) =>
  Object.fromEntries(report.checks.map((check) => [check.id, check]));

function expectNoSecrets(report: DoctorReport, ...secrets: string[]) {
  const text = `${JSON.stringify(report)}\n${formatDoctorReport(report)}`;
  for (const secret of [API_KEY, KEY, ...secrets]) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/#k=|authorization|Bearer/iu);
}

describe('agent-drive doctor', () => {
  it('reports a healthy Mac in a few ok lines and changes nothing', async () => {
    const mac = await world({ job: 'mounted' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(report.checks.map((check) => [check.id, check.status])).toEqual([
      ['config', 'ok'],
      ['api-key', 'ok'],
      ['drive-key', 'ok'],
      ['finder-app', 'ok'],
      ['finder-extension', 'ok'],
      ['background-mount', 'ok'],
      ['mount-folder', 'ok'],
    ]);
    expect(report.ok).toBe(true);
    const text = formatDoctorReport(report);
    expect(text.endsWith('Everything works.\n')).toBe(true);
    expect(text.split('\n').length).toBeLessThanOrEqual(9);
    expect(mac.ran().filter((line) => / -a | -e |bootstrap|kickstart|bootout/u.test(line))).toEqual(
      [],
    );
    expectNoSecrets(report);
  });

  it('installs a missing Finder app, and --check only reports it', async () => {
    const checked = await world({ app: 'missing' });
    const report = await runDoctor(checked.deps, { fix: false });
    expect(byId(report)['finder-app']).toMatchObject({
      status: 'problem',
      fix: 'Run `agent-drive doctor` to install it.',
    });
    expect(report.ok).toBe(false);
    await expect(access(join(checked.home, 'Applications', 'Agent Drive.app'))).rejects.toThrow();
    expect(checked.ran().filter((line) => line.startsWith('/usr/bin/ditto'))).toEqual([]);

    const fixed = await world({ app: 'missing' });
    const after = await runDoctor(fixed.deps, { fix: true });
    expect(byId(after)['finder-app']!.status).toBe('fixed');
    await access(join(fixed.home, 'Applications', 'Agent Drive.app'));
    expect(after.ok).toBe(true);
  });

  it('never replaces an unsigned app the user put in ~/Applications', async () => {
    const mac = await world({ app: 'unsigned' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['finder-app']).toMatchObject({ status: 'problem' });
    expect(byId(report)['finder-app']!.fix).toContain('Trash');
    await access(join(mac.home, 'Applications', 'Agent Drive.app'));
    expect(mac.ran().filter((line) => line.startsWith('/usr/bin/ditto'))).toEqual([]);
  });

  it('registers an unregistered Finder extension, and --check does not', async () => {
    const checked = await world({ extension: 'none' });
    const report = await runDoctor(checked.deps, { fix: false });
    expect(byId(report)['finder-extension']!.status).toBe('problem');
    expect(checked.ran().filter((line) => line.includes('pluginkit -a'))).toEqual([]);

    const fixed = await world({ extension: 'none' });
    const after = await runDoctor(fixed.deps, { fix: true });
    expect(byId(after)['finder-extension']!.status).toBe('fixed');
    expect(fixed.ran().filter((line) => line.includes('pluginkit -e'))).toEqual([]);
  });

  it('reports but never re-enables an extension the user turned off', async () => {
    const mac = await world({ extension: '-' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['finder-extension']).toMatchObject({ status: 'problem' });
    expect(byId(report)['finder-extension']!.fix).toContain('System Settings');
    expect(mac.ran().filter((line) => / -a | -e /u.test(line))).toEqual([]);
  });

  it('restarts a stopped background mount, and --check leaves it stopped', async () => {
    const checked = await world({ job: 'stopped' });
    const report = await runDoctor(checked.deps, { fix: false });
    expect(byId(report)['background-mount']).toMatchObject({
      status: 'problem',
      fix: 'Run `agent-drive doctor` to restart it.',
    });
    expect(checked.ran().filter((line) => /bootstrap|kickstart/u.test(line))).toEqual([]);

    const fixed = await world({ job: 'stopped' });
    const after = await runDoctor(fixed.deps, { fix: true });
    expect(byId(after)['background-mount']).toMatchObject({ status: 'fixed' });
    expect(byId(after)['background-mount']!.detail).toContain('Research');
    expect(byId(after)['mount-folder']!.status).toBe('ok');
    expect(after.ok).toBe(true);
  });

  it('does not restart the background mount while the API key is rejected', async () => {
    const mac = await world({
      job: 'stopped',
      whoami: () => new Response('{"error":{"code":"unauthorized"}}', { status: 401 }),
    });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']).toMatchObject({
      status: 'problem',
      fix: 'Run `agent-drive login`.',
    });
    expect(byId(report)['api-key']!.detail).toContain('revoked');
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
    expect(mac.ran().filter((line) => /bootstrap|kickstart/u.test(line))).toEqual([]);
    expectNoSecrets(report);
  });

  it('removes a background mount whose agent-drive install is gone, and --check keeps it', async () => {
    const checked = await world({ job: 'stale' });
    expect(byId(await runDoctor(checked.deps, { fix: false }))['background-mount']!.status).toBe(
      'problem',
    );
    await access(checked.paths.plist);

    const fixed = await world({ job: 'stale' });
    const report = await runDoctor(fixed.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'fixed' });
    await expect(access(fixed.paths.plist)).rejects.toThrow();
  });

  it('reports but never stops or removes a mount job that is not ours', async () => {
    const mac = await world({ job: 'foreign' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
    expect(byId(report)['background-mount']!.detail).toContain('left alone');
    await access(mac.paths.plist);
    expect(mac.ran().filter((line) => /bootout|bootstrap|kickstart/u.test(line))).toEqual([]);
  });

  it('treats a failing launchctl as unknown, not as a missing job', async () => {
    const mac = await world({ job: 'stale', launchctlBroken: true });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
    expect(byId(report)['background-mount']!.detail).toContain('launchctl exited 5');
    await access(mac.paths.plist);
  });

  it('does not restart while another mount or unmount holds the lock', async () => {
    const mac = await world({ job: 'stopped', lockedBy: 4242 });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']!.detail).toContain('Another `agent-drive mount`');
    expect(mac.ran().filter((line) => /bootstrap|kickstart/u.test(line))).toEqual([]);
  });

  it.each([
    [
      'times out',
      (signal: AbortSignal | undefined) =>
        new Promise<Response>((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason)),
        ),
    ],
    [
      'has no network',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('says the API is unreachable when the network %s, without hanging', async (_, whoami) => {
    const mac = await world({ whoami });
    mac.deps.timeoutMs = 20;
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']).toMatchObject({ status: 'problem' });
    expect(byId(report)['api-key']!.detail).toBe('Could not reach https://x.test.');
    expect(report.ok).toBe(false);
  });

  it('names a wrong API origin', async () => {
    const mac = await world({ whoami: () => new Response('<html>', { status: 404 }) });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']!.detail).toBe(
      'https://x.test did not answer like the Agent Drive API.',
    );
  });

  it('points at login for a missing API key and never fixes credentials', async () => {
    const mac = await world({ apiKey: false });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']).toMatchObject({
      status: 'problem',
      fix: 'Run `agent-drive login`.',
    });
    expect(mac.fetch.mock.calls.filter(([url]) => String(url).includes('/api/'))).toEqual([]);
  });

  it('says how to get a missing drive key', async () => {
    const mac = await world({ driveKey: false });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['drive-key']).toMatchObject({ status: 'problem' });
    expect(byId(report)['drive-key']!.fix).toContain('agent-drive credentials import');
  });

  it('catches a saved drive key that does not open the drive', async () => {
    const wrong = generateDriveKey();
    const mac = await world({ fileKey: wrong });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['drive-key']).toMatchObject({ status: 'problem' });
    expect(byId(report)['drive-key']!.detail).toContain('cannot open');
    expectNoSecrets(report, wrong);
  });

  it('reports a malformed config', async () => {
    const mac = await world({
      configError: 'Agent Drive configuration is malformed; refusing to overwrite it.',
    });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['config']!.status).toBe('problem');
    expect(report.ok).toBe(false);
  });

  it('checks FUSE on Linux and skips the Mac checks', async () => {
    const healthy = await world({ platform: 'linux' });
    const report = await runDoctor(healthy.deps, { fix: true });
    expect(report.checks.map((check) => [check.id, check.status])).toEqual([
      ['config', 'ok'],
      ['api-key', 'ok'],
      ['drive-key', 'ok'],
      ['fuse-helper', 'ok'],
      ['dev-fuse', 'ok'],
      ['fusermount', 'ok'],
    ]);
    expect(healthy.exec).not.toHaveBeenCalled();

    const broken = await world({
      platform: 'linux',
      linux: { helper: false, devFuse: false, fusermount: false },
    });
    const after = await runDoctor(broken.deps, { fix: true });
    for (const id of ['fuse-helper', 'dev-fuse', 'fusermount'])
      expect(byId(after)[id]!.status).toBe('problem');
    expect(byId(after)['dev-fuse']!.fix).toContain('fuse3');
  });

  it('runs only the account checks on other platforms', async () => {
    const other = await world({ platform: 'win32' });
    const report = await runDoctor(other.deps, { fix: true });
    expect(report.checks.map((check) => check.id)).toEqual(['config', 'api-key', 'drive-key']);
    expect(other.exec).not.toHaveBeenCalled();
  });
});
