import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startMacMount, validRpcRequest } from './mount-mac.js';

describe('Finder Trash RPC validation', () => {
  const VERSION = '22222222-2222-4222-8222-222222222222';

  it('accepts trash listings and version-pinned restores', () => {
    expect(validRpcRequest({ id: 1, op: 'trash' })).toBe(true);
    expect(validRpcRequest({ id: 2, op: 'trash', cursor: 'next' })).toBe(true);
    expect(validRpcRequest({ id: 3, op: 'restore', path: '/a.txt', versionId: VERSION })).toBe(
      true,
    );
  });

  it('rejects malformed trash and restore requests before dispatch', () => {
    expect(validRpcRequest({ id: 1, op: 'trash', cursor: 'x'.repeat(4097) })).toBe(false);
    expect(validRpcRequest({ id: 2, op: 'trash', cursor: 7 })).toBe(false);
    expect(validRpcRequest({ id: 3, op: 'restore', path: '/a.txt' })).toBe(false);
    expect(validRpcRequest({ id: 4, op: 'restore', path: '/a.txt', versionId: 'v1' })).toBe(false);
    expect(validRpcRequest({ id: 5, op: 'restore', path: 'a.txt', versionId: VERSION })).toBe(
      false,
    );
    expect(validRpcRequest({ id: 6, op: 'purge', path: '/a.txt' })).toBe(false);
  });
});

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'agent-drive-mac-mount-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeHelper(directory: string, source: string) {
  const helper = join(directory, 'AgentDriveFinder.mjs');
  await writeFile(helper, `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
  await chmod(helper, 0o700);
  return helper;
}

const waitForSignal = `
process.on('SIGTERM', () => {
  clearInterval(hold);
  process.exit(0);
});
const hold = setInterval(() => {}, 1000);
`;

describe('macOS Finder mount bridge', () => {
  it('says the helper override was not found', async () => {
    const directory = await fixture();
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', join(directory, 'missing-helper'));
    await expect(
      startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
      }),
    ).rejects.toThrow(/AGENT_DRIVE_FINDER_HELPER was not found/u);
  });

  it('explains the allowlisted disabled File Provider startup diagnostic', async () => {
    const directory = await fixture();
    const helper = await writeHelper(
      directory,
      `process.stderr.write('Agent Drive Finder could not connect (file-provider-domain-disabled-in-system-settings [bootstrap:5]).\\n'); process.exit(1);`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);

    await expect(
      startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
        enableWaitMs: 0,
      }),
    ).rejects.toThrow(/File Provider extension is disabled.*System Settings/u);
  }, 20_000);

  /** A helper that fails with `diagnostic` until it has run `failures` times, then mounts. */
  async function flakyHelper(directory: string, diagnostic: string, failures: number) {
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const attempts = join(directory, 'attempts');
    const helper = await writeHelper(
      directory,
      `
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(attempts)}, 'x');
if (readFileSync(${JSON.stringify(attempts)}, 'utf8').length <= ${failures}) {
  process.stderr.write('Agent Drive Finder could not connect (${diagnostic}).\\n');
  process.exit(1);
}
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    return {
      attempts: async () => (await readFile(attempts, 'utf8').catch(() => '')).length,
    };
  }

  const noSetup = (progress = vi.fn()) => ({
    fetch,
    exec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
    home: '/nonexistent',
    systemApplications: '/nonexistent',
    progress,
  });

  const ENABLE_PROMPT =
    'Click Agent Drive in the Finder sidebar and choose Enable; the mount will continue by itself.';

  it('waits through the FileProvider domain-disabled error (-2011) and asks for Enable at once', async () => {
    const directory = await fixture();
    const helper = await flakyHelper(
      directory,
      'file-provider-registration-failed [FileProviderErrorDomain:-2011]',
      1,
    );
    const progress = vi.fn();
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
      enableRetryDelayMs: 10,
      setup: noSetup(progress),
    });
    expect(await helper.attempts()).toBe(2);
    expect(progress).toHaveBeenCalledExactlyOnceWith(ENABLE_PROMPT);
    await handle.close();
  }, 20_000);

  it.each([-2001, -2014])(
    'waits quietly while FileProvider error %i clears by itself',
    async (code) => {
      const directory = await fixture();
      const helper = await flakyHelper(
        directory,
        `file-provider-extension-unavailable [FileProviderErrorDomain:${code}]`,
        2,
      );
      const progress = vi.fn();
      const handle = await startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
        enableRetryDelayMs: 10,
        setup: noSetup(progress),
      });
      expect(await helper.attempts()).toBe(3);
      expect(progress).not.toHaveBeenCalled();
      await handle.close();
    },
    20_000,
  );

  it('asks for Enable once FileProvider error -2001 outlasts the grace period', async () => {
    const directory = await fixture();
    const helper = await flakyHelper(
      directory,
      'file-provider-extension-unavailable [FileProviderErrorDomain:-2001]',
      3,
    );
    const progress = vi.fn();
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
      enableRetryDelayMs: 10,
      enablePromptGraceMs: 1,
      setup: noSetup(progress),
    });
    expect(await helper.attempts()).toBe(4);
    expect(progress).toHaveBeenCalledExactlyOnceWith(ENABLE_PROMPT);
    await handle.close();
  }, 20_000);

  it.each([
    [
      -2002,
      /^Finder helper exited.*: macOS is running Agent Drive\.app from a temporary location; move it to \/Applications or ~\/Applications and run `agent-drive mount` again\.$/u,
    ],
    [
      -2003,
      /^Finder helper exited.*: Finder is running a different version of the Agent Drive extension than Agent Drive\.app; run `agent-drive doctor` to switch Finder to the installed app, then run `agent-drive mount` again\.$/u,
    ],
    [
      -2004,
      /^Finder helper exited.*: Finder is running a different version of the Agent Drive extension than Agent Drive\.app; run `agent-drive doctor` to switch Finder to the installed app, then run `agent-drive mount` again\.$/u,
    ],
  ])(
    'reports FileProvider error %i at once instead of waiting',
    async (code, message) => {
      const directory = await fixture();
      const helper = await flakyHelper(
        directory,
        `file-provider-extension-unavailable [FileProviderErrorDomain:${code}]`,
        5,
      );
      const progress = vi.fn();
      await expect(
        startMacMount({
          driveId: 'synthetic-drive',
          requestedMountpoint: join(directory, 'requested-mount'),
          dispatch: async () => ({}),
          enableRetryDelayMs: 10,
          setup: noSetup(progress),
        }),
      ).rejects.toThrow(message);
      expect(await helper.attempts()).toBe(1);
      expect(progress).not.toHaveBeenCalled();
    },
    20_000,
  );

  it('stops quietly when cancelled during the Enable wait', async () => {
    const directory = await fixture();
    const helper = await flakyHelper(
      directory,
      'file-provider-domain-disabled-in-system-settings [bootstrap:5]',
      100,
    );
    const controller = new AbortController();
    const progress = vi.fn(() => controller.abort('SIGINT'));
    await expect(
      startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
        signal: controller.signal,
        enableRetryDelayMs: 50,
        setup: noSetup(progress),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await helper.attempts()).toBe(1);
  }, 20_000);

  it('does not launch the helper once the mount is cancelled', async () => {
    const directory = await fixture();
    const helper = await flakyHelper(directory, 'unused', 0);
    const controller = new AbortController();
    controller.abort('SIGTERM');
    await expect(
      startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
        signal: controller.signal,
        setup: noSetup(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await helper.attempts()).toBe(0);
  }, 20_000);

  it('waits for the user to turn the extension on, then mounts by itself', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const attempts = join(directory, 'attempts');
    const helper = await writeHelper(
      directory,
      `
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(attempts)}, 'x');
if (readFileSync(${JSON.stringify(attempts)}, 'utf8').length < 3) {
  process.stderr.write('Agent Drive Finder could not connect (file-provider-domain-disabled-in-system-settings [bootstrap:5]).\\n');
  process.exit(1);
}
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const progress = vi.fn();
    const exec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
      enableRetryDelayMs: 10,
      setup: { fetch, exec, home: directory, systemApplications: directory, progress },
    });
    expect(await readFile(attempts, 'utf8')).toBe('xxx');
    expect(progress).toHaveBeenCalledExactlyOnceWith(
      'Click Agent Drive in the Finder sidebar and choose Enable; the mount will continue by itself.',
    );
    expect(exec).not.toHaveBeenCalled();
    await handle.close();
  }, 20_000);

  it('installs the Finder app when it is missing and starts the mount with it', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const home = join(directory, 'home');
    await mkdir(home);
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', undefined);
    const zip = Buffer.from('synthetic zip');
    const helperSource = `#!${process.execPath}\n${waitForSignal}\nprocess.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');\n`;
    let registered = '';
    const exec = vi.fn(async (file: string, args: string[]) => {
      if (file === '/usr/bin/pluginkit' && args[0] === '-a') registered = args[1]!;
      if (file === '/usr/bin/pluginkit' && args[0] === '-m' && registered)
        return {
          code: 0,
          stdout: ` xyz.agentdrive.finder.fileprovider(0.3.1)\tU\tD\t${registered}\n`,
          stderr: '',
        };
      if (file === '/usr/sbin/spctl')
        return { code: 0, stdout: '', stderr: 'accepted\nsource=Notarized Developer ID\n' };
      if (file === '/usr/bin/plutil') return { code: 0, stdout: '0.3.1\n', stderr: '' };
      if (file === '/usr/bin/ditto') {
        const macos = join(args[3]!, 'Agent Drive.app', 'Contents', 'MacOS');
        await mkdir(macos, { recursive: true });
        await writeFile(join(macos, 'AgentDriveFinder'), helperSource, { mode: 0o700 });
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
      setup: {
        fetch: (async () => new Response(zip)) as typeof fetch,
        exec,
        home,
        systemApplications: join(directory, 'no-system-apps'),
        progress: () => {},
        release: {
          version: '0.3.1',
          url: 'https://github.com/synthetic/finder.zip',
          sha256: createHash('sha256').update(zip).digest('hex'),
          teamId: 'ZJGVG56S32',
        },
      },
    });
    expect(handle.actualPath).toBe(actualPath);
    await access(
      join(home, 'Applications', 'Agent Drive.app', 'Contents', 'MacOS', 'AgentDriveFinder'),
    );
    await handle.close();
  }, 20_000);

  it.each([
    { label: 'missing', stderr: '' },
    {
      label: 'unknown token-bearing',
      stderr:
        'Agent Drive Finder failed token=do-not-leak path=/Users/private/work [bootstrap:999].\\n',
    },
  ])(
    'does not expose $label helper stderr in startup errors',
    async ({ stderr }) => {
      const directory = await fixture();
      const helper = await writeHelper(
        directory,
        `process.stderr.write(${JSON.stringify(stderr)}); process.exit(1);`,
      );
      vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
      let message = '';
      try {
        await startMacMount({
          driveId: 'synthetic-drive',
          requestedMountpoint: join(directory, 'requested-mount'),
          dispatch: async () => ({}),
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/Finder helper exited before reporting its mount path \(code 1\)/u);
      expect(message).not.toContain('do-not-leak');
      expect(message).not.toContain('/Users/private/work');
      expect(message).not.toContain('bootstrap:999');
    },
    20_000,
  );

  it('asks for every drive with connect-drives and no drive id', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const helper = await writeHelper(
      directory,
      `
const { createInterface } = await import('node:readline');
if (process.argv[2] !== 'connect-drives') process.exit(40);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const line = await new Promise((resolve) => input.once('line', resolve));
if (Object.keys(JSON.parse(line)).sort().join(',') !== 'port,token') process.exit(41);
const { writeFileSync } = await import('node:fs');
input.on('line', (command) => writeFileSync(${JSON.stringify(directory)} + '/refresh-' + command, ''));
input.on('close', () => process.exit(0));
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const handle = await startMacMount({
      allDrives: true,
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
    });
    expect(handle.actualPath).toBe(actualPath);
    // The drive list changed: the helper is told on stdin and keeps running.
    handle.refreshFinder();
    await vi.waitFor(() => access(join(directory, 'refresh-refresh')));
    await handle.close();
    expect(await handle.waitForExit()).toMatchObject({ code: 0 });
  }, 20_000);

  it('reports an Agent Drive.app too old for one location with code EFINDERAPPOLD', async () => {
    const directory = await fixture();
    // The released 0.3.1 helper answers anything but `connect` like this.
    const helper = await writeHelper(
      directory,
      `process.stderr.write('Agent Drive Finder could not connect (unsupported-command [bootstrap:1]).\\n'); process.exit(1);`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    await expect(
      startMacMount({
        allDrives: true,
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
        enableWaitMs: 0,
      }),
    ).rejects.toMatchObject({ code: 'EFINDERAPPOLD' });
  }, 20_000);

  it('keeps the helper control pipe open after the startup line', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const helper = await writeHelper(
      directory,
      `
const { createInterface } = await import('node:readline');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const line = await new Promise((resolve) => input.once('line', resolve));
input.close();
JSON.parse(line);
await new Promise((resolve) => setTimeout(resolve, 30));
if (process.stdin.readableEnded) process.exit(41);
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
    });

    await handle.close();
    expect(await handle.waitForExit()).toMatchObject({ code: 0 });
  }, 20_000);

  it.each([
    { kind: 'missing', protocolVersion: 'undefined' },
    { kind: 'mismatched', protocolVersion: '1' },
  ])(
    'rejects a $kind helper protocol and stops the child before mount success',
    async ({ protocolVersion }) => {
      const directory = await fixture();
      const actualPath = join(directory, 'finder-root');
      const requestedMountpoint = join(directory, 'requested-mount');
      const stopped = join(directory, 'helper-stopped');
      const helper = await writeHelper(
        directory,
        `
import { writeFileSync } from 'node:fs';
const hold = setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  clearInterval(hold);
  writeFileSync(${JSON.stringify(stopped)}, 'stopped');
  process.exit(0);
});
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: ${protocolVersion} }) + '\\n');
`,
      );
      vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);

      await expect(
        startMacMount({
          driveId: 'synthetic-drive',
          requestedMountpoint,
          dispatch: async () => ({}),
        }),
      ).rejects.toThrow(/update or reinstall Agent Drive\.app/);
      await expect(readFile(stopped, 'utf8')).resolves.toBe('stopped');
      await expect(lstat(requestedMountpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    },
    20_000,
  );

  it('validates and dispatches the producer-completion write protocol over authenticated loopback RPC', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const requestedMountpoint = join(directory, 'requested-mount');
    const helper = await writeHelper(
      directory,
      `
const { createInterface } = await import('node:readline');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const line = await new Promise((resolve) => input.once('line', resolve));
input.close();
const startup = JSON.parse(line);
const endpoint = 'http://127.0.0.1:' + startup.port + '/rpc';
const headers = { authorization: 'Bearer ' + startup.token, 'content-type': 'application/json' };
const open = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ id: 'open-copy', op: 'openWrite', path: '/doc.txt', baseVersionId: 'base-v1', truncateOnOpen: true, incomplete: true }) });
const opened = await open.json();
if (open.status !== 200 || opened.handleId !== 'copy-handle') process.exit(41);
const invalid = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ id: 'bad-open', op: 'openWrite', path: '/doc.txt', baseVersionId: 'base-v1', incomplete: 'yes' }) });
if (invalid.status !== 400) process.exit(42);
const complete = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ id: 'complete-copy', op: 'completeWrite', handleId: 'copy-handle' }) });
if (complete.status !== 200 || (await complete.json()).id !== 'complete-copy') process.exit(43);
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const dispatched: Array<Record<string, unknown>> = [];
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint,
      dispatch: async (request) => {
        const rpc = request as Record<string, unknown>;
        dispatched.push(rpc);
        if (rpc.op === 'openWrite')
          return {
            id: rpc.id,
            ok: true,
            handleId: 'copy-handle',
            recoveryPath: '/tmp/synthetic-copy.data',
            size: 0,
          };
        return { id: rpc.id, ok: true };
      },
    });

    expect(dispatched).toEqual([
      {
        id: 'open-copy',
        op: 'openWrite',
        path: '/doc.txt',
        baseVersionId: 'base-v1',
        truncateOnOpen: true,
        incomplete: true,
      },
      { id: 'complete-copy', op: 'completeWrite', handleId: 'copy-handle' },
    ]);
    await handle.close();
    await expect(handle.waitForExit()).resolves.toMatchObject({ code: 0 });
  }, 20_000);

  it('uses a private helper handshake and serves only authenticated loopback POST /rpc', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const requestedMountpoint = join(directory, 'requested-mount');
    const helper = await writeHelper(
      directory,
      `
import { request as helperRequest } from 'node:http';
let input = '';
const startup = await new Promise((resolve, reject) => {
  const onData = (chunk) => {
    input += chunk.toString();
    const newline = input.indexOf('\\n');
    if (newline >= 0) {
      process.stdin.off('data', onData);
      resolve(JSON.parse(input.slice(0, newline)));
    }
  };
  process.stdin.on('data', onData);
  process.stdin.on('error', reject);
});
if (Object.keys(startup).sort().join(',') !== 'driveId,port,token') process.exit(20);
if (startup.driveId !== 'synthetic-drive' || !Number.isInteger(startup.port) || typeof startup.token !== 'string') process.exit(21);
if (process.argv.includes(startup.token)) process.exit(22);
if (Object.keys(process.env).some((name) => name.startsWith('AGENT_DRIVE_'))) process.exit(23);
const endpoint = 'http://127.0.0.1:' + startup.port;
const headers = { authorization: 'Bearer ' + startup.token, 'content-type': 'application/json' };
const body = JSON.stringify({ id: 'one', op: 'stat', path: '/note.txt' });
const good = await fetch(endpoint + '/rpc', { method: 'POST', headers, body });
if (good.status !== 200 || (await good.json()).id !== 'one') process.exit(24);
const noAuth = await fetch(endpoint + '/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
if (noAuth.status !== 401) process.exit(25);
const badType = await fetch(endpoint + '/rpc', { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body });
if (badType.status !== 415) process.exit(26);
const badOrigin = await fetch(endpoint + '/rpc', { method: 'POST', headers: { ...headers, origin: 'https://attacker.invalid' }, body });
if (badOrigin.status !== 403) process.exit(27);
const badRoute = await fetch(endpoint + '/other', { method: 'POST', headers, body });
if (badRoute.status !== 404) process.exit(28);
const badMethod = await fetch(endpoint + '/rpc', { method: 'GET', headers });
if (badMethod.status !== 405) process.exit(29);
const wrongHost = await new Promise((resolve, reject) => {
  const request = helperRequest({ host: '127.0.0.1', port: startup.port, method: 'POST', path: '/rpc', headers: { host: 'attacker.invalid:' + startup.port, ...headers, 'content-length': String(Buffer.byteLength(body)) } }, (response) => {
    response.resume();
    response.once('end', () => resolve(response.statusCode));
  });
  request.once('error', reject);
  request.end(body);
});
if (wrongHost !== 403) process.exit(30);
const tooLarge = await new Promise((resolve, reject) => {
  const request = helperRequest({ host: '127.0.0.1', port: startup.port, method: 'POST', path: '/rpc', headers: { ...headers, 'content-length': '999999999' } }, (response) => {
    response.resume();
    response.once('end', () => resolve(response.statusCode));
  });
  request.once('error', reject);
  request.end(body);
});
if (tooLarge !== 413) process.exit(31);
const oversizedRead = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: JSON.stringify({ id: 'large', op: 'read', path: '/note.txt', versionId: 'v1', offset: 0, size: 1048577 }) });
if (oversizedRead.status !== 400) process.exit(32);
const capabilities = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: JSON.stringify({ id: 7, op: 'capabilities' }) });
if (capabilities.status !== 200 || (await capabilities.json()).id !== 7) process.exit(33);
const maxWriteBody = JSON.stringify({ id: 'max-write', op: 'write', handleId: 'h', offset: 0, data: Buffer.alloc(1048576).toString('base64') });
const maxWrite = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: maxWriteBody });
if (maxWrite.status !== 200) process.exit(34);
const oversizedWrite = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: JSON.stringify({ id: 'large-write', op: 'write', handleId: 'h', offset: 0, data: Buffer.alloc(1048577).toString('base64') }) });
if (oversizedWrite.status !== 400) process.exit(35);
const maxRead = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: JSON.stringify({ id: 'max-read', op: 'read', path: '/note.txt', versionId: 'v1', offset: 0, size: 1048576 }) });
if (maxRead.status !== 200 || (await maxRead.json()).data.length !== 1398104) process.exit(36);
const maxReadStaged = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: JSON.stringify({ id: 'max-read-staged', op: 'readStaged', handleId: 'h', offset: 0, size: 1048576 }) });
if (maxReadStaged.status !== 200 || (await maxReadStaged.json()).data.length !== 1398104) process.exit(37);
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'must-not-reach-helper');
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', 'must-not-reach-helper');
    const dispatched: unknown[] = [];

    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint,
      dispatch: async (request) => {
        dispatched.push(request);
        const id = (request as { id: string | number }).id;
        const op = (request as { op: string }).op;
        if (op === 'capabilities')
          return {
            id,
            ok: true,
            capabilities: {
              readOnly: false,
              write: true,
              delete: true,
              writePaths: [],
              maxReadBytes: 1048576,
              maxWriteBytes: 1048576,
              ops: [],
            },
          };
        if (op === 'write') return { id, ok: true, bytesWritten: 1048576 };
        if (op === 'read') return { id, ok: true, data: Buffer.alloc(1048576).toString('base64') };
        if (op === 'readStaged')
          return { id, ok: true, data: Buffer.alloc(1048576).toString('base64'), eof: true };
        return { id, ok: true, entry: { name: 'note.txt', kind: 'file', size: 4, mtimeMs: 1 } };
      },
    });

    expect(handle.actualPath).toBe(actualPath);
    expect(await readlink(requestedMountpoint)).toBe(actualPath);
    expect(dispatched).toHaveLength(5);
    expect(dispatched[0]).toEqual({ id: 'one', op: 'stat', path: '/note.txt' });
    expect(dispatched[1]).toEqual({ id: 7, op: 'capabilities' });
    expect(dispatched[2]).toMatchObject({ id: 'max-write', op: 'write' });
    await handle.close();
    expect(await handle.waitForExit()).toMatchObject({ code: 0 });
    await expect(lstat(requestedMountpoint)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);

  it('leaves an existing matching symlink and occupied directory untouched', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const matching = join(directory, 'matching');
    const occupied = join(directory, 'occupied');
    await symlink(actualPath, matching);
    await mkdir(occupied);
    await writeFile(join(occupied, 'keep.txt'), 'keep');
    const helper = await writeHelper(
      directory,
      `
let input = '';
await new Promise((resolve) => process.stdin.once('data', (chunk) => {
  input += chunk.toString();
  resolve(JSON.parse(input.slice(0, input.indexOf('\\n'))));
}));
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);

    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: matching,
      dispatch: async () => ({}),
    });
    await handle.close();
    expect(await readlink(matching)).toBe(actualPath);

    await expect(
      startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: occupied,
        dispatch: async () => ({}),
      }),
    ).rejects.toThrow();
    expect((await lstat(occupied)).isDirectory()).toBe(true);
    expect(await readFile(join(occupied, 'keep.txt'), 'utf8')).toBe('keep');
  }, 20_000);

  it('resolves relative symlink targets against the symlink dirname', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    const subdir = join(directory, 'nested');
    await mkdir(actualPath);
    await mkdir(subdir);
    const relativeAlias = join(subdir, 'matching-relative');
    await symlink('../finder-root', relativeAlias);
    const helper = await writeHelper(
      directory,
      `
let input = '';
await new Promise((resolve) => process.stdin.once('data', (chunk) => {
  input += chunk.toString();
  resolve(JSON.parse(input.slice(0, input.indexOf('\\n'))));
}));
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);

    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: relativeAlias,
      dispatch: async () => ({}),
    });
    await handle.close();
    expect(await readlink(relativeAlias)).toBe('../finder-root');
  }, 20_000);

  it('does not remove a requested path that replaced its owned alias during shutdown', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const requestedMountpoint = join(directory, 'requested-mount');
    const helper = await writeHelper(
      directory,
      `
let input = '';
await new Promise((resolve) => process.stdin.once('data', (chunk) => {
  input += chunk.toString();
  resolve(JSON.parse(input.slice(0, input.indexOf('\\n'))));
}));
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint,
      dispatch: async () => ({}),
    });

    await unlink(requestedMountpoint);
    await writeFile(requestedMountpoint, 'replacement');
    await handle.close();

    expect(await readFile(requestedMountpoint, 'utf8')).toBe('replacement');
  }, 20_000);

  it('aborts a pending dispatcher request when the RPC client disconnects', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const requestedMountpoint = join(directory, 'requested-mount');
    const dispatchStarted = join(directory, 'dispatch-started');
    const helper = await writeHelper(
      directory,
      `
import { request as helperRequest } from 'node:http';
import { access } from 'node:fs/promises';
let input = '';
const startup = await new Promise((resolve, reject) => {
  const onData = (chunk) => {
    input += chunk.toString();
    const newline = input.indexOf('\\n');
    if (newline >= 0) {
      process.stdin.off('data', onData);
      resolve(JSON.parse(input.slice(0, newline)));
    }
  };
  process.stdin.on('data', onData);
  process.stdin.on('error', reject);
});
${waitForSignal}
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
const request = helperRequest({ host: '127.0.0.1', port: startup.port, method: 'POST', path: '/rpc', headers: { authorization: 'Bearer ' + startup.token, 'content-type': 'application/json' } });
request.end(JSON.stringify({ id: 'cancel-me', op: 'stat', path: '/note.txt' }));
while (true) {
  try { await access(${JSON.stringify(dispatchStarted)}); break; }
  catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
}
request.destroy();
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    let resolveAborted!: () => void;
    const aborted = new Promise<void>((resolvePromise) => {
      resolveAborted = resolvePromise;
    });
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint,
      dispatch: async (_request, signal) =>
        await new Promise((resolvePromise) => {
          signal?.addEventListener(
            'abort',
            () => {
              resolveAborted();
              resolvePromise({ id: 'cancel-me', ok: false, errno: 'ECANCELED' });
            },
            { once: true },
          );
          void writeFile(dispatchStarted, 'started');
        }),
    });

    await expect(aborted).resolves.toBeUndefined();
    await handle.close();
  }, 20_000);

  it('rejects cleanly when the helper exits before reporting its mount path', async () => {
    const directory = await fixture();
    const helper = await writeHelper(directory, `process.exit(1);`);
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    await expect(
      startMacMount({
        driveId: 'synthetic-drive',
        requestedMountpoint: join(directory, 'requested-mount'),
        dispatch: async () => ({}),
      }),
    ).rejects.toThrow(/exited before reporting its mount path/u);
  }, 20_000);

  it('returns a structured error for RPC request id 0', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const helper = await writeHelper(
      directory,
      `
const { createInterface } = await import('node:readline');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const line = await new Promise((resolve) => input.once('line', resolve));
input.close();
const startup = JSON.parse(line);
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
const endpoint = 'http://127.0.0.1:' + startup.port + '/rpc';
const headers = { authorization: 'Bearer ' + startup.token, 'content-type': 'application/json' };
const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ id: 0, op: 'stat', path: '/note.txt' }) });
const body = await response.json();
process.exit(response.status === 200 && body.id === 0 && body.ok === false && body.errno === 'EACCES' ? 0 : 42);
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    });

    await expect(handle.waitForExit()).resolves.toMatchObject({ code: 0 });
    await handle.close();
  }, 20_000);

  it('closes helper stdin during owned teardown so the helper sees EOF', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const eofMarker = join(directory, 'stdin-eof');
    const helper = await writeHelper(
      directory,
      `
import { writeFileSync } from 'node:fs';
const { createInterface } = await import('node:readline');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const line = await new Promise((resolve) => input.once('line', resolve));
input.close();
JSON.parse(line);
process.on('SIGTERM', () => {});
process.stdin.on('end', () => {
  writeFileSync(${JSON.stringify(eofMarker)}, 'eof');
  process.exit(0);
});
process.stdin.resume();
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async () => ({}),
    });

    await handle.close();
    await expect(handle.waitForExit()).resolves.toMatchObject({ code: 0 });
    await expect(readFile(eofMarker, 'utf8')).resolves.toBe('eof');
  }, 20_000);

  it('returns the committed result from one bounded finalizeWrite operation after a slow upload', async () => {
    const directory = await fixture();
    const actualPath = join(directory, 'finder-root');
    await mkdir(actualPath);
    const startupPath = join(directory, 'startup.json');
    const goPath = join(directory, 'start-flush');
    const resultPath = join(directory, 'flush-result.json');
    const helper = await writeHelper(
      directory,
      `
import { createInterface } from 'node:readline';
import { access, readFile, writeFile } from 'node:fs/promises';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const line = await new Promise((resolve) => input.once('line', resolve));
input.close();
const startup = JSON.parse(line);
await writeFile(${JSON.stringify(startupPath)}, JSON.stringify(startup));
process.stdout.write(JSON.stringify({ path: ${JSON.stringify(actualPath)}, protocolVersion: 2 }) + '\\n');
while (true) {
  try { await access(${JSON.stringify(goPath)}); break; } catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
}
const endpoint = 'http://127.0.0.1:' + startup.port + '/rpc';
const headers = { authorization: 'Bearer ' + startup.token, 'content-type': 'application/json' };
const post = async (body) => await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
const initial = await (await post({ id: 'flush-start', op: 'finalizeWrite', handleId: 'slow-handle', operationId: '11111111-1111-4111-8111-111111111111' })).json();
if (!initial.pending || typeof initial.operationId !== 'string') {
  await writeFile(${JSON.stringify(resultPath)}, JSON.stringify({ initial }));
  process.exit(41);
}
const repeated = await (await post({ id: 'flush-retry', op: 'finalizeWrite', handleId: 'slow-handle', operationId: initial.operationId })).json();
if (!repeated.pending || repeated.operationId !== initial.operationId) process.exit(43);
const unrelated = await (await post({ id: 'while-pending', op: 'stat', path: '/note.txt' })).json();
if (!unrelated.ok) process.exit(44);
let result;
for (let count = 0; count < 200; count++) {
  result = await (await post({ id: 'flush-status-' + count, op: 'flushStatus', handleId: 'slow-handle', operationId: initial.operationId })).json();
  if (!result.pending) break;
  await new Promise((resolve) => setTimeout(resolve, 20));
}
await writeFile(${JSON.stringify(resultPath)}, JSON.stringify({ initial, result }));
process.exit(result.ok && result.version?.id === 'committed-v1' ? 0 : 42);
`,
    );
    vi.stubEnv('AGENT_DRIVE_FINDER_HELPER', helper);
    let startDispatch!: () => void;
    const dispatchStarted = new Promise<void>((resolve) => {
      startDispatch = resolve;
    });
    let finishUnrelated!: () => void;
    const unrelatedDispatched = new Promise<void>((resolve) => {
      finishUnrelated = resolve;
    });
    let finishDispatch!: (value: unknown) => void;
    let dispatchCalls = 0;
    let closeWriteCalls = 0;
    const dispatchResult = new Promise<unknown>((resolve) => {
      finishDispatch = resolve;
    });
    const handle = await startMacMount({
      driveId: 'synthetic-drive',
      requestedMountpoint: join(directory, 'requested-mount'),
      dispatch: async (request) => {
        const rpc = request as Record<string, unknown>;
        if (rpc.op === 'closeWrite') {
          closeWriteCalls += 1;
          return { id: rpc.id, ok: true };
        }
        if (rpc.op === 'stat') {
          finishUnrelated();
          return { id: (request as Record<string, unknown>).id, ok: true, entry: {} };
        }
        dispatchCalls += 1;
        expect(request).toMatchObject({ op: 'finalizeWrite', handleId: 'slow-handle' });
        startDispatch();
        return await dispatchResult;
      },
    });
    const startup = JSON.parse(await readFile(startupPath, 'utf8')) as {
      port: number;
      token: string;
    };
    vi.useFakeTimers();
    try {
      await writeFile(goPath, 'go');
      await dispatchStarted;
      await unrelatedDispatched;
      await vi.advanceTimersByTimeAsync(20_001);
      finishDispatch({
        id: 'flush-start',
        ok: true,
        version: { id: 'committed-v1', path: '/slow.bin' },
      });
      await expect(handle.waitForExit()).resolves.toMatchObject({ code: 0 });
      const result = JSON.parse(await readFile(resultPath, 'utf8')) as {
        initial: Record<string, unknown>;
        result: Record<string, unknown>;
      };
      expect(result.initial).toMatchObject({ id: 'flush-start', ok: true, pending: true });
      expect(result.result).toMatchObject({
        id: expect.stringMatching(/^flush-status-/),
        ok: true,
        version: { id: 'committed-v1', path: '/slow.bin' },
      });
      expect(startup.port).toBeGreaterThan(0);
      expect(startup.token).toBeTruthy();
      expect(dispatchCalls).toBe(1);
      expect(closeWriteCalls).toBe(0);
    } finally {
      vi.useRealTimers();
      await handle.close();
    }
  }, 20_000);
});
