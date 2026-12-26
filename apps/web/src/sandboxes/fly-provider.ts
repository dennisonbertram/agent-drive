import {
  sandboxAppName,
  type CreateSandboxSpec,
  type SandboxProvider,
  type SandboxRef,
  type StartOptions,
} from './provider';

const FLY_API = 'https://api.machines.dev/v1';
const REQUEST_TIMEOUT_MS = 65_000; // Longer than Fly's 60s maximum for `/wait`.
const MAX_ATTEMPTS = 6;
const MAX_BACKOFF_MS = 30_000;
/** Covers ad-sandboxd's 60s upload flush plus the unmount. */
const STOP_TIMEOUT_SEC = 120;
const DEFAULT_IDLE_TIMEOUT_SEC = 1800;
/** The port ad-sandboxd listens on; see infra/sandbox-image/daemon/ad-sandboxd.mjs. */
export const SANDBOX_DAEMON_PORT = 8080;

const GUESTS: Record<string, { cpu_kind: 'shared'; cpus: number; memory_mb: number }> = {
  'shared-2x-4g': { cpu_kind: 'shared', cpus: 2, memory_mb: 4096 },
};

export type FlyProviderOptions = {
  apiToken: string;
  orgSlug: string;
  /** The Fly Router app and the port its Flycast address serves. */
  router?: { appName: string; port: number };
  region?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
};

/** Carries no response body: Fly echoes machine config, which holds the boot token. */
export class FlyApiError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    problem = `failed with HTTP ${status}`,
  ) {
    super(`Fly ${operation} ${problem}.`);
    this.name = 'FlyApiError';
  }
}

type FlyMachine = {
  id: string;
  state: string;
  config: { env?: Record<string, string> } & Record<string, unknown>;
};

export class FlyMachinesProvider implements SandboxProvider {
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<unknown>;

  constructor(private readonly options: FlyProviderOptions) {
    if (!options.apiToken || !options.orgSlug)
      throw new Error('The Fly API token and organization are required.');
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async create(spec: CreateSandboxSpec): Promise<SandboxRef> {
    const guest = GUESTS[spec.size];
    if (!guest) throw new Error(`Unknown sandbox size: ${spec.size}.`);
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(spec.sandboxId))
      throw new Error('The sandbox ID must be a UUID.');
    if (!spec.bootToken) throw new Error('A boot token is required.');
    if (!spec.replayState) throw new Error('A replay state is required.');
    const name = sandboxAppName(spec.sandboxId);
    await this.request('create app', 'POST', '/apps', {
      name,
      org_slug: this.options.orgSlug,
      network: name,
    });
    // The app is ours from here on. A name conflict above must not reach this cleanup:
    // it would destroy the sandbox that already has the name.
    try {
      // Before the machine: a policy applies to machines started after it exists.
      await this.request('create network policy', 'POST', `/apps/${name}/network_policies`, {
        name: 'sandbox-egress',
        selector: { all: true },
        rules: [
          {
            action: 'allow',
            direction: 'egress',
            ports: [
              { protocol: 'tcp', port: 443 },
              { protocol: 'tcp', port: 53 },
              { protocol: 'udp', port: 53 },
              ...(this.options.router && this.options.router.port !== 443
                ? [{ protocol: 'tcp', port: this.options.router.port }]
                : []),
            ],
          },
        ],
      });
      if (this.options.router)
        await this.request(
          'allocate router address',
          'POST',
          `/apps/${this.options.router.appName}/ip_assignments`,
          { type: 'private_v6', network: name, org_slug: this.options.orgSlug },
        );
      const machine = await this.request<FlyMachine>(
        'create machine',
        'POST',
        `/apps/${name}/machines`,
        {
          ...(this.options.region ? { region: this.options.region } : {}),
          config: {
            image: spec.image,
            // Edits that are not uploaded yet are on the root disk. They must survive a stop.
            guest: { ...guest, persist_rootfs: 'always' },
            // The only values a machine ever gets. Drive keys and API keys reach it sealed, later.
            env: {
              SANDBOX_ID: spec.sandboxId,
              BOOT_TOKEN: spec.bootToken,
              REPLAY_STATE: spec.replayState,
              API_ORIGIN: spec.apiOrigin,
              IDLE_TIMEOUT_SEC: String(spec.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC),
            },
            // An automatic restart or proxy wake would boot with a used token.
            restart: { policy: 'no' },
            stop_config: { signal: 'SIGTERM', timeout: `${STOP_TIMEOUT_SEC}s` },
            // The app has no public address; the router reaches this service through fly-replay.
            services: [
              {
                protocol: 'tcp',
                internal_port: SANDBOX_DAEMON_PORT,
                autostart: false,
                autostop: 'off',
                ports: [{ port: 443, handlers: ['tls', 'http'] }],
              },
            ],
          },
        },
      );
      if (!machine?.id) throw new Error('Fly create machine returned no machine ID.');
      return { appName: name, network: name, machineId: machine.id };
    } catch (error) {
      try {
        await this.removeApp(name, name);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Creating the sandbox failed and the Fly app ${name} may still exist.`,
        );
      }
      throw error;
    }
  }

  async start(ref: SandboxRef, opts: StartOptions = {}) {
    const path = machinePath(ref);
    if (opts.bootToken !== undefined || opts.replayState !== undefined) {
      if (opts.bootToken === '') throw new Error('The boot token is empty.');
      if (opts.replayState === '') throw new Error('The replay state is empty.');
      const { config } = await this.request<FlyMachine>('get machine', 'GET', path);
      // An update replaces the whole config, so send back everything but the old values.
      await this.request('update machine', 'POST', path, {
        config: {
          ...config,
          env: {
            ...config.env,
            ...(opts.bootToken === undefined ? {} : { BOOT_TOKEN: opts.bootToken }),
            ...(opts.replayState === undefined ? {} : { REPLAY_STATE: opts.replayState }),
          },
        },
        skip_launch: true,
      });
      // Fly refuses to start a machine whose update has not finished.
      await this.request('wait for machine', 'GET', `${path}/wait?state=stopped&timeout=60`);
    }
    await this.request('start machine', 'POST', `${path}/start`);
  }

  async stop(ref: SandboxRef, timeoutSec = STOP_TIMEOUT_SEC) {
    await this.request('stop machine', 'POST', `${machinePath(ref)}/stop`, {
      signal: 'SIGTERM',
      timeout: `${timeoutSec}s`,
    });
  }

  async destroy(ref: SandboxRef) {
    if (!ref.appName) throw new Error('The sandbox reference is incomplete.');
    // Deleting the app also deletes any machine whose ID was never recorded.
    if (ref.machineId)
      await this.tolerateMissing(
        this.request('delete machine', 'DELETE', `${machinePath(ref)}?force=true`),
      );
    await this.removeApp(ref.appName, ref.network);
  }

  async inspect(ref: SandboxRef) {
    const operation = 'get machine';
    let machine: Partial<FlyMachine> | null | undefined;
    try {
      machine = await this.request(operation, 'GET', machinePath(ref));
    } catch (error) {
      if (error instanceof FlyApiError && error.status === 404) return { state: 'destroyed' };
      throw error;
    }
    // Only a 404 proves that the machine is gone.
    if (typeof machine?.state !== 'string' || !machine.state)
      throw new FlyApiError(operation, 200, 'returned no machine state');
    return { state: machine.state };
  }

  /** Deletes the app and the router's address on its network. Safe to repeat. */
  private async removeApp(appName: string, network: string) {
    await this.tolerateMissing(
      this.request('delete app', 'DELETE', `/apps/${encodeURIComponent(appName)}?force=true`),
    );
    if (!this.options.router) return;
    const addresses = `/apps/${this.options.router.appName}/ip_assignments`;
    // Without the router app there is no address to release.
    const listed = await this.tolerateMissing(
      this.request<{
        ips?: { ip: string; network?: { name?: string } | null }[];
      }>('list router addresses', 'GET', addresses),
    );
    for (const { ip } of (listed?.ips ?? []).filter((entry) => entry.network?.name === network))
      await this.tolerateMissing(
        this.request('release router address', 'DELETE', `${addresses}/${encodeURIComponent(ip)}`),
      );
  }

  private async tolerateMissing<T>(request: Promise<T>): Promise<T | undefined> {
    try {
      return await request;
    } catch (error) {
      if (error instanceof FlyApiError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** Retries only 429, which Fly answers without doing the work, so no call runs twice. */
  private async request<T = unknown>(
    operation: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.fetch(`${FLY_API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.options.apiToken}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        const text = await response.text();
        return (text ? JSON.parse(text) : undefined) as T;
      }
      await response.body?.cancel();
      if (response.status !== 429 || attempt === MAX_ATTEMPTS)
        throw new FlyApiError(operation, response.status);
      const backoff = 500 * 2 ** (attempt - 1) * (1 + Math.random() / 2);
      const delay = Math.max(backoff, retryAfterMs(response.headers.get('retry-after')));
      // Retrying sooner than Fly asked would only be refused again.
      if (delay > MAX_BACKOFF_MS) throw new FlyApiError(operation, 429);
      await this.sleep(delay);
    }
  }
}

function machinePath(ref: SandboxRef) {
  if (!ref.appName || !ref.machineId) throw new Error('The sandbox reference is incomplete.');
  return `/apps/${encodeURIComponent(ref.appName)}/machines/${encodeURIComponent(ref.machineId)}`;
}

/** `Retry-After` is either seconds or an HTTP date; 0 when absent or unreadable. */
function retryAfterMs(value: string | null) {
  if (!value) return 0;
  const ms = /^\d+$/u.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}
