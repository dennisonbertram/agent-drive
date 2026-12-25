import { describe, expect, it, vi } from 'vitest';
import {
  generateDeviceKeyPair,
  unsealDriveKey,
  type SealedDriveKey,
} from '../../../../packages/agent-drive/src/seal';
import {
  freeSandboxName,
  ledTone,
  sealWhenReady,
  validSandboxName,
  writeBlock,
  type Sandbox,
} from './sandboxes';

const driveId = '6f1c1a52-3b57-4a55-9f3b-0f6c1b1f2a10';
const driveKey = Buffer.alloc(32, 7).toString('base64url');
const sandbox = (change: Partial<Sandbox> = {}): Sandbox => ({
  id: 'sbx',
  name: 'pr-bot',
  status: 'starting',
  errorCode: null,
  errorMessage: null,
  drive: { id: driveId, name: 'workspace' },
  readOnly: false,
  writePaths: ['/sandboxes/pr-bot'],
  dedicatedDrive: false,
  keyMode: 'ephemeral_seal',
  mountHealth: 'unmounted',
  pendingUploads: 0,
  conflicts: [],
  idleTimeoutSec: 1800,
  expiresAt: null,
  runningSince: null,
  ...change,
});
const failure = (status?: number) => Object.assign(new Error('failed'), { status });

/** Replays `steps` for GETs, repeating the last one, and records every seal. */
function server(steps: (Sandbox | Error)[], sealReplies: (Error | null)[] = []) {
  const seals: SealedDriveKey[] = [];
  const request = vi.fn(async (_path: string, method = 'GET', body?: unknown) => {
    if (method === 'POST') {
      seals.push(body as SealedDriveKey);
      const reply = sealReplies.shift();
      if (reply) throw reply;
      return {};
    }
    const step = steps.length > 1 ? steps.shift()! : steps[0]!;
    if (step instanceof Error) throw step;
    return { sandbox: step };
  });
  const run = (signal = new AbortController().signal) =>
    sealWhenReady({ id: 'sbx', driveId, driveKey, request, signal, pollMs: 1 });
  return { seals, request, run };
}

describe('sealWhenReady', () => {
  it('seals once to the boot key, through failed polls, until the sandbox runs', async () => {
    const boot = await generateDeviceKeyPair();
    const waiting = sandbox({ status: 'awaiting_seal', bootPublicKey: boot.publicKey });
    const { seals, request, run } = server([
      sandbox(),
      failure(),
      failure(503),
      waiting,
      waiting,
      sandbox(),
      sandbox({ status: 'running' }),
    ]);
    expect((await run()).status).toBe('running');
    expect(seals).toHaveLength(1);
    expect(await unsealDriveKey(boot.privateKey, driveId, seals[0]!)).toBe(driveKey);
    expect(JSON.stringify(request.mock.calls)).not.toContain(driveKey);
  });

  it('only waits when the sandbox unlocks itself', async () => {
    const { publicKey } = await generateDeviceKeyPair();
    const { request, seals } = server([
      sandbox({ status: 'awaiting_seal', bootPublicKey: publicKey }),
      sandbox({ status: 'running' }),
    ]);
    const { signal } = new AbortController();
    const ready = await sealWhenReady({
      id: 'sbx',
      driveId,
      driveKey: null,
      request,
      signal,
      pollMs: 1,
    });
    expect(ready.status).toBe('running');
    expect(seals).toEqual([]);
  });

  it('tries the seal again when it got no answer, and accepts that it had arrived', async () => {
    const { publicKey } = await generateDeviceKeyPair();
    const waiting = sandbox({ status: 'awaiting_seal', bootPublicKey: publicKey });
    const { seals, run } = server(
      [waiting, waiting, sandbox({ status: 'running' })],
      [failure(), failure(409)],
    );
    expect((await run()).status).toBe('running');
    expect(seals).toHaveLength(2);
  });

  it('never seals to a second boot key or for another drive', async () => {
    const [a, b] = await Promise.all([generateDeviceKeyPair(), generateDeviceKeyPair()]);
    const waiting = (bootPublicKey: string) => sandbox({ status: 'awaiting_seal', bootPublicKey });
    const restarted = server([waiting(a.publicKey), waiting(b.publicKey)]);
    await expect(restarted.run()).rejects.toThrow('restarted');
    expect(restarted.seals).toHaveLength(1);
    const other = server([{ ...waiting(a.publicKey), drive: { id: 'other', name: 'other' } }]);
    await expect(other.run()).rejects.toThrow('different Drive');
    expect(other.seals).toHaveLength(0);
  });

  it('returns a failed boot, and stops on a refusal or when it is cancelled', async () => {
    expect((await server([sandbox({ status: 'error' })]).run()).status).toBe('error');
    await expect(server([failure(404)]).run()).rejects.toThrow('failed');
    const controller = new AbortController();
    const cancelled = server([sandbox()]);
    const running = cancelled.run(controller.signal);
    controller.abort();
    await expect(running).rejects.toThrow();
    expect(cancelled.seals).toHaveLength(0);
  });
});

it('accepts the names the API accepts', () => {
  for (const name of ['abc', 'pr-bot', 'a'.repeat(48)]) expect(validSandboxName(name)).toBe(true);
  for (const name of ['', 'ab', '-ab', 'ab-', 'Abc', 'a b', 'a'.repeat(49)])
    expect(validSandboxName(name)).toBe(false);
  expect(freeSandboxName(['agent-box', 'agent-box-2'])).toBe('agent-box-3');
});

it('says why a paid account cannot write', () => {
  const paid = {
    plan: 'developer',
    subscriptionStatus: 'active',
    totalCents: '2000',
    spendCapCents: null,
  };
  expect(writeBlock(null)).toBeNull();
  expect(writeBlock(paid)).toBeNull();
  expect(writeBlock({ ...paid, spendCapCents: '2001' })).toBeNull();
  expect(writeBlock({ ...paid, spendCapCents: '2000' })).toContain('spend cap');
  expect(writeBlock({ ...paid, subscriptionStatus: 'past_due' })).toContain('subscription');
});

it('colours a running sandbox by its mount, not only its status', () => {
  expect(ledTone(sandbox())).toBe('sig');
  expect(ledTone(sandbox({ status: 'running', mountHealth: 'mounted' }))).toBe('ok');
  expect(ledTone(sandbox({ status: 'running', mountHealth: 'degraded' }))).toBe('danger');
  expect(ledTone(sandbox({ status: 'stopped' }))).toBe('muted');
});
