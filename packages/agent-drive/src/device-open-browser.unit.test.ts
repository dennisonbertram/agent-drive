import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The browser opener is an external program, and everything it inherits reaches the browser it
// starts. Capture the spawn options instead of launching anything.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { browserEnvironment, deviceLogin } from './device.js';

const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  spawnMock.mockReset();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('browser opener environment', () => {
  it('keeps desktop plumbing and drops every Agent Drive secret or unrelated credential', () => {
    const env = browserEnvironment({
      PATH: '/usr/bin',
      DISPLAY: ':1',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_RUNTIME_DIR: '/run/user/1000',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      AGENT_DRIVE_API_KEY: 'secret-api-key',
      AGENT_DRIVE_KEY: 'secret-drive-key',
      AGENT_DRIVE_KEY_1111_1111_1111_1111_1111_1111_1111_1111: 'secret-per-drive-key',
      AGENT_DRIVE_CREDENTIALS: 'secret-bundle',
      AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT: 'not-a-secret-but-not-plumbing',
      AWS_SECRET_ACCESS_KEY: 'secret-aws',
      GITHUB_TOKEN: 'secret-github',
    });
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      DISPLAY: ':1',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_RUNTIME_DIR: '/run/user/1000',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
    });
    expect(Object.keys(env).filter((name) => name.startsWith('AGENT_DRIVE'))).toEqual([]);
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it('launches the approval page without handing Agent Drive credentials to the opener', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-open-browser-'));
    dirs.push(dir);
    vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'secret-api-key');
    vi.stubEnv('AGENT_DRIVE_KEY', 'secret-drive-key');
    vi.stubEnv('AGENT_DRIVE_CREDENTIALS', 'secret-bundle');
    vi.stubEnv('DISPLAY', ':1');

    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/oauth/device_authorization'))
        return new Response(
          JSON.stringify({
            device_code: 'device-code',
            user_code: 'BCDF-GHJK',
            expires_in: 600,
            interval: 1,
          }),
          { status: 200 },
        );
      return new Response(JSON.stringify({ error: 'access_denied', error_description: 'denied' }), {
        status: 400,
      });
    });

    await expect(
      deviceLogin({
        apiUrl: 'http://127.0.0.1:9/api',
        name: 'test-agent',
        machine: 'test',
        fetch: fetchStub as unknown as typeof fetch,
        sleep: async () => {},
        log: () => undefined,
        openBrowser: true,
      }),
    ).rejects.toThrow('denied');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { detached?: boolean; env?: NodeJS.ProcessEnv },
    ];
    expect(['xdg-open', 'open', 'cmd']).toContain(command);
    expect(args.join(' ')).toContain('/connect?code=BCDF-GHJK');
    expect(options.env?.DISPLAY).toBe(':1');
    expect(options.env?.AGENT_DRIVE_API_KEY).toBeUndefined();
    expect(options.env?.AGENT_DRIVE_KEY).toBeUndefined();
    expect(options.env?.AGENT_DRIVE_CREDENTIALS).toBeUndefined();
  });
});
