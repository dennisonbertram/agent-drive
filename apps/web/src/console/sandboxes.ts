// Sandboxes in the browser: the console API's shapes, the text derived from them, and the Device
// Seal handoff. Request functions are injected, so all of it runs under Node tests.
import { sealDriveKey } from '../device/seal';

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

/** One sandbox, as `output()` in src/api/sandboxes/routes.ts returns it. */
export type Sandbox = {
  id: string;
  name: string;
  status: SandboxStatus;
  errorCode: string | null;
  errorMessage: string | null;
  drive: { id: string; name: string } | null;
  readOnly: boolean | null;
  writePaths: string[] | null;
  dedicatedDrive: boolean | null;
  keyMode: 'ephemeral_seal' | 'unattended_bundle';
  bootPublicKey?: string | null;
  mountHealth: 'mounted' | 'unmounted' | 'degraded';
  pendingUploads: number;
  conflicts: unknown[];
  idleTimeoutSec: number;
  expiresAt: string | null;
  runningSince: string | null;
};
export type SandboxUsage = {
  hoursUsed: number;
  hoursLimit: number;
  concurrent: number;
  maxConcurrent: number;
};
export type SandboxRequest = (path: string, method?: string, body?: unknown) => Promise<unknown>;

const BOOTING: SandboxStatus[] = ['creating', 'starting', 'awaiting_seal'];
export const isBooting = (sandbox: Sandbox) => BOOTING.includes(sandbox.status);
export const isUnattended = (sandbox: Pick<Sandbox, 'keyMode'>) =>
  sandbox.keyMode === 'unattended_bundle';
/** States that end by themselves, so the page should look again soon. */
export const isChanging = (sandbox: Sandbox) =>
  isBooting(sandbox) || sandbox.status === 'stopping' || sandbox.status === 'deleting';
export const canWake = (sandbox: Sandbox) =>
  sandbox.status === 'stopped' || sandbox.status === 'error';
export const canStop = (sandbox: Sandbox) =>
  ['starting', 'awaiting_seal', 'running'].includes(sandbox.status);
export const hasUnsavedWork = (sandbox: Pick<Sandbox, 'pendingUploads' | 'conflicts'>) =>
  sandbox.pendingUploads > 0 || sandbox.conflicts.length > 0;

export const STATUS_TEXT: Record<SandboxStatus, string> = {
  creating: 'creating',
  starting: 'starting',
  awaiting_seal: 'waiting for key',
  running: 'running',
  stopping: 'stopping',
  stopped: 'stopped',
  error: 'error',
  revoked: 'revoked',
  deleting: 'deleting',
};
export const MOUNT_TEXT: Record<Sandbox['mountHealth'], string> = {
  mounted: 'Mounted (/drive)',
  degraded: 'Degraded (EIO)',
  unmounted: 'Unmounted',
};

export function ledTone(sandbox: Sandbox): 'ok' | 'sig' | 'muted' | 'danger' {
  if (sandbox.status === 'error' || sandbox.status === 'revoked') return 'danger';
  if (sandbox.mountHealth === 'degraded' || sandbox.conflicts.length) return 'danger';
  if (sandbox.status === 'running') return 'ok';
  return isChanging(sandbox) ? 'sig' : 'muted';
}

export const writeScope = (sandbox: Sandbox) =>
  sandbox.readOnly ? 'Read-only' : (sandbox.writePaths ?? []).join(', ') || 'None';

/** `/` is only ever granted on a dedicated Drive. */
export const wholeDriveWritable = (sandbox: Pick<Sandbox, 'readOnly' | 'writePaths'>) =>
  !sandbox.readOnly && (sandbox.writePaths ?? []).includes('/');

/** Who opens the Drive key at boot, over all the sandboxes on the page. */
export function keyModel(sandboxes: Pick<Sandbox, 'keyMode'>[]): { title: string; text: string } {
  const unattended = sandboxes.filter(isUnattended).length;
  if (!unattended)
    return { title: 'Device Seal', text: 'Your browser seals the Drive key to each boot.' };
  if (unattended === sandboxes.length)
    return {
      title: 'Unattended (KMS)',
      text: 'Agent Drive stores the Drive key, encrypted with AWS KMS, and opens it at each boot.',
    };
  return {
    title: 'Mixed',
    text: `${unattended} of ${sandboxes.length} wake unattended with a key stored under AWS KMS. Your browser seals the Drive key to each boot of the others.`,
  };
}

export const conflictPath = (conflict: unknown) =>
  typeof conflict === 'string' ? conflict : JSON.stringify(conflict);

export const sessionHours = (sandbox: Sandbox, now: number) =>
  sandbox.runningSince
    ? `${Math.max(0, (now - Date.parse(sandbox.runningSince)) / 3_600_000).toFixed(1)}h`
    : '—';

const NAME = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/u;
export const NAME_RULE =
  'Use 3 to 48 lowercase letters, digits or hyphens. Start and end with a letter or digit.';
export const validSandboxName = (name: string) => NAME.test(name);

export function freeSandboxName(taken: string[], base = 'agent-box') {
  let name = base;
  for (let n = 2; taken.includes(name); n += 1) name = `${base}-${n}`;
  return name;
}

export type Billing = {
  plan: string;
  subscriptionStatus: string | null;
  totalCents: string;
  spendCapCents: string | null;
};
/** Why the account refuses writes with a 402, or null. Mirrors enforceWriteBudget for paid plans. */
export function writeBlock(billing: Billing | null): string | null {
  if (!billing || billing.plan === 'free') return null;
  if (!['active', 'trialing'].includes(billing.subscriptionStatus ?? ''))
    return 'Your subscription needs attention.';
  if (billing.spendCapCents !== null && BigInt(billing.totalCents) >= BigInt(billing.spendCapCents))
    return 'Your monthly spend cap has been reached.';
  return null;
}

export type RequestError = Error & {
  status?: number;
  details?: { code?: string; detail?: string; pendingUploads?: number; conflicts?: unknown[] };
};

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** An error that another try cannot fix. */
const refusal = (message: string) => Object.assign(new Error(message), { status: 409 });

/** No answer, 429 and 5xx are worth another try. */
const transient = (error: unknown) => {
  const status = (error as RequestError | null)?.status;
  return status === undefined || status === 429 || status >= 500;
};

/**
 * Waits for a booting sandbox to publish its key, seals the drive key to it, and resolves with the
 * sandbox once it has left the boot states: `running`, or whatever went wrong instead.
 *
 * Call it only for a sandbox the user has just created, woken or chosen to unlock. It seals to one
 * boot key: if a second one appears, that is a new boot the user did not ask for.
 */
export async function sealWhenReady({
  id,
  driveId,
  driveKey,
  request,
  signal,
  onUpdate,
  pollMs = 1500,
  timeoutMs = 10 * 60_000,
}: {
  id: string;
  driveId: string;
  /** Null for a sandbox that unlocks itself: then this only waits. */
  driveKey: string | null;
  request: SandboxRequest;
  signal: AbortSignal;
  onUpdate?: (sandbox: Sandbox) => void;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<Sandbox> {
  const deadline = Date.now() + timeoutMs;
  let sealedFor = '';
  let delivered = false;
  for (;;) {
    signal.throwIfAborted();
    try {
      const { sandbox } = (await request(`sandboxes/${id}`)) as { sandbox: Sandbox };
      signal.throwIfAborted();
      onUpdate?.(sandbox);
      if (!isBooting(sandbox)) return sandbox;
      const bootKey = sandbox.status === 'awaiting_seal' ? sandbox.bootPublicKey : null;
      if (bootKey && sealedFor && bootKey !== sealedFor)
        throw refusal('The sandbox restarted while it was starting. Try again.');
      if (bootKey && !delivered && driveKey !== null) {
        if (sandbox.drive?.id !== driveId)
          throw refusal('This sandbox is attached to a different Drive.');
        const sealed = await sealDriveKey(bootKey, driveId, driveKey).catch(() => {
          throw refusal('The sandbox sent an invalid key.');
        });
        signal.throwIfAborted();
        sealedFor = bootKey;
        try {
          await request(`sandboxes/${id}/seal`, 'POST', sealed);
        } catch (error) {
          // 409: the boot has already moved on, for example because an earlier try did arrive.
          if ((error as RequestError).status !== 409) throw error;
        }
        delivered = true;
      }
    } catch (error) {
      if (signal.aborted || !transient(error)) throw error;
    }
    if (Date.now() > deadline)
      throw new Error('The sandbox is taking too long to start. Check it again in a minute.');
    await wait(pollMs, signal);
  }
}

export type Alert = { title: string; text: string };
/** What needs the user's attention on one sandbox, most urgent first. */
export function alertsFor(sandbox: Sandbox, blocked: string | null): Alert[] {
  const alerts: Alert[] = [];
  const { pendingUploads: pending, conflicts } = sandbox;
  if (sandbox.status === 'error')
    alerts.push({
      title: 'The sandbox stopped with an error',
      text: sandbox.errorMessage ?? 'Wake it to start it again.',
    });
  if (sandbox.mountHealth === 'degraded')
    alerts.push({
      title: 'Mount degraded (EIO)',
      text: 'Reads and writes under /drive are failing. Stop the sandbox, then wake it to mount the Drive again.',
    });
  if (pending > 0 && blocked)
    alerts.push({
      title: 'Uploads blocked (402)',
      text: `${blocked} ${pending} ${pending === 1 ? 'file is' : 'files are'} waiting on the sandbox’s disk and will upload once billing is fixed.`,
    });
  if (conflicts.length)
    alerts.push({
      title: `${conflicts.length} ${conflicts.length === 1 ? 'conflict' : 'conflicts'}`,
      text: 'These files changed in the Drive too, so the sandbox’s versions were not uploaded. Open the terminal and save them under new names to keep both.',
    });
  return alerts;
}
