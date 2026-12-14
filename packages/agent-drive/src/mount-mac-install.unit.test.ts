import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FINDER_APP_RELEASE,
  parseExtensionListing,
  MIN_SAFE_FINDER_VERSION,
  compareAppVersions,
  ensureFinderHelper,
  ensureLatestFinderApp,
  revealInFinder,
  type ExecResult,
  type FinderSetupDeps,
} from './mount-mac-install.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const ZIP = Buffer.from('synthetic finder zip');
const ZIP_SHA = createHash('sha256').update(ZIP).digest('hex');
const DEVELOPER_ID_LEAF = 'certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
const ASSET_URL = 'https://release-assets.githubusercontent.com/synthetic/finder.zip';

async function makeApp(
  applications: string,
  helperSource = '#!/bin/sh\nexit 0\n',
  version: string = FINDER_APP_RELEASE.version,
) {
  const app = join(applications, 'Agent Drive.app');
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(join(app, 'Contents', 'PlugIns', 'AgentDriveFileProvider.appex'), {
    recursive: true,
  });
  const helper = join(app, 'Contents', 'MacOS', 'AgentDriveFinder');
  await writeFile(helper, helperSource, { mode: 0o700 });
  await chmod(helper, 0o700);
  // The fake plutil returns this file's text as CFBundleShortVersionString.
  await writeFile(join(app, 'Contents', 'Info.plist'), version);
  return app;
}

type Fake = {
  signedTeam?: string;
  /** App bundle paths (real paths) whose signature does not verify. */
  unsigned?: string[];
  /** App bundle paths (real paths) signed by the team with a development certificate. */
  devSigned?: string[];
  /** Gatekeeper result for the downloaded (staged) app. */
  spctlCode?: number;
  spctlSource?: string;
  pluginkitAddCode?: number;
  /** macOS ignores every `pluginkit -a`. */
  ignoreAdd?: boolean;
  /**
   * The real trap: macOS ignores `pluginkit -a` for an app LaunchServices has not registered
   * (`lsregister -f`) and while another copy of the extension is registered.
   */
  trap?: boolean;
  /** First column of `pluginkit -m` for newly registered copies: the user's election. */
  marker?: string;
  sha256?: string;
  helperSource?: string;
  fetch?: FinderSetupDeps['fetch'];
  /** Version pinned in the (fake) release; defaults to the real pinned version. */
  pinned?: string;
  /** Version inside the downloaded zip; defaults to the pinned version. */
  downloaded?: string;
};

type Registered = { path: string; version: string; marker: string };

/**
 * `pluginkit -m` in the real format (captured on macOS 15). Without -D only the copy macOS
 * elects (here the highest version, first registered on ties); with -v the uuid, date and path.
 */
function listing(registry: Registered[], args: string[]) {
  const all = args.includes('-D');
  const shown = all
    ? registry
    : registry
        .reduce<
          Registered[]
        >((best, next) => (!best[0] || compareAppVersions(next.version, best[0].version) > 0 ? [next] : best), [])
        .slice(0, 1);
  if (shown.length === 0) return '';
  const lines = shown.map(
    ({ path, version, marker }) =>
      `${marker}    xyz.agentdrive.finder.fileprovider(${version})${
        args.includes('-v')
          ? `\tA7142A46-B9A5-46FA-8CEB-86F745113E3D\t2026-12-14 13:27:37 +0000\t${path}`
          : ''
      }`,
  );
  return `${lines.join('\n')}\n (${shown.length} plug-in${shown.length === 1 ? '' : 's'})\n`;
}

const appexOf = (app: string) => join(app, 'Contents', 'PlugIns', 'AgentDriveFileProvider.appex');
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/** Synthetic Mac: temp home, fake network and fake system tools. */
async function fakeMac(fake: Fake = {}) {
  const registry: Registered[] = [];
  const lsregistered = new Set<string>();
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-finder-setup-'));
  directories.push(root);
  const home = join(root, 'home');
  const systemApplications = join(root, 'Applications');
  await mkdir(home);
  await mkdir(systemApplications);
  const exec = vi.fn(async (file: string, args: string[]): Promise<ExecResult> => {
    if (file === '/usr/bin/ditto') {
      await makeApp(args[3]!, fake.helperSource, fake.downloaded ?? fake.pinned);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/plutil')
      return await readFile(args.at(-1)!, 'utf8').then(
        (stdout) => ({ code: 0, stdout: `${stdout}\n`, stderr: '' }),
        () => ({ code: 1, stdout: '', stderr: 'file does not exist' }),
      );
    if (file === '/usr/bin/codesign') {
      const signedBy = `certificate leaf[subject.OU] = "${fake.signedTeam ?? FINDER_APP_RELEASE.teamId}"`;
      const target = args.at(-1)!;
      const unsigned = (fake.unsigned ?? []).some((app) => target.startsWith(app));
      const dev = (fake.devSigned ?? []).some((app) => target.startsWith(app));
      // A development certificate lacks the Developer ID Application marker.
      const ok =
        !unsigned &&
        args.some((arg) => arg.includes(signedBy)) &&
        !(dev && args.some((arg) => arg.includes(DEVELOPER_ID_LEAF)));
      return { code: ok ? 0 : 3, stdout: '', stderr: '' };
    }
    if (file === '/usr/sbin/spctl') {
      const target = args.at(-1)!;
      if ((fake.devSigned ?? []).some((app) => target.startsWith(app)))
        return { code: 3, stdout: '', stderr: `${target}: rejected\n` };
      const staged = target.includes('/Library/Caches/');
      return {
        code: staged ? (fake.spctlCode ?? 0) : 0,
        stdout: '',
        stderr: `${target}: accepted\nsource=${(staged && fake.spctlSource) || 'Notarized Developer ID'}\n`,
      };
    }
    if (file === '/usr/bin/pluginkit' && args[0] === '-a') {
      if (fake.pluginkitAddCode) return { code: fake.pluginkitAddCode, stdout: '', stderr: '' };
      const path = args[1]!;
      const version = await readFile(join(path, '..', '..', 'Info.plist'), 'utf8');
      const ignored =
        fake.ignoreAdd ||
        (fake.trap &&
          (!lsregistered.has(join(path, '..', '..', '..')) ||
            registry.some((entry) => entry.path !== path)));
      const known = registry.find((entry) => entry.path === path);
      if (ignored) return { code: 0, stdout: '', stderr: '' };
      if (known) known.version = version;
      else registry.push({ path, version, marker: fake.marker ?? ' ' });
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === LSREGISTER) {
      lsregistered.add(args[1]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/pluginkit' && args[0] === '-r') {
      const index = registry.findIndex((entry) => entry.path === args[1]);
      if (index >= 0) registry.splice(index, 1);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/pluginkit' && args[0] === '-m')
      return { code: 0, stdout: listing(registry, args), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const fetch = vi.fn(
    fake.fetch ??
      (async (url: URL | RequestInfo) =>
        String(url) === FINDER_APP_RELEASE.url
          ? new Response(null, { status: 302, headers: { location: ASSET_URL } })
          : new Response(ZIP, { status: 200 })),
  );
  const progress = vi.fn();
  const deps: FinderSetupDeps = {
    fetch: fetch as unknown as FinderSetupDeps['fetch'],
    exec,
    home,
    systemApplications,
    progress,
    release: {
      ...FINDER_APP_RELEASE,
      version: fake.pinned ?? FINDER_APP_RELEASE.version,
      sha256: fake.sha256 ?? ZIP_SHA,
    },
  };
  /** Registers an app's extension as if an earlier install had (by its real path). */
  const register = async (app: string, marker = ' ') =>
    registry.push({
      path: appexOf(await realpath(app)),
      version: await readFile(join(app, 'Contents', 'Info.plist'), 'utf8'),
      marker,
    });
  return { deps, exec, fetch, progress, home, systemApplications, registry, register };
}

const enabledAny = (exec: { mock: { calls: [string, string[]][] } }) =>
  exec.mock.calls.some(([file, args]) => file === '/usr/bin/pluginkit' && args[0] === '-e');

async function assertNothingInstalled(home: string) {
  await expect(access(join(home, 'Applications', 'Agent Drive.app'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  const caches = await readdir(join(home, 'Library', 'Caches')).catch(() => []);
  expect(caches.filter((name) => name.startsWith('agent-drive-finder-'))).toEqual([]);
}

describe('Finder app self-setup', () => {
  it('downloads, verifies and installs the pinned app into ~/Applications, then registers it', async () => {
    const mac = await fakeMac();
    const helper = await ensureFinderHelper(mac.deps);

    expect(helper).toBe(
      join(
        await realpath(mac.home),
        'Applications',
        'Agent Drive.app',
        'Contents',
        'MacOS',
        'AgentDriveFinder',
      ),
    );
    await access(helper);
    expect(mac.progress).toHaveBeenCalledExactlyOnceWith(
      'Installing Agent Drive for Finder (one time)…',
    );
    const tools = mac.exec.mock.calls.map(([file, args]) => [file, args[0]]);
    expect(tools).toEqual([
      ['/usr/bin/ditto', '-x'],
      ['/usr/bin/codesign', '--verify'],
      ['/usr/bin/codesign', '--verify'],
      ['/usr/sbin/spctl', '--assess'],
      ['/usr/bin/plutil', '-extract'],
      ['/usr/bin/codesign', '--verify'],
      ['/usr/bin/codesign', '--verify'],
      ['/usr/sbin/spctl', '--assess'],
      ['/usr/bin/plutil', '-extract'],
      [LSREGISTER, '-f'],
      ['/usr/bin/pluginkit', '-a'],
      [LSREGISTER, '-f'],
      ['/usr/bin/pluginkit', '-m'],
      ['/usr/bin/pluginkit', '-a'],
      ['/usr/bin/pluginkit', '-m'],
      ['/usr/bin/pluginkit', '-m'],
      ['/usr/bin/pluginkit', '-e'],
    ]);
    // Installed and downloaded apps need a Developer ID Application signature.
    const requirement = mac.exec.mock.calls.find(([file]) => file === '/usr/bin/codesign')![1];
    expect(requirement.some((arg) => arg.includes(DEVELOPER_ID_LEAF))).toBe(true);
    expect(mac.exec.mock.calls.at(-1)).toEqual([
      '/usr/bin/pluginkit',
      ['-e', 'use', '-i', 'xyz.agentdrive.finder.fileprovider'],
    ]);
    const caches = await readdir(join(mac.home, 'Library', 'Caches'));
    expect(caches.filter((name) => name.startsWith('agent-drive-finder-'))).toEqual([]);
  });

  it('reveals the mount with Finder itself, never the default handler', async () => {
    const mac = await fakeMac();
    await revealInFinder('/synthetic/mount', mac.deps);
    expect(mac.exec).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', [
      '-a',
      'Finder',
      '/synthetic/mount',
    ]);
  });

  it('pins the real release values', () => {
    expect(FINDER_APP_RELEASE.url).toMatch(/^https:\/\/github\.com\//u);
    expect(FINDER_APP_RELEASE.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(FINDER_APP_RELEASE.teamId).toMatch(/^[A-Z0-9]{10}$/u);
  });

  it('uses an app already in /Applications without downloading', async () => {
    const mac = await fakeMac();
    await makeApp(mac.systemApplications);
    const helper = await ensureFinderHelper(mac.deps);
    expect(helper.startsWith(await realpath(mac.systemApplications))).toBe(true);
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.progress).not.toHaveBeenCalled();
    // Verified before use, found unregistered, then registered; never re-enabled on later mounts.
    expect(mac.exec.mock.calls.map(([file, args]) => [file, args[0]])).toEqual([
      ['/usr/bin/codesign', '--verify'],
      ['/usr/bin/codesign', '--verify'],
      ['/usr/sbin/spctl', '--assess'],
      ['/usr/bin/plutil', '-extract'],
      ['/usr/bin/pluginkit', '-m'],
      [LSREGISTER, '-f'],
      ['/usr/bin/pluginkit', '-m'],
      ['/usr/bin/pluginkit', '-a'],
      ['/usr/bin/pluginkit', '-m'],
    ]);
  });

  it('does not use an unverified app in /Applications and installs a verified copy instead', async () => {
    const mac = await fakeMac();
    const foreign = await makeApp(mac.systemApplications);
    const helper = await ensureFinderHelper({
      ...mac.deps,
      exec: async (file, args) =>
        file === '/usr/bin/codesign' && args.at(-1)!.startsWith(await realpath(foreign))
          ? { code: 3, stdout: '', stderr: '' }
          : mac.exec(file, args),
    });
    expect(helper.startsWith(join(await realpath(mac.home), 'Applications'))).toBe(true);
    expect(mac.fetch).toHaveBeenCalled();
    await access(join(foreign, 'Contents', 'MacOS', 'AgentDriveFinder'));
  });

  it('refuses an unverified app in ~/Applications without touching it', async () => {
    const mac = await fakeMac();
    const app = await makeApp(join(mac.home, 'Applications'));
    mac.deps.exec = async (file, args) =>
      file === '/usr/bin/codesign'
        ? { code: 3, stdout: '', stderr: '' }
        : { code: 0, stdout: '', stderr: '' };
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(
      /^~\/Applications\/Agent Drive\.app failed signature verification; remove it or set AGENT_DRIVE_FINDER_HELPER to use your own build\.$/u,
    );
    expect(mac.fetch).not.toHaveBeenCalled();
    await access(join(app, 'Contents', 'MacOS', 'AgentDriveFinder'));
  });

  it('verifies a symlinked bundle at its real path', async () => {
    const mac = await fakeMac();
    const elsewhere = await makeApp(join(mac.home, 'elsewhere'));
    await mkdir(join(mac.home, 'Applications'));
    await symlink(elsewhere, join(mac.home, 'Applications', 'Agent Drive.app'));
    const real = await realpath(elsewhere);
    const helper = await ensureFinderHelper(mac.deps);
    expect(helper).toBe(join(real, 'Contents', 'MacOS', 'AgentDriveFinder'));
    const verified = mac.exec.mock.calls.filter(
      ([file]) => file !== '/usr/bin/pluginkit' && file !== LSREGISTER,
    );
    expect(verified.map(([, args]) => args.at(-1)!.startsWith(real))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it('fails closed, and enables nothing, when macOS does not register the extension', async () => {
    const mac = await fakeMac({ pluginkitAddCode: 1 });
    await expect(ensureFinderHelper(mac.deps)).rejects.toMatchObject({
      permanent: true,
      message: expect.stringMatching(
        /^macOS has not registered the Agent Drive Finder extension in .*; restart the Mac and run `agent-drive mount` again\.$/u,
      ),
    });
    expect(enabledAny(mac.exec)).toBe(false);
  });

  it('keeps a turned-off extension off after a fresh install', async () => {
    const mac = await fakeMac({ marker: '-' });
    await ensureFinderHelper(mac.deps);
    expect(mac.exec.mock.calls.filter(([, args]) => args[0] === '-e')).toEqual([]);
  });

  it('installs and enables nothing once the mount is cancelled during download', async () => {
    const controller = new AbortController();
    const mac = await fakeMac({
      fetch: async (url) => {
        if (String(url) === FINDER_APP_RELEASE.url)
          return new Response(null, { status: 302, headers: { location: ASSET_URL } });
        controller.abort('SIGINT');
        return new Response(ZIP);
      },
    });
    await expect(ensureFinderHelper(mac.deps, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(mac.exec.mock.calls.some(([file]) => file === '/usr/bin/pluginkit')).toBe(false);
    await assertNothingInstalled(mac.home);
  });

  it('passes the cancellation signal to the download', async () => {
    const controller = new AbortController();
    const mac = await fakeMac({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
          controller.abort('SIGTERM');
        }),
    });
    await expect(ensureFinderHelper(mac.deps, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await assertNothingInstalled(mac.home);
  });

  it('rejects an app that Gatekeeper accepts without notarization', async () => {
    const mac = await fakeMac({ spctlSource: 'Developer ID' });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/not notarized by Apple/u);
    await assertNothingInstalled(mac.home);
  });

  it('uses an app already in ~/Applications without downloading', async () => {
    const mac = await fakeMac();
    await makeApp(join(mac.home, 'Applications'));
    await ensureFinderHelper(mac.deps);
    expect(mac.fetch).not.toHaveBeenCalled();
  });

  it('refuses an incomplete installed app instead of overwriting it', async () => {
    const mac = await fakeMac();
    await mkdir(join(mac.home, 'Applications', 'Agent Drive.app'), { recursive: true });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(
      /~\/Applications\/Agent Drive\.app failed signature verification/u,
    );
    expect(mac.fetch).not.toHaveBeenCalled();
  });

  it('rejects a download whose checksum does not match', async () => {
    const mac = await fakeMac({ sha256: '0'.repeat(64) });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/pinned checksum/u);
    expect(mac.exec).not.toHaveBeenCalled();
    await assertNothingInstalled(mac.home);
  });

  it('rejects an app signed by another team', async () => {
    const mac = await fakeMac({ signedTeam: 'AAAAAAAAAA' });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/not signed by Agent Drive/u);
    await assertNothingInstalled(mac.home);
  });

  it('rejects an app Gatekeeper does not accept', async () => {
    const mac = await fakeMac({ spctlCode: 3 });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/Gatekeeper rejected/u);
    await assertNothingInstalled(mac.home);
  });

  it.each([
    ['a foreign host', 'https://evil.example/finder.zip'],
    ['plain HTTP', 'http://release-assets.githubusercontent.com/finder.zip'],
    ['a lookalike host', 'https://githubusercontent.com.evil.example/finder.zip'],
  ])('rejects a redirect to %s', async (_label, location) => {
    const mac = await fakeMac({
      fetch: async () => new Response(null, { status: 302, headers: { location } }),
    });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/unexpected host/u);
    expect(mac.fetch).toHaveBeenCalledOnce();
    await assertNothingInstalled(mac.home);
  });

  it('rejects an oversized download by declared length', async () => {
    const mac = await fakeMac({
      fetch: async () =>
        new Response('x', { headers: { 'content-length': String(101 * 1024 * 1024) } }),
    });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/larger than expected/u);
    await assertNothingInstalled(mac.home);
  });

  it('rejects an oversized streamed download', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const mac = await fakeMac({
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              sent += 1;
              if (sent > 101) controller.close();
              else controller.enqueue(chunk);
            },
          }),
        ),
    });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(/larger than expected/u);
    expect(sent).toBeLessThanOrEqual(102);
    await assertNothingInstalled(mac.home);
  });

  it('fails closed with one sentence when offline', async () => {
    const mac = await fakeMac({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(
      /^Could not download Agent Drive for Finder; check your internet connection and run `agent-drive mount` again\.$/u,
    );
    await assertNothingInstalled(mac.home);
  });
});

describe('Finder app upgrades', () => {
  const OLD = '0.3.1';
  const NEW = '0.4.0';
  const userApps = (home: string) => join(home, 'Applications');
  const versionOf = (app: string) => readFile(join(app, 'Contents', 'Info.plist'), 'utf8');
  const enabled = (exec: { mock: { calls: [string, string[]][] } }) =>
    exec.mock.calls.some(([file, args]) => file === '/usr/bin/pluginkit' && args[0] === '-e');

  it('compares x.y.z versions numerically and treats garbage as older', () => {
    expect(compareAppVersions('0.3.1', '0.3.10')).toBeLessThan(0);
    expect(compareAppVersions('0.3.10', '0.4.0')).toBeLessThan(0);
    expect(compareAppVersions('0.4.0', '0.3.99')).toBeGreaterThan(0);
    expect(compareAppVersions('0.4', '0.4.0')).toBe(0);
    expect(compareAppVersions(' 1.2.3\n', '1.2.3')).toBe(0);
    for (const garbage of [undefined, '', 'garbage', '1.0.0-beta', '1', '1.2.3.4', 'v1.2.3'])
      expect(compareAppVersions(garbage, '0.0.1')).toBeLessThan(0);
    expect(compareAppVersions(FINDER_APP_RELEASE.version, FINDER_APP_RELEASE.version)).toBe(0);
    expect(compareAppVersions(undefined, FINDER_APP_RELEASE.version)).toBeLessThan(0);
  });

  it.each([NEW, '0.5.0'])('downloads nothing when the installed app is %s', async (installed) => {
    const mac = await fakeMac({ pinned: NEW });
    await makeApp(userApps(mac.home), undefined, installed);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: installed, installed: false });
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.progress).not.toHaveBeenCalled();
    expect(enabled(mac.exec)).toBe(false);
  });

  it('replaces an older verified app in ~/Applications, removes the backup and keeps the enable choice', async () => {
    const mac = await fakeMac({ pinned: NEW, trap: true });
    const app = await makeApp(userApps(mac.home), undefined, OLD);
    await mac.register(app, '-');
    const real = await realpath(app);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toEqual({
      app: real,
      helper: join(real, 'Contents', 'MacOS', 'AgentDriveFinder'),
      version: NEW,
      installed: true,
    });
    expect(await versionOf(app)).toBe(NEW);
    expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
    expect(mac.progress.mock.calls).toEqual([
      [`Updating Agent Drive for Finder from ${OLD} to ${NEW}…`],
    ]);
    // The new bundle is registered again at the same path, but an upgrade never turns the
    // extension back on.
    expect(mac.exec.mock.calls.filter(([file]) => file === LSREGISTER).at(-1)).toEqual([
      LSREGISTER,
      ['-f', real],
    ]);
    expect(mac.exec.mock.calls.filter(([, args]) => args[0] === '-a').at(-1)).toEqual([
      '/usr/bin/pluginkit',
      ['-a', appexOf(real)],
    ]);
    expect(mac.registry).toEqual([{ path: appexOf(real), version: NEW, marker: '-' }]);
    expect(enabled(mac.exec)).toBe(false);
  });

  it('leaves an older app in /Applications untouched and prefers the new ~/Applications copy', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const system = await makeApp(mac.systemApplications, undefined, OLD);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found.app).toBe(await realpath(join(userApps(mac.home), 'Agent Drive.app')));
    expect(await versionOf(system)).toBe(OLD);
    expect(mac.progress.mock.calls.at(-1)).toEqual([
      `Updating Agent Drive for Finder from ${OLD} to ${NEW}…`,
    ]);
    // Next mount: the new copy wins and nothing is downloaded again.
    mac.fetch.mockClear();
    const again = await ensureLatestFinderApp(mac.deps);
    expect(again).toMatchObject({ app: found.app, version: NEW, installed: false });
    expect(mac.fetch).not.toHaveBeenCalled();
  });

  it('picks the highest verified version and never counts an unverified one', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const foreign = await makeApp(mac.systemApplications, undefined, '9.0.0');
    await makeApp(userApps(mac.home), undefined, '0.5.0');
    mac.deps.exec = async (file, args) =>
      file === '/usr/bin/codesign' && args.at(-1)!.startsWith(await realpath(foreign))
        ? { code: 3, stdout: '', stderr: '' }
        : mac.exec(file, args);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: '0.5.0', installed: false });
    expect(found.app.startsWith(await realpath(userApps(mac.home)))).toBe(true);
    expect(mac.fetch).not.toHaveBeenCalled();
  });

  it('never lets a same-team development build outrank the released app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-drive-dev-build-'));
    directories.push(root);
    const devApp = await realpath(await makeApp(join(root, 'dev'), undefined, '0.9.0'));
    const mac = await fakeMac({ pinned: NEW, devSigned: [devApp] });
    await makeApp(mac.systemApplications, undefined, NEW);
    await mkdir(userApps(mac.home));
    await symlink(devApp, join(userApps(mac.home), 'Agent Drive.app'));
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: NEW, installed: false });
    expect(found.app.startsWith(await realpath(mac.systemApplications))).toBe(true);
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(await versionOf(devApp)).toBe('0.9.0');
  });

  it('installs the pinned app when the only installed copy is unverified, whatever its version', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const foreign = await makeApp(mac.systemApplications, undefined, '9.0.0');
    mac.deps.exec = async (file, args) =>
      file === '/usr/bin/codesign' && args.at(-1)!.startsWith(await realpath(foreign))
        ? { code: 3, stdout: '', stderr: '' }
        : mac.exec(file, args);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: NEW, installed: true });
    expect(await versionOf(foreign)).toBe('9.0.0');
  });

  it('prefers a higher verified app in /Applications over ~/Applications', async () => {
    const mac = await fakeMac({ pinned: NEW });
    await makeApp(mac.systemApplications, undefined, '0.5.0');
    await makeApp(userApps(mac.home), undefined, NEW);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found.app.startsWith(await realpath(mac.systemApplications))).toBe(true);
  });

  it('never replaces /Applications through a symlinked ~/Applications', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const system = await makeApp(mac.systemApplications, undefined, OLD);
    await symlink(mac.systemApplications, userApps(mac.home));
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ app: await realpath(system), version: OLD, installed: false });
    expect(await versionOf(system)).toBe(OLD);
    expect(await readdir(mac.systemApplications)).toEqual(['Agent Drive.app']);
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.progress.mock.calls).toEqual([
      [
        `Using Agent Drive for Finder ${OLD}; the update to ${NEW} could not be installed because ~/Applications/Agent Drive.app is the copy in ${mac.systemApplications}.`,
      ],
    ]);
  });

  it('never replaces an app whose version cannot be read', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await makeApp(userApps(mac.home), undefined, 'garbage');
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ app: await realpath(app), version: undefined });
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(await versionOf(app)).toBe('garbage');
  });

  it('does not replace an app that changed during the download', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-drive-race-'));
    directories.push(root);
    let home = '';
    const mac = await fakeMac({
      pinned: NEW,
      fetch: async () => {
        // Another installer swaps in a newer signed app while this one downloads.
        await rename(join(userApps(home), 'Agent Drive.app'), join(root, 'Agent Drive.app'));
        await makeApp(userApps(home), undefined, '0.5.0');
        return new Response(ZIP);
      },
    });
    home = mac.home;
    await makeApp(userApps(mac.home), undefined, OLD);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: '0.5.0', installed: false });
    expect(await versionOf(join(userApps(mac.home), 'Agent Drive.app'))).toBe('0.5.0');
    expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
    expect(mac.progress.mock.calls.at(-1)).toEqual([
      `Using Agent Drive for Finder ${OLD}; the update to ${NEW} could not be installed.`,
    ]);
  });

  it('rolls back to the old app when the new one fails verification after the swap', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await makeApp(userApps(mac.home), undefined, OLD);
    let downloaded = false;
    let failed = false;
    mac.deps.exec = async (file, args) => {
      if (file === '/usr/bin/ditto') downloaded = true;
      if (
        downloaded &&
        !failed &&
        file === '/usr/bin/codesign' &&
        args.at(-1)!.includes('/home/Applications/')
      ) {
        failed = true;
        return { code: 3, stdout: '', stderr: '' };
      }
      return mac.exec(file, args);
    };
    const found = await ensureLatestFinderApp(mac.deps);
    expect(failed).toBe(true);
    expect(found).toMatchObject({ version: OLD, installed: false });
    await access(found.helper);
    expect(await versionOf(app)).toBe(OLD);
    expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
    expect(mac.progress.mock.calls.at(-1)).toEqual([
      `Using Agent Drive for Finder ${OLD}; the update to ${NEW} failed verification and was not installed.`,
    ]);
    expect(enabled(mac.exec)).toBe(false);
  });

  it('keeps the old app when macOS does not register the new extension', async () => {
    const mac = await fakeMac({ pinned: NEW, pluginkitAddCode: 1 });
    const app = await makeApp(userApps(mac.home), undefined, OLD);
    await mac.register(app);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: OLD, installed: false });
    expect(await versionOf(app)).toBe(OLD);
    expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
    expect(mac.progress.mock.calls.at(-1)).toEqual([
      `Using Agent Drive for Finder ${OLD}; the update to ${NEW} could not be installed.`,
    ]);
  });

  it.each([
    [
      'offline',
      {
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      },
      'could not be downloaded',
    ],
    [
      'a checksum mismatch',
      { sha256: '0'.repeat(64) },
      'failed verification and was not installed',
    ],
    ['a Gatekeeper rejection', { spctlCode: 3 }, 'failed verification and was not installed'],
    [
      'a download of the wrong version',
      { downloaded: '0.3.9' },
      'failed verification and was not installed',
    ],
  ] as [string, Fake, string][])(
    'keeps using the older app after %s and the mount continues',
    async (_l, fake, reason) => {
      const mac = await fakeMac({ pinned: NEW, ...fake });
      const app = await makeApp(userApps(mac.home), undefined, OLD);
      const helper = await ensureFinderHelper(mac.deps);
      expect(helper).toBe(join(await realpath(app), 'Contents', 'MacOS', 'AgentDriveFinder'));
      expect(await versionOf(app)).toBe(OLD);
      expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
      expect(mac.progress.mock.calls.at(-1)).toEqual([
        `Using Agent Drive for Finder ${OLD}; the update to ${NEW} ${reason}.`,
      ]);
    },
  );

  it('fails closed when the update fails and the installed app is below the minimum safe version', async () => {
    expect(compareAppVersions('0.2.0', MIN_SAFE_FINDER_VERSION)).toBeLessThan(0);
    const mac = await fakeMac({
      pinned: NEW,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const app = await makeApp(userApps(mac.home), undefined, '0.2.0');
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(
      /^Agent Drive for Finder 0\.2\.0 is no longer supported, and the update to 0\.4\.0 could not be downloaded\.$/u,
    );
    expect(await versionOf(app)).toBe('0.2.0');
  });

  it('does not download inside the background job but uses a supported older app', async () => {
    const mac = await fakeMac({ pinned: NEW });
    await makeApp(userApps(mac.home), undefined, OLD);
    const found = await ensureLatestFinderApp(mac.deps, { upgrade: false });
    expect(found).toMatchObject({ version: OLD, installed: false });
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.progress).not.toHaveBeenCalled();
  });

  it('refuses an unsupported app inside the background job', async () => {
    const mac = await fakeMac({ pinned: NEW });
    await makeApp(userApps(mac.home), undefined, '0.2.0');
    await expect(ensureLatestFinderApp(mac.deps, { upgrade: false })).rejects.toThrow(
      /^Agent Drive for Finder 0\.2\.0 is no longer supported; run `agent-drive mount` in a terminal to update it\.$/u,
    );
    expect(mac.fetch).not.toHaveBeenCalled();
  });

  it('fails a first install whose download is not the pinned version', async () => {
    const mac = await fakeMac({ pinned: NEW, downloaded: '0.3.9' });
    await expect(ensureFinderHelper(mac.deps)).rejects.toThrow(
      `The downloaded Agent Drive.app is not version ${NEW}; nothing was installed.`,
    );
    await assertNothingInstalled(mac.home);
  });

  it('leaves the old app intact when the mount is cancelled mid-upgrade', async () => {
    const controller = new AbortController();
    const mac = await fakeMac({
      pinned: NEW,
      fetch: async () => {
        controller.abort('SIGINT');
        return new Response(ZIP);
      },
    });
    const app = await makeApp(userApps(mac.home), undefined, OLD);
    await expect(
      ensureLatestFinderApp(mac.deps, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await versionOf(app)).toBe(OLD);
    expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
    expect(mac.exec.mock.calls.some(([file]) => file === '/usr/bin/pluginkit')).toBe(false);
  });

  it('never reuses or removes a leftover backup folder', async () => {
    const mac = await fakeMac({ pinned: NEW });
    await makeApp(userApps(mac.home), undefined, OLD);
    const leftover = join(userApps(mac.home), '.agent-drive-finder-old-AAAAAA');
    await makeApp(leftover, undefined, '0.1.0');
    await ensureLatestFinderApp(mac.deps);
    expect(await versionOf(join(leftover, 'Agent Drive.app'))).toBe('0.1.0');
    expect((await readdir(userApps(mac.home))).sort()).toEqual([
      '.agent-drive-finder-old-AAAAAA',
      'Agent Drive.app',
    ]);
  });

  it('restores a verified backup left by an interrupted update before anything else', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const leftover = join(userApps(mac.home), '.agent-drive-finder-old-BBBBBB');
    await makeApp(leftover, undefined, NEW);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: NEW, installed: false });
    expect(await readdir(userApps(mac.home))).toEqual(['Agent Drive.app']);
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.progress.mock.calls).toEqual([
      [`Restored Agent Drive for Finder ${NEW} after an interrupted update.`],
    ]);
  });

  it('does not restore an unverified backup', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const leftover = join(userApps(mac.home), '.agent-drive-finder-old-CCCCCC');
    const bad = await makeApp(leftover, undefined, NEW);
    mac.deps.exec = async (file, args) =>
      file === '/usr/bin/codesign' && args.at(-1)!.startsWith(await realpath(bad))
        ? { code: 3, stdout: '', stderr: '' }
        : mac.exec(file, args);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ installed: true });
    await access(join(bad, 'Contents', 'MacOS', 'AgentDriveFinder'));
  });

  it('keeps a verified older app when ~/Applications holds an unverified copy', async () => {
    const mac = await fakeMac({ pinned: NEW });
    await makeApp(mac.systemApplications, undefined, OLD);
    const blocker = await makeApp(userApps(mac.home), undefined, OLD);
    mac.deps.exec = async (file, args) =>
      file === '/usr/bin/codesign' && args.at(-1)!.startsWith(await realpath(blocker))
        ? { code: 3, stdout: '', stderr: '' }
        : mac.exec(file, args);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found.app.startsWith(await realpath(mac.systemApplications))).toBe(true);
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.progress.mock.calls).toEqual([
      [
        `Using Agent Drive for Finder ${OLD}; the update to ${NEW} could not be installed because ~/Applications/Agent Drive.app failed signature verification.`,
      ],
    ]);
    await access(join(blocker, 'Contents', 'MacOS', 'AgentDriveFinder'));
  });
});

describe('Finder extension registration', () => {
  const OLD = '0.3.1';
  const NEW = '0.4.0';
  const userApps = (home: string) => join(home, 'Applications');
  const versionOf = (app: string) => readFile(join(app, 'Contents', 'Info.plist'), 'utf8');
  const ran = (exec: { mock: { calls: [string, string[]][] } }, verb: string) =>
    exec.mock.calls.filter(([file, args]) => file === '/usr/bin/pluginkit' && args[0] === verb);

  /** `pluginkit -m -D -v -i xyz.agentdrive.finder.fileprovider` captured on macOS 15.6. */
  const CAPTURED =
    '     xyz.agentdrive.finder.fileprovider(0.3.1)\tA7142A46-B9A5-46FA-8CEB-86F745113E3D\t2026-12-14 13:27:37 +0000\t/Applications/Agent Drive.app/Contents/PlugIns/AgentDriveFileProvider.appex\n (1 plug-in)\n';

  it('parses the real pluginkit listing', () => {
    expect(parseExtensionListing(CAPTURED)).toEqual([
      {
        path: '/Applications/Agent Drive.app/Contents/PlugIns/AgentDriveFileProvider.appex',
        version: '0.3.1',
        marker: ' ',
      },
    ]);
    expect(
      parseExtensionListing(
        `+    xyz.agentdrive.finder.fileprovider(0.4.0)\tU\tD\t/Users/x/Applications/Agent Drive.app/Contents/PlugIns/AgentDriveFileProvider.appex\n${CAPTURED}`,
      ).map(({ version, marker }) => [version, marker]),
    ).toEqual([
      ['0.4.0', '+'],
      ['0.3.1', ' '],
    ]);
    expect(parseExtensionListing('')).toEqual([]);
    expect(parseExtensionListing('     com.other(1.0)\tU\tD\t/x.appex\n')).toEqual([]);
  });

  it('switches Finder from a verified older copy in /Applications to the new copy in ~/Applications', async () => {
    const mac = await fakeMac({ pinned: NEW, trap: true });
    const system = await makeApp(mac.systemApplications, undefined, OLD);
    await mac.register(system);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: NEW, installed: true });
    expect(found.app).toBe(await realpath(join(userApps(mac.home), 'Agent Drive.app')));
    // macOS now runs the new extension; the old app stays on disk.
    expect(mac.registry.map(({ path, version }) => [path, version])).toEqual([
      [appexOf(found.app), NEW],
    ]);
    expect(await versionOf(system)).toBe(OLD);
    expect(mac.exec).toHaveBeenCalledWith(LSREGISTER, ['-f', found.app]);
    expect(ran(mac.exec, '-r')).toEqual([
      ['/usr/bin/pluginkit', ['-r', appexOf(await realpath(system))]],
    ]);
    expect(mac.progress.mock.calls.at(-1)).toEqual([
      `Switched Finder to Agent Drive for Finder ${NEW} (the older copy in ${await realpath(mac.systemApplications)} stays on disk but is no longer registered).`,
    ]);
    // The next mount changes nothing and stays quiet.
    mac.progress.mockClear();
    mac.exec.mockClear();
    await ensureLatestFinderApp(mac.deps);
    expect(ran(mac.exec, '-r')).toEqual([]);
    expect(ran(mac.exec, '-a')).toEqual([]);
    expect(mac.progress).not.toHaveBeenCalled();
  });

  /** Calls that change what macOS has registered. */
  const registrations = (exec: { mock: { calls: [string, string[]][] } }) =>
    exec.mock.calls.filter(
      ([file, args]) =>
        file === LSREGISTER || (file === '/usr/bin/pluginkit' && ['-a', '-r'].includes(args[0]!)),
    );

  it.each(['+', '-', ' '])(
    'registers nothing again when the selected copy is already the only one registered (marker %j)',
    async (marker) => {
      const mac = await fakeMac({ pinned: NEW });
      const app = await makeApp(userApps(mac.home), undefined, NEW);
      await mac.register(app, marker);
      const before = structuredClone(mac.registry);
      await ensureLatestFinderApp(mac.deps);
      expect(registrations(mac.exec)).toEqual([]);
      expect(ran(mac.exec, '-e')).toEqual([]);
      expect(mac.registry).toEqual(before);
      expect(mac.progress).not.toHaveBeenCalled();
    },
  );

  it('registers the selected copy when macOS has not registered it', async () => {
    const mac = await fakeMac({ pinned: NEW, trap: true });
    const app = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await ensureLatestFinderApp(mac.deps);
    expect(mac.exec).toHaveBeenCalledWith(LSREGISTER, ['-f', app]);
    expect(ran(mac.exec, '-a')).toEqual([['/usr/bin/pluginkit', ['-a', appexOf(app)]]]);
    expect(mac.registry.map(({ path, version }) => [path, version])).toEqual([[appexOf(app), NEW]]);
  });

  it('registers again when the registration at the same path lists another version', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await mac.register(app);
    mac.registry[0]!.version = OLD;
    await ensureLatestFinderApp(mac.deps);
    expect(mac.exec).toHaveBeenCalledWith(LSREGISTER, ['-f', app]);
    expect(ran(mac.exec, '-a')).toEqual([['/usr/bin/pluginkit', ['-a', appexOf(app)]]]);
    expect(mac.registry).toEqual([{ path: appexOf(app), version: NEW, marker: ' ' }]);
  });

  it('runs the full routine when another registered row cannot be parsed', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await mac.register(app, '+');
    mac.deps.exec = async (file, args) => {
      const result = await mac.exec(file, args);
      return file === '/usr/bin/pluginkit' && args.includes('-D')
        ? {
            ...result,
            stdout: `     xyz.agentdrive.finder.fileprovider(0.3.1)\tU\tD\t/tmp/a\tb/Agent Drive.app/Contents/PlugIns/AgentDriveFileProvider.appex\n${result.stdout}`,
          }
        : result;
    };
    await ensureLatestFinderApp(mac.deps);
    expect(mac.exec).toHaveBeenCalledWith(LSREGISTER, ['-f', app]);
  });

  it('runs the full routine when the registered copies cannot be listed', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await mac.register(app, '+');
    let failed = false;
    mac.deps.exec = async (file, args) => {
      if (!failed && file === '/usr/bin/pluginkit' && args.includes('-D')) {
        failed = true;
        return { code: 1, stdout: '', stderr: 'pluginkit failed' };
      }
      return mac.exec(file, args);
    };
    await ensureLatestFinderApp(mac.deps);
    expect(failed).toBe(true);
    expect(mac.exec).toHaveBeenCalledWith(LSREGISTER, ['-f', app]);
    expect(ran(mac.exec, '-a')).toEqual([['/usr/bin/pluginkit', ['-a', appexOf(app)]]]);
  });

  it('always registers right after installing', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await makeApp(userApps(mac.home), undefined, OLD);
    await mac.register(app, '+');
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found).toMatchObject({ version: NEW, installed: true });
    expect(mac.exec).toHaveBeenCalledWith(LSREGISTER, ['-f', found.app]);
    expect(ran(mac.exec, '-a').length).toBeGreaterThanOrEqual(2);
  });

  it('repairs a previous failed switch at the start of the next mount', async () => {
    const mac = await fakeMac({ pinned: NEW, trap: true });
    const system = await makeApp(mac.systemApplications, undefined, OLD);
    await makeApp(userApps(mac.home), undefined, NEW);
    await mac.register(system);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(mac.fetch).not.toHaveBeenCalled();
    expect(mac.registry.map(({ path }) => path)).toEqual([appexOf(found.app)]);
  });

  it('leaves an unverifiable registered copy alone and says so', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-drive-foreign-'));
    directories.push(root);
    const foreign = await realpath(await makeApp(root, undefined, OLD));
    const mac = await fakeMac({ pinned: NEW, unsigned: [foreign] });
    await makeApp(userApps(mac.home), undefined, NEW);
    await mac.register(foreign);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(ran(mac.exec, '-r')).toEqual([]);
    expect(mac.registry.map(({ path }) => path)).toEqual([appexOf(foreign), appexOf(found.app)]);
    expect(mac.progress.mock.calls).toEqual([
      [
        `Left the Agent Drive Finder extension at ${appexOf(foreign)} registered because it is not a verified Agent Drive app.`,
      ],
    ]);
  });

  it('leaves a newer registered copy alone and fails closed when macOS keeps using it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-drive-newer-'));
    directories.push(root);
    const newer = await realpath(await makeApp(root, undefined, '0.5.0'));
    const mac = await fakeMac({ pinned: NEW });
    const app = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await mac.register(newer);
    await expect(ensureLatestFinderApp(mac.deps)).rejects.toMatchObject({
      permanent: true,
      message: `Finder is using the Agent Drive extension at ${appexOf(newer)} (0.5.0) instead of ${appexOf(app)}; run \`pluginkit -r '${appexOf(newer)}'\` and then \`agent-drive mount\` again.`,
    });
    expect(ran(mac.exec, '-r')).toEqual([]);
    expect(mac.progress.mock.calls[0]).toEqual([
      `Left the Agent Drive Finder extension at ${appexOf(newer)} registered because it is newer (0.5.0).`,
    ]);
  });

  it('registers the older copy again when macOS ignores the new one', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const system = await makeApp(mac.systemApplications, undefined, OLD);
    const user = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await mac.register(system);
    const exec = mac.deps.exec;
    mac.deps.exec = async (file, args) =>
      args[0] === '-a' && args[1] === appexOf(user)
        ? { code: 0, stdout: '', stderr: '' }
        : exec(file, args);
    await expect(ensureLatestFinderApp(mac.deps)).rejects.toMatchObject({ permanent: true });
    expect(mac.registry.map(({ path }) => path)).toEqual([appexOf(await realpath(system))]);
    expect(mac.progress.mock.calls.flat().join('\n')).not.toMatch(/Switched/u);
  });

  it('fails closed with a permanent error when the final listing is still wrong', async () => {
    const mac = await fakeMac({ pinned: NEW, ignoreAdd: true });
    await makeApp(userApps(mac.home), undefined, NEW);
    await expect(ensureLatestFinderApp(mac.deps, { upgrade: false })).rejects.toMatchObject({
      permanent: true,
      message: expect.stringMatching(/^macOS has not registered the Agent Drive Finder extension/u),
    });
  });

  it('accepts a verified copy of the same version that macOS already elects', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const system = await makeApp(mac.systemApplications, undefined, NEW);
    const user = await makeApp(userApps(mac.home), undefined, NEW);
    await mac.register(user);
    const found = await ensureLatestFinderApp(mac.deps);
    expect(found.app).toBe(await realpath(system));
    expect(ran(mac.exec, '-r')).toEqual([]);
    expect(mac.progress).not.toHaveBeenCalled();
  });

  it('respects an extension the user turned off', async () => {
    const mac = await fakeMac({ pinned: NEW });
    const app = await makeApp(userApps(mac.home), undefined, NEW);
    await mac.register(app, '-');
    await ensureLatestFinderApp(mac.deps);
    expect(ran(mac.exec, '-e')).toEqual([]);
    expect(ran(mac.exec, '-r')).toEqual([]);
    expect(mac.registry.map(({ marker }) => marker)).toEqual(['-']);
  });

  it('never unregisters anything once cancelled while checking the other copy', async () => {
    const controller = new AbortController();
    const mac = await fakeMac({ pinned: NEW });
    const system = await realpath(await makeApp(mac.systemApplications, undefined, OLD));
    await makeApp(userApps(mac.home), undefined, NEW);
    await mac.register(system);
    const exec = mac.deps.exec;
    let listed = false;
    mac.deps.exec = async (file, args) => {
      if (file === '/usr/bin/pluginkit' && args.includes('-D')) listed = true;
      if (listed && file === '/usr/bin/codesign') controller.abort('SIGINT');
      return exec(file, args);
    };
    await expect(
      ensureLatestFinderApp(mac.deps, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(ran(mac.exec, '-r')).toEqual([]);
    expect(mac.registry.map(({ path }) => path)).toEqual([appexOf(system)]);
  });

  it('registers the selected copy even when cancelled after unregistering the old one', async () => {
    const controller = new AbortController();
    const mac = await fakeMac({ pinned: NEW, trap: true });
    const system = await makeApp(mac.systemApplications, undefined, OLD);
    const user = await realpath(await makeApp(userApps(mac.home), undefined, NEW));
    await mac.register(system);
    const exec = mac.deps.exec;
    mac.deps.exec = async (file, args) => {
      if (args[0] === '-r') controller.abort('SIGINT');
      return exec(file, args);
    };
    await ensureLatestFinderApp(mac.deps, { signal: controller.signal }).catch(() => undefined);
    expect(mac.registry.map(({ path }) => path)).toEqual([appexOf(user)]);
  });
});
