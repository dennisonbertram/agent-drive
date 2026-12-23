import { createHash } from 'node:crypto';
import {
  access,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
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
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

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
  /** The saved config doctor reads when no API key applies to the requested origin. */
  saved?: { apiUrl: string; apiKey: string };
  driveKey?: boolean;
  /** Key the drive's newest file was encrypted with; defaults to the saved key. */
  fileKey?: string;
  /** Live files, newest first, each encrypted with its key; overrides fileKey. */
  files?: { key?: string; wrappedKey?: string }[];
  /** HTTP status for the drive's file listing (for example 403 for a write-only key). */
  listStatus?: number;
  scopes?: string[];
  whoami?: (signal: AbortSignal | undefined) => Response | Promise<Response>;
  app?: 'installed' | 'missing' | 'unsigned';
  extension?: '+' | '-' | ' ' | '?' | '=' | 'none';
  /** macOS runs the extension of an older verified copy in /Applications instead. */
  elected?: 'system';
  /** Exit status of `pluginkit -m`. */
  pluginkitCode?: number;
  /** 'foreign' is a plist under our label that this CLI did not write. */
  job?: 'none' | 'mounted' | 'stopped' | 'stale' | 'foreign';
  /** The job's API URL in its plist; defaults to the API doctor checks. */
  jobApi?: string;
  /** launchd has the job loaded (but not running) before doctor starts. */
  loaded?: boolean;
  /** The loaded service runs other arguments than the plist on disk. */
  loadedDiffers?: boolean;
  /** After a restart launchd says running, but the new run has not logged anything yet. */
  restartSilent?: boolean;
  /** Something installs a new plist while doctor stops the stale job. */
  replaceOnStop?: boolean;
  /** Last line of the job's log. */
  logLine?: string;
  /** launchctl print fails with something other than "not found". */
  launchctlBroken?: boolean;
  /** PID written into the mount lock before doctor runs. */
  lockedBy?: number;
  /** Error code when doctor stats the job's program paths. */
  programError?: string;
  probe?: 'ok' | 'missing' | 'timeout';
  linux?: { helper?: boolean; devFuse?: boolean; fusermount?: boolean; present?: string[] };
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
  // A real path, as macOS reports extension paths (tmpdir is a symlink on macOS).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-drive-doctor-')));
  directories.push(root);
  const home = join(root, 'home');
  const systemApplications = join(root, 'Applications');
  await mkdir(home);
  await mkdir(systemApplications);
  if ((w.app ?? 'installed') !== 'missing') await makeApp(join(home, 'Applications'));
  if (w.elected === 'system') await makeApp(systemApplications);
  const appexIn = (dir: string) =>
    join(root, dir, 'Agent Drive.app', 'Contents', 'PlugIns', 'AgentDriveFileProvider.appex');
  // pluginkit's registered copies; the first is the one macOS elects.
  let registry =
    (w.extension ?? '+') === 'none'
      ? []
      : [
          w.elected === 'system'
            ? { path: appexIn('Applications'), version: '0.3.1', marker: w.extension ?? '+' }
            : { path: appexIn('home/Applications'), version: '0.4.0', marker: w.extension ?? '+' },
        ];
  const job = {
    loaded: w.job === 'mounted' || w.loaded === true,
    running: w.job === 'mounted',
  };
  const paths = mountJobPaths(home);
  const cli = join(root, 'cli.js');
  await writeFile(cli, '');
  const configPath = join(home, '.config', 'agent-drive', 'config.json');
  let programArguments: string[] = [];
  const plistFor = (args: string[]) =>
    renderMountJob({ programArguments: args, configPath, logPath: paths.log });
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
    programArguments = [
      process.execPath,
      w.job === 'stale' ? join(root, 'gone', 'cli.js') : cli,
      'mount',
      join(home, 'AgentDrive'),
      '--drive',
      DRIVE,
      '--api',
      w.jobApi ?? 'https://x.test/api',
      '--foreground',
    ];
    const content = plistFor(programArguments);
    await writeFile(
      paths.plist,
      w.job === 'foreign' ? content.replace('AGENT_DRIVE_MOUNT_JOB', 'SOMEONE_ELSE') : content,
    );
    await writeFile(
      paths.log,
      w.job === 'mounted'
        ? `${MOUNT_JOB_STARTED}\nMounted Research at ~/AgentDrive\n`
        : w.restartSilent
          ? `${MOUNT_JOB_STARTED}\nMounted Research at ~/AgentDrive\n`
          : `${MOUNT_JOB_STARTED}\n${w.logLine ?? 'connection reset'}\n`,
      { mode: 0o600 },
    );
  }
  const printed = () =>
    [
      `gui/501/xyz.agentdrive.mount = {`,
      `\tstate = ${job.running ? 'running' : 'not running'}`,
      `\targuments = {`,
      ...(w.loadedDiffers ? [process.execPath, '/elsewhere/other.js'] : programArguments).map(
        (arg) => `\t\t${arg}`,
      ),
      `\t}`,
      `}`,
    ].join('\n');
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
    if (file === '/usr/bin/plutil')
      return done(args.at(-1)!.includes('/home/') ? '0.4.0\n' : '0.3.1\n');
    if (file === LSREGISTER) return done();
    if (file === '/usr/bin/pluginkit' && args[0] === '-m')
      return done(
        (args.includes('-D') ? registry : registry.slice(0, 1))
          .map(
            ({ path, version, marker }) =>
              `${marker}    ${EXTENSION}(${version})${args.includes('-v') ? `\tU\tD\t${path}` : ''}\n`,
          )
          .join(''),
        w.pluginkitCode ?? 0,
      );
    if (file === '/usr/bin/pluginkit' && args[0] === '-a') {
      if (!registry.some(({ path }) => path === args[1]))
        registry.push({ path: args[1]!, version: '0.4.0', marker: ' ' });
      return done();
    }
    if (file === '/usr/bin/pluginkit' && args[0] === '-r') {
      registry = registry.filter(({ path }) => path !== args[1]);
      return done();
    }
    if (file === '/usr/bin/pluginkit') return done();
    if (file === '/bin/launchctl') {
      const verb = args[0];
      if (verb === 'print' && w.launchctlBroken) return done('', 5);
      if (verb === 'print') return job.loaded ? done(printed()) : done('', 113);
      if (verb === 'bootstrap' || verb === 'kickstart') {
        job.loaded = true;
        job.running = true;
        if (!w.restartSilent)
          await appendFile(paths.log, `${MOUNT_JOB_STARTED}\nMounted Research at ~/AgentDrive\n`);
        return done();
      }
      if (verb === 'bootout') {
        job.loaded = false;
        job.running = false;
        if (w.replaceOnStop)
          await writeFile(
            paths.plist,
            plistFor([process.execPath, cli, ...programArguments.slice(2)]),
          );
        return done();
      }
    }
    throw new Error(`unexpected ${file} ${args.join(' ')}`);
  });
  const files = await Promise.all(
    (w.files ?? [{ key: w.fileKey ?? KEY }]).map(async (file, index) => ({
      path: `/file-${index}.md`,
      versionId: `${VERSION.slice(0, -1)}${index}`,
      wrappedKey:
        file.wrappedKey ??
        (await encryptFile(new Uint8Array([1, 2, 3]), file.key ?? KEY)).wrappedKey,
    })),
  );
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
            scopes: w.scopes ?? ['read', 'write'],
            driveIds: [DRIVE],
          });
    if (path === `drives/${DRIVE}/list`) {
      if (w.listStatus)
        return json({ error: { code: 'permission_denied', message: 'No.' } }, w.listStatus);
      // The server's sort=modified order is newest first; anything else gets path order.
      const ordered = url.searchParams.get('sort') === 'modified' ? files : [...files].reverse();
      return json({
        items: ordered.map((file) => ({
          id: file.path,
          path: file.path,
          version_id: file.versionId,
          ciphertext_size: 3,
          agent_id: 'agent',
          machine_id: null,
          user_id: null,
          tags: [],
          description: null,
          created_at: '2026-01-01T00:00:00.000Z',
        })),
        nextCursor: null,
      });
    }
    if (path === `drives/${DRIVE}/get`) {
      const file = files.find((entry) => entry.versionId === url.searchParams.get('versionId'));
      return file
        ? json({ id: file.versionId, path: file.path, wrappedKey: file.wrappedKey })
        : json({ error: { code: 'not_found', message: 'Not found.' } }, 404);
    }
    return json({ error: { code: 'not_found', message: 'Not found.' } }, 404);
  });
  const linux = { helper: true, devFuse: true, fusermount: true, ...w.linux };
  const helperPath = '/pkg/native/linux-x64/agent-drive-mount';
  const present = new Set(
    [
      linux.helper && helperPath,
      linux.devFuse && '/dev/fuse',
      linux.fusermount && '/usr/bin/fusermount3',
      ...(linux.present ?? []),
    ].filter(Boolean),
  );
  let clock = 0;
  const deps: DoctorDeps = {
    platform: w.platform ?? 'darwin',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    configPath,
    requestedApiUrl: undefined,
    savedConfig: async () => w.saved ?? {},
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
      // (No getuid on Windows, where only the account checks run.)
      uid: process.getuid?.() ?? 0,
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
    statPath: async (path) => {
      if (w.programError && path === cli)
        throw Object.assign(new Error('denied'), { code: w.programError });
      await stat(path);
    },
    probePath: async () => w.probe ?? 'ok',
  };
  const ran = () => exec.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`);
  return { deps, exec, fetch, home, paths, ran, registered: () => registry, appexIn };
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

  it('sends a missing Finder app to `mount` instead of a long download', async () => {
    const mac = await world({ app: 'missing' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['finder-app']).toMatchObject({
      status: 'problem',
      fix: 'Run `agent-drive mount`; it installs the signed app.',
    });
    expect(report.ok).toBe(false);
    await expect(access(join(mac.home, 'Applications', 'Agent Drive.app'))).rejects.toThrow();
    expect(mac.fetch.mock.calls.filter(([url]) => /github/u.test(String(url)))).toEqual([]);
    expect(mac.ran().filter((line) => /ditto| -e /u.test(line))).toEqual([]);
  });

  it.each([
    ['relative/AgentDriveFinder', 'problem'],
    ['/nowhere/AgentDriveFinder', 'problem'],
    ['APP_HELPER', 'ok'],
  ])('checks AGENT_DRIVE_FINDER_HELPER=%s', async (value, status) => {
    const mac = await world();
    mac.deps.env.AGENT_DRIVE_FINDER_HELPER =
      value === 'APP_HELPER'
        ? join(mac.home, 'Applications', 'Agent Drive.app', 'Contents', 'MacOS', 'AgentDriveFinder')
        : value;
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['finder-app']!.status).toBe(status);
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

  it('names the copy macOS runs on a healthy Mac', async () => {
    const mac = await world();
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['finder-extension']).toMatchObject({
      status: 'ok',
      detail:
        'The Finder extension is on (Agent Drive for Finder 0.4.0 at ~/Applications/Agent Drive.app).',
    });
  });

  it('reports when macOS runs an older copy, and switches Finder to the installed app', async () => {
    const checked = await world({ elected: 'system' });
    const report = await runDoctor(checked.deps, { fix: false });
    expect(byId(report)['finder-extension']).toMatchObject({
      status: 'problem',
      detail: `Finder runs Agent Drive for Finder 0.3.1 at ${join(checked.deps.finder!.systemApplications, 'Agent Drive.app')}, not the installed 0.4.0 at ~/Applications/Agent Drive.app.`,
      fix: 'Run `agent-drive doctor` to switch it.',
    });
    expect(checked.ran().filter((line) => / -[ar] /u.test(line))).toEqual([]);

    const mac = await world({ elected: 'system' });
    const after = await runDoctor(mac.deps, { fix: true });
    expect(byId(after)['finder-extension']).toMatchObject({
      status: 'fixed',
      detail: 'Switched Finder to Agent Drive for Finder 0.4.0 at ~/Applications/Agent Drive.app.',
    });
    expect(mac.registered().map(({ path }) => path)).toEqual([mac.appexIn('home/Applications')]);
    expect(mac.ran()).toContain(`/usr/bin/pluginkit -r ${mac.appexIn('Applications')}`);
    expect(mac.ran().filter((line) => / -e /u.test(line))).toEqual([]);
    // The app stays on disk; only its registration changed.
    await access(join(mac.deps.finder!.systemApplications, 'Agent Drive.app'));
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
    // The advice is a manual path that works with the import's refusal: copy the config, drop
    // this drive's driveKeys entry, then import the console recovery file.
    expect(byId(report)['drive-key']!.fix).toContain(mac.deps.configPath);
    expect(byId(report)['drive-key']!.fix).toContain('"driveKeys"');
    expect(byId(report)['drive-key']!.fix).toContain('agent-drive credentials import --from FILE');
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

  it('tests the newest live file, not the oldest event', async () => {
    const mac = await world({ files: [{ key: generateDriveKey() }, { key: KEY }] });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['drive-key']).toMatchObject({ status: 'problem' });
    expect(byId(report)['drive-key']!.detail).toContain('cannot open');
  });

  it.each([
    ['the listing is refused', { listStatus: 403 }],
    ['the file key envelope is unreadable', { files: [{ wrappedKey: 'garbage' }] }],
  ])('fails the drive-key check when %s', async (_, w) => {
    const mac = await world(w);
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['drive-key']).toMatchObject({ status: 'problem' });
    expect(report.ok).toBe(false);
  });

  it('needs read access before calling the API key good', async () => {
    const mac = await world({ scopes: ['write'], job: 'stopped' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']).toMatchObject({ status: 'problem' });
    expect(byId(report)['api-key']!.detail).toContain('read');
    expect(mac.ran().filter((line) => /bootstrap|kickstart/u.test(line))).toEqual([]);
  });

  it('does not restart a job that uses another API or credentials from the environment', async () => {
    const other = await world({ job: 'stopped', jobApi: 'https://other.test/api' });
    const report = await runDoctor(other.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
    expect(other.ran().filter((line) => /bootstrap|kickstart/u.test(line))).toEqual([]);

    const env = await world({ job: 'stopped' });
    env.deps.env.AGENT_DRIVE_API_KEY = 'adk_from_environment';
    const after = await runDoctor(env.deps, { fix: true });
    expect(byId(after)['background-mount']).toMatchObject({ status: 'problem' });
    expect(env.ran().filter((line) => /bootstrap|kickstart/u.test(line))).toEqual([]);
  });

  it('waits for the restarted run, not the previous run, before calling it fixed', async () => {
    const mac = await world({ job: 'stopped', restartSilent: true });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
  });

  it('leaves a loaded job alone when it runs something other than its plist', async () => {
    const stopped = await world({ job: 'stopped', loaded: true, loadedDiffers: true });
    const report = await runDoctor(stopped.deps, { fix: true });
    expect(byId(report)['background-mount']!.detail).toContain('different program');
    expect(stopped.ran().filter((line) => /bootout|bootstrap|kickstart/u.test(line))).toEqual([]);

    const stale = await world({ job: 'stale', loaded: true, loadedDiffers: true });
    const after = await runDoctor(stale.deps, { fix: true });
    expect(byId(after)['background-mount']!.status).toBe('problem');
    await access(stale.paths.plist);
    expect(stale.ran().filter((line) => /bootout/u.test(line))).toEqual([]);
  });

  it('removes a stale job only when its program is really missing', async () => {
    const mac = await world({ job: 'stale', programError: 'EACCES' });
    mac.deps.statPath = async (path) => {
      throw Object.assign(new Error('denied'), {
        code: path === process.execPath ? 'EACCES' : 'ENOENT',
      });
    };
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
    await access(mac.paths.plist);
  });

  it('keeps a plist that was replaced while the stale job stopped', async () => {
    const mac = await world({ job: 'stale', loaded: true, replaceOnStop: true });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']).toMatchObject({ status: 'problem' });
    expect(byId(report)['background-mount']!.detail).toContain('changed');
    await access(mac.paths.plist);
  });

  it('never prints secrets from the mount log', async () => {
    const token = `adk_${'0123456789abcdef'.repeat(4)}`;
    const mac = await world({
      job: 'stopped',
      logLine: `upload failed: Bearer ${token} https://s.test/s/abc?sig=SECRETSIG#k=SECRETKEY ${'Q'.repeat(43)}`,
      whoami: () => new Response('{"error":{"code":"unauthorized"}}', { status: 401 }),
    });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['background-mount']!.detail).toContain('upload failed');
    expectNoSecrets(report, token, 'SECRETSIG', 'SECRETKEY', 'Q'.repeat(43));
  });

  it('reports a mount folder that does not answer and marks the run as stalled', async () => {
    const mac = await world({ job: 'mounted', probe: 'timeout' });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['mount-folder']).toMatchObject({ status: 'problem' });
    expect(report.stalled).toBe(true);
  });

  it.each([
    ['an HTML 401 from another service', new Response('<html>', { status: 401 }), 'did not answer'],
    [
      'Agent Drive rate limiting',
      new Response('{"error":{"code":"rate_limited","message":"Slow down."}}', { status: 429 }),
      'too many requests',
    ],
  ])('tells %s apart from a revoked key', async (_, response, words) => {
    const mac = await world({ whoami: () => response });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']!.detail).toContain(words);
    expect(byId(report)['api-key']!.detail).not.toContain('revoked');
  });

  it('says the saved key belongs to another API instead of "no key saved"', async () => {
    const mac = await world({
      apiKey: false,
      saved: { apiUrl: 'https://saved.test/api', apiKey: API_KEY },
    });
    mac.deps.requestedApiUrl = 'https://x.test/api';
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']!.detail).toContain('https://saved.test');
    expectNoSecrets(report);
  });

  it('keeps the report shape when whoami returns malformed drive IDs', async () => {
    const mac = await world({
      whoami: () =>
        new Response(
          JSON.stringify({
            accountId: 'a',
            agentId: 'b',
            keyId: 'c',
            scopes: ['read'],
            driveIds: [7],
          }),
          { status: 200 },
        ),
    });
    const report = await runDoctor(mac.deps, { fix: true });
    expect(byId(report)['api-key']!.status).toBe('problem');
    expect(byId(report)['drive-key']).toBeDefined();
  });

  it.each([
    ['?', 0],
    ['=', 0],
    ['+', 1],
  ] as const)(
    'does not call the extension on for pluginkit state %s (exit %s)',
    async (state, code) => {
      const mac = await world({ extension: state, pluginkitCode: code });
      const report = await runDoctor(mac.deps, { fix: true });
      expect(byId(report)['finder-extension']!.status).toBe('problem');
      expect(mac.ran().filter((line) => / -e /u.test(line))).toEqual([]);
    },
  );

  it('finds fusermount where the Linux helper looks for it', async () => {
    const fixed = await world({
      platform: 'linux',
      linux: { fusermount: false, present: ['/bin/fusermount'] },
    });
    expect(byId(await runDoctor(fixed.deps, { fix: true }))['fusermount']!.status).toBe('ok');

    const override = await world({ platform: 'linux' });
    override.deps.env.FUSERMOUNT_PATH = '/opt/fuse/fusermount3';
    const report = await runDoctor(override.deps, { fix: true });
    expect(byId(report)['fusermount']!.status).toBe('problem');
    expect(byId(report)['fusermount']!.detail).toContain('FUSERMOUNT_PATH');
  });

  it('runs only the account checks on other platforms', async () => {
    const other = await world({ platform: 'win32' });
    const report = await runDoctor(other.deps, { fix: true });
    expect(report.checks.map((check) => check.id)).toEqual(['config', 'api-key', 'drive-key']);
    expect(other.exec).not.toHaveBeenCalled();
  });
});
