import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FINDER_APP_RELEASE,
  ensureFinderHelper,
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
const ASSET_URL = 'https://release-assets.githubusercontent.com/synthetic/finder.zip';

async function makeApp(applications: string, helperSource = '#!/bin/sh\nexit 0\n') {
  const app = join(applications, 'Agent Drive.app');
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(join(app, 'Contents', 'PlugIns', 'AgentDriveFileProvider.appex'), {
    recursive: true,
  });
  const helper = join(app, 'Contents', 'MacOS', 'AgentDriveFinder');
  await writeFile(helper, helperSource, { mode: 0o700 });
  await chmod(helper, 0o700);
  return app;
}

type Fake = {
  signedTeam?: string;
  /** App bundle paths (real paths) whose signature does not verify. */
  unsigned?: string[];
  spctlCode?: number;
  spctlSource?: string;
  pluginkitAddCode?: number;
  /** `pluginkit -m` output: the user's existing election for the extension. */
  election?: string;
  sha256?: string;
  helperSource?: string;
  fetch?: FinderSetupDeps['fetch'];
};

/** Synthetic Mac: temp home, fake network and fake system tools. */
async function fakeMac(fake: Fake = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-finder-setup-'));
  directories.push(root);
  const home = join(root, 'home');
  const systemApplications = join(root, 'Applications');
  await mkdir(home);
  await mkdir(systemApplications);
  const exec = vi.fn(async (file: string, args: string[]): Promise<ExecResult> => {
    if (file === '/usr/bin/ditto') {
      await makeApp(args[3]!, fake.helperSource);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/codesign') {
      const signedBy = `certificate leaf[subject.OU] = "${fake.signedTeam ?? FINDER_APP_RELEASE.teamId}"`;
      const target = args.at(-1)!;
      const unsigned = (fake.unsigned ?? []).some((app) => target.startsWith(app));
      const ok = !unsigned && args.some((arg) => arg.includes(signedBy));
      return { code: ok ? 0 : 3, stdout: '', stderr: '' };
    }
    if (file === '/usr/sbin/spctl')
      return {
        code: fake.spctlCode ?? 0,
        stdout: '',
        stderr: `${args.at(-1)}: accepted\nsource=${fake.spctlSource ?? 'Notarized Developer ID'}\n`,
      };
    if (file === '/usr/bin/pluginkit' && args[0] === '-a')
      return { code: fake.pluginkitAddCode ?? 0, stdout: '', stderr: '' };
    if (file === '/usr/bin/pluginkit' && args[0] === '-m')
      return { code: 0, stdout: fake.election ?? '', stderr: '' };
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
    release: { ...FINDER_APP_RELEASE, sha256: fake.sha256 ?? ZIP_SHA },
  };
  return { deps, exec, fetch, progress, home, systemApplications };
}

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
      join(mac.home, 'Applications', 'Agent Drive.app', 'Contents', 'MacOS', 'AgentDriveFinder'),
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
      ['/usr/bin/pluginkit', '-a'],
      ['/usr/bin/pluginkit', '-m'],
      ['/usr/bin/pluginkit', '-e'],
    ]);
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
    // Verified before use, then registered; never re-enabled on later mounts.
    expect(mac.exec.mock.calls.map(([file, args]) => [file, args[0]])).toEqual([
      ['/usr/bin/codesign', '--verify'],
      ['/usr/bin/codesign', '--verify'],
      ['/usr/bin/pluginkit', '-a'],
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
    expect(helper.startsWith(join(mac.home, 'Applications'))).toBe(true);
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
    const verified = mac.exec.mock.calls.filter(([file]) => file === '/usr/bin/codesign');
    expect(verified.map(([, args]) => args.at(-1)!.startsWith(real))).toEqual([true, true]);
  });

  it('does not enable the extension when registering it failed', async () => {
    const mac = await fakeMac({ pluginkitAddCode: 1 });
    await ensureFinderHelper(mac.deps);
    expect(mac.exec.mock.calls.map(([file, args]) => [file, args[0]]).at(-1)).toEqual([
      '/usr/bin/pluginkit',
      '-a',
    ]);
  });

  it('keeps a turned-off extension off after a fresh install', async () => {
    const mac = await fakeMac({ election: '-    xyz.agentdrive.finder.fileprovider(0.3.1)\n' });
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
