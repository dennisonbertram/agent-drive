export type SandboxStatus =
  | 'creating'
  | 'starting'
  | 'awaiting_seal'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'error'
  | 'revoked'
  | 'deleting';
export type MountHealth = 'mounted' | 'unmounted' | 'degraded';
export type KeyMode = 'ephemeral_seal' | 'unattended_bundle';

/** Everything a machine is given at boot. Drive keys and API keys never belong here. */
export type CreateSandboxSpec = {
  sandboxId: string;
  image: string;
  size: string;
  bootToken: string;
  /** From `deriveReplayState`: the daemon refuses connections that did not come from the router. */
  replayState: string;
  apiOrigin: string;
  /** Seconds without a shell or exec session before the sandbox stops itself. Default 1800. */
  idleTimeoutSec?: number;
};

/** `machineId` is empty when provisioning ended before the machine was known. */
export type SandboxRef = { appName: string; network: string; machineId: string };

/** Fixed by the sandbox ID, so an app can be found even if its creator died before recording it. */
export const sandboxAppName = (sandboxId: string) => `ad-sbx-${sandboxId}`;

export type StartOptions = { bootToken?: string; replayState?: string };

export interface SandboxProvider {
  create(spec: CreateSandboxSpec): Promise<SandboxRef>;
  /**
   * A boot token works for one boot, so waking a sandbox that has booted before
   * must pass a new `bootToken`; it replaces the one the machine was given, as does `replayState`.
   */
  start(ref: SandboxRef, opts?: StartOptions): Promise<void>;
  stop(ref: SandboxRef, timeoutSec?: number): Promise<void>;
  /** Succeeds when the machine is already gone. Without a machine ID, removes the whole app. */
  destroy(ref: SandboxRef): Promise<void>;
  /** Reports `destroyed` for a machine the provider no longer has. */
  inspect(ref: SandboxRef): Promise<{ state: string }>;
}

/** Test double: keeps machines in memory and can be told to fail the next call to an operation. */
export class InMemorySandboxProvider implements SandboxProvider {
  /** Machines that exist, by app name. */
  readonly machines = new Map<
    string,
    { ref: SandboxRef; spec: CreateSandboxSpec; state: 'started' | 'stopped' }
  >();
  private readonly failures = new Map<keyof SandboxProvider, Error>();

  failNext(operation: keyof SandboxProvider, error = new Error(`Provider ${operation} failed.`)) {
    this.failures.set(operation, error);
  }

  async create(spec: CreateSandboxSpec): Promise<SandboxRef> {
    this.throwIfFailing('create');
    const appName = sandboxAppName(spec.sandboxId);
    if (this.machines.has(appName)) throw new Error('The sandbox app already exists.');
    const ref = { appName, network: appName, machineId: crypto.randomUUID() };
    this.machines.set(appName, { ref, spec: { ...spec }, state: 'started' });
    return { ...ref };
  }

  async start(ref: SandboxRef, opts: StartOptions = {}) {
    this.throwIfFailing('start');
    const machine = this.existing(ref);
    if (opts.bootToken !== undefined) machine.spec.bootToken = opts.bootToken;
    if (opts.replayState !== undefined) machine.spec.replayState = opts.replayState;
    machine.state = 'started';
  }

  async stop(ref: SandboxRef) {
    this.throwIfFailing('stop');
    this.existing(ref).state = 'stopped';
  }

  async destroy(ref: SandboxRef) {
    this.throwIfFailing('destroy');
    if (!ref.machineId || this.find(ref)) this.machines.delete(ref.appName);
  }

  async inspect(ref: SandboxRef) {
    this.throwIfFailing('inspect');
    return { state: this.find(ref)?.state ?? 'destroyed' };
  }

  private find(ref: SandboxRef) {
    const machine = this.machines.get(ref.appName);
    return machine?.ref.machineId === ref.machineId ? machine : undefined;
  }

  private existing(ref: SandboxRef) {
    const machine = this.find(ref);
    if (!machine) throw new Error('The sandbox machine does not exist.');
    return machine;
  }

  private throwIfFailing(operation: keyof SandboxProvider) {
    const error = this.failures.get(operation);
    this.failures.delete(operation);
    if (error) throw error;
  }
}
