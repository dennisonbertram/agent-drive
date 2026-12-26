import { describe, expect, it, vi } from 'vitest';
import { FlyMachinesProvider } from './fly-provider';

const sandboxId = '11111111-1111-4111-8111-111111111111';
const app = `ad-sbx-${sandboxId}`;
const ref = { appName: app, network: app, machineId: 'm1' };
const spec = {
  sandboxId,
  image: 'registry.fly.io/sandbox:1',
  size: 'shared-2x-4g',
  bootToken: 'boot-token',
  replayState: 'replay-state',
  apiOrigin: 'https://agentdrive.xyz',
};
const router = { appName: 'ad-router', port: 8443 };

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

/** Answers `METHOD /path` from `replies` (a list is used up in order); anything else gets `{}`. */
function fakeFly(replies: Record<string, Reply | Reply[]> = {}, withRouter = true) {
  const calls: { route: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const sleep = vi.fn(async (ms: number) => void ms);
  const fetch = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    expect(url.startsWith('https://api.machines.dev/v1/')).toBe(true);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fly-token');
    const route = `${init.method} ${url.slice('https://api.machines.dev/v1'.length)}`;
    calls.push({ route, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const found = replies[route];
    const reply = (Array.isArray(found) ? found.shift() : found) ?? {};
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
    });
  });
  const provider = new FlyMachinesProvider({
    apiToken: 'fly-token',
    orgSlug: 'org',
    ...(withRouter ? { router } : {}),
    fetch: fetch as unknown as typeof globalThis.fetch,
    sleep,
  });
  return { provider, calls, sleep, routes: () => calls.map((call) => call.route) };
}

const created = { [`POST /apps/${app}/machines`]: { body: { id: 'm1', state: 'created' } } };

describe('FlyMachinesProvider', () => {
  it('creates an app on its own network and restricts egress before the machine exists', async () => {
    const fly = fakeFly(created);
    expect(await fly.provider.create(spec)).toEqual(ref);
    expect(fly.routes()).toEqual([
      'POST /apps',
      `POST /apps/${app}/network_policies`,
      'POST /apps/ad-router/ip_assignments',
      `POST /apps/${app}/machines`,
    ]);
    expect(fly.calls[0]!.body).toEqual({ name: app, org_slug: 'org', network: app });
    expect(fly.calls[1]!.body).toMatchObject({
      selector: { all: true },
      rules: [
        {
          action: 'allow',
          direction: 'egress',
          ports: [
            { protocol: 'tcp', port: 443 },
            { protocol: 'tcp', port: 53 },
            { protocol: 'udp', port: 53 },
            { protocol: 'tcp', port: 8443 },
          ],
        },
      ],
    });
    expect(fly.calls[2]!.body).toEqual({ type: 'private_v6', network: app, org_slug: 'org' });
  });

  it('gives the machine five boot values and nothing else', async () => {
    const fly = fakeFly(created);
    const smuggled = { ...spec, driveKey: 'LEAK', apiKey: 'LEAK' };
    await fly.provider.create(smuggled);
    const { config } = fly.calls.at(-1)!.body;
    expect(config.env).toEqual({
      SANDBOX_ID: sandboxId,
      BOOT_TOKEN: 'boot-token',
      REPLAY_STATE: 'replay-state',
      API_ORIGIN: 'https://agentdrive.xyz',
      IDLE_TIMEOUT_SEC: '1800',
    });
    expect(config.guest).toEqual({
      cpu_kind: 'shared',
      cpus: 2,
      memory_mb: 4096,
      // Edits that are not uploaded yet must survive a stop.
      persist_rootfs: 'always',
    });
    // Either would boot the machine again with a used boot token.
    expect(config.restart).toEqual({ policy: 'no' });
    expect(config.services[0].autostart).toBe(false);
    const sent = JSON.stringify(fly.calls);
    expect(sent).not.toContain('LEAK');
    expect(sent).not.toContain('fly-token');
  });

  it('allocates no router address when no router is configured', async () => {
    const fly = fakeFly(created, false);
    await fly.provider.create(spec);
    expect(fly.routes().some((route) => route.includes('ip_assignments'))).toBe(false);
    expect(fly.calls[1]!.body.rules[0].ports).toHaveLength(3);
  });

  it('never starts a machine without its network policy, and removes the app', async () => {
    const fly = fakeFly({ [`POST /apps/${app}/network_policies`]: { status: 500 } });
    await expect(fly.provider.create(spec)).rejects.toThrow('create network policy');
    expect(fly.routes()).not.toContain(`POST /apps/${app}/machines`);
    expect(fly.routes()).toContain(`DELETE /apps/${app}?force=true`);
  });

  it('leaves an existing app alone when the name is taken', async () => {
    const fly = fakeFly({ 'POST /apps': { status: 422 } });
    await expect(fly.provider.create(spec)).rejects.toMatchObject({ status: 422 });
    expect(fly.routes()).toEqual(['POST /apps']);
  });

  it('says so when a failed create could not be cleaned up', async () => {
    const fly = fakeFly({
      [`POST /apps/${app}/machines`]: { status: 500 },
      [`DELETE /apps/${app}?force=true`]: { status: 500 },
    });
    await expect(fly.provider.create(spec)).rejects.toThrow('may still exist');
  });

  it('replaces the used boot token before waking, keeping the rest of the config', async () => {
    const machine = `/apps/${app}/machines/m1`;
    const config = { image: 'i', guest: { cpus: 2 }, env: { SANDBOX_ID: 's', BOOT_TOKEN: 'used' } };
    const fly = fakeFly({ [`GET ${machine}`]: { body: { id: 'm1', state: 'stopped', config } } });
    await fly.provider.start(ref, { bootToken: 'fresh', replayState: 'state' });
    expect(fly.routes()).toEqual([
      `GET ${machine}`,
      `POST ${machine}`,
      `GET ${machine}/wait?state=stopped&timeout=60`,
      `POST ${machine}/start`,
    ]);
    expect(fly.calls[1]!.body).toEqual({
      config: { ...config, env: { SANDBOX_ID: 's', BOOT_TOKEN: 'fresh', REPLAY_STATE: 'state' } },
      skip_launch: true,
    });
  });

  it('does not start with the used token when replacing it fails', async () => {
    const machine = `/apps/${app}/machines/m1`;
    const fly = fakeFly({
      [`GET ${machine}`]: { body: { config: {} } },
      [`POST ${machine}`]: { status: 500 },
    });
    await expect(fly.provider.start(ref, { bootToken: 'fresh' })).rejects.toThrow();
    expect(fly.routes()).not.toContain(`POST ${machine}/start`);
  });

  it('stops with SIGTERM and enough time to flush uploads', async () => {
    const fly = fakeFly();
    await fly.provider.stop(ref);
    expect(fly.calls).toEqual([
      {
        route: `POST /apps/${app}/machines/m1/stop`,
        body: { signal: 'SIGTERM', timeout: '120s' },
      },
    ]);
  });

  it('destroys the machine, the app and only its own router address', async () => {
    const fly = fakeFly({
      'GET /apps/ad-router/ip_assignments': {
        body: {
          ips: [
            { ip: 'fdaa::1', network: { name: app } },
            { ip: 'fdaa::2', network: { name: 'ad-sbx-other' } },
            { ip: '1.2.3.4', network: null },
          ],
        },
      },
    });
    await fly.provider.destroy(ref);
    expect(fly.routes()).toEqual([
      `DELETE /apps/${app}/machines/m1?force=true`,
      `DELETE /apps/${app}?force=true`,
      'GET /apps/ad-router/ip_assignments',
      'DELETE /apps/ad-router/ip_assignments/fdaa%3A%3A1',
    ]);
  });

  it('removes the whole app when the machine was never recorded', async () => {
    const fly = fakeFly({ 'GET /apps/ad-router/ip_assignments': { body: { ips: [] } } });
    await fly.provider.destroy({ ...ref, machineId: '' });
    expect(fly.routes()).toEqual([
      `DELETE /apps/${app}?force=true`,
      'GET /apps/ad-router/ip_assignments',
    ]);
    await expect(fly.provider.destroy({ ...ref, appName: '' })).rejects.toThrow('incomplete');
  });

  it('tolerates 404 when destroying and inspecting, but not other failures', async () => {
    const gone = fakeFly({
      [`DELETE /apps/${app}/machines/m1?force=true`]: { status: 404 },
      [`DELETE /apps/${app}?force=true`]: { status: 404 },
      [`GET /apps/${app}/machines/m1`]: { status: 404 },
    });
    await gone.provider.destroy(ref);
    expect(await gone.provider.inspect(ref)).toEqual({ state: 'destroyed' });
    const broken = fakeFly({ [`DELETE /apps/${app}?force=true`]: { status: 500 } });
    await expect(broken.provider.destroy(ref)).rejects.toMatchObject({ status: 500 });
  });

  it('does not call a machine destroyed when the reply has no state', async () => {
    const route = `GET /apps/${app}/machines/m1`;
    for (const body of [{}, { state: '' }, { state: null }, { state: 1 }]) {
      const fly = fakeFly({ [route]: { body } });
      await expect(fly.provider.inspect(ref)).rejects.toMatchObject({
        name: 'FlyApiError',
        status: 200,
      });
    }
  });

  it('deletes the sandbox when the router app is missing, but not when listing fails', async () => {
    const list = 'GET /apps/ad-router/ip_assignments';
    const missing = fakeFly({ [list]: { status: 404 } });
    await missing.provider.destroy(ref);
    expect(missing.routes()).toContain(`DELETE /apps/${app}?force=true`);
    const broken = fakeFly({ [list]: { status: 500 } });
    await expect(broken.provider.destroy(ref)).rejects.toMatchObject({ status: 500 });
  });

  it('waits at least retry-after on 429, then succeeds', async () => {
    const route = `GET /apps/${app}/machines/m1`;
    const fly = fakeFly({
      [route]: [
        { status: 429, headers: { 'retry-after': '7' } },
        { status: 429 },
        { body: { state: 'started' } },
      ],
    });
    expect(await fly.provider.inspect(ref)).toEqual({ state: 'started' });
    const [first, second] = fly.sleep.mock.calls.map(([ms]) => ms);
    expect(first).toBe(7000);
    expect(second).toBeGreaterThanOrEqual(1000);
    expect(second).toBeLessThanOrEqual(1500);
  });

  it('gives up on endless or very long 429s', async () => {
    const route = `GET /apps/${app}/machines/m1`;
    const endless = fakeFly({ [route]: { status: 429 } });
    await expect(endless.provider.inspect(ref)).rejects.toMatchObject({ status: 429 });
    expect(endless.calls).toHaveLength(6);
    const long = fakeFly({ [route]: { status: 429, headers: { 'retry-after': '3600' } } });
    await expect(long.provider.inspect(ref)).rejects.toMatchObject({ status: 429 });
    expect(long.sleep).not.toHaveBeenCalled();
  });

  it('keeps response bodies, which can hold the boot token, out of errors', async () => {
    const fly = fakeFly({
      [`POST /apps/${app}/machines`]: { status: 400, body: { error: 'bad env boot-token' } },
    });
    const error = await fly.provider.create(spec).catch((reason: Error) => reason);
    expect(String(error)).not.toContain('boot-token');
  });
});
