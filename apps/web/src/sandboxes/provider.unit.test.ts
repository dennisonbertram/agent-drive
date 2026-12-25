import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitSandboxEvent, sandboxEvent, type SandboxEventName } from './events';
import { InMemorySandboxProvider } from './provider';

const sandboxId = '11111111-1111-4111-8111-111111111111';
const accountId = '22222222-2222-4222-8222-222222222222';
const driveId = '33333333-3333-4333-8333-333333333333';
const spec = {
  sandboxId,
  image: 'registry.fly.io/sandbox:1',
  size: 'shared-2x-4g',
  bootToken: 'boot-token',
  replayState: 'replay-state',
  apiOrigin: 'https://agentdrive.xyz',
};

describe('InMemorySandboxProvider', () => {
  it('runs the create, stop, start, destroy lifecycle', async () => {
    const provider = new InMemorySandboxProvider();
    const ref = await provider.create(spec);
    expect(ref).toMatchObject({ appName: `ad-sbx-${sandboxId}`, network: `ad-sbx-${sandboxId}` });
    expect(await provider.inspect(ref)).toEqual({ state: 'started' });
    await provider.stop(ref);
    expect(await provider.inspect(ref)).toEqual({ state: 'stopped' });
    await provider.start(ref);
    expect(await provider.inspect(ref)).toEqual({ state: 'started' });
    await provider.destroy(ref);
    expect(await provider.inspect(ref)).toEqual({ state: 'destroyed' });
  });

  it('replaces the boot token on wake only when given a new one', async () => {
    const provider = new InMemorySandboxProvider();
    const ref = await provider.create(spec);
    await provider.stop(ref);
    await provider.start(ref, { bootToken: 'fresh-token' });
    expect(provider.machines.get(ref.appName)?.spec.bootToken).toBe('fresh-token');
    await provider.start(ref);
    expect(provider.machines.get(ref.appName)?.spec.bootToken).toBe('fresh-token');
  });

  it('isolates sandboxes and refuses to provision one twice', async () => {
    const provider = new InMemorySandboxProvider();
    const first = await provider.create(spec);
    const second = await provider.create({ ...spec, sandboxId: driveId });
    expect(second.appName).not.toBe(first.appName);
    expect(second.network).not.toBe(first.network);
    await provider.stop(first);
    expect(await provider.inspect(second)).toEqual({ state: 'started' });
    await expect(provider.create(spec)).rejects.toThrow('already exists');
  });

  it('tolerates destroying a missing machine but not starting or stopping one', async () => {
    const provider = new InMemorySandboxProvider();
    const ref = await provider.create(spec);
    const stale = { ...ref, machineId: 'other' };
    await provider.destroy(stale);
    expect(await provider.inspect(ref)).toEqual({ state: 'started' });
    await provider.destroy(ref);
    await provider.destroy(ref);
    await expect(provider.start(ref)).rejects.toThrow('does not exist');
    await expect(provider.stop(ref)).rejects.toThrow('does not exist');
  });

  it('fails one call on request and leaves the machine unchanged', async () => {
    const provider = new InMemorySandboxProvider();
    const ref = await provider.create(spec);
    provider.failNext('stop', new Error('503'));
    await expect(provider.stop(ref)).rejects.toThrow('503');
    expect(await provider.inspect(ref)).toEqual({ state: 'started' });
    await provider.stop(ref);
    expect(await provider.inspect(ref)).toEqual({ state: 'stopped' });
  });
});

describe('sandbox events', () => {
  afterEach(() => vi.restoreAllMocks());
  const ids = { accountId, sandboxId, driveId, keyMode: 'ephemeral_seal' } as const;

  it('emits one JSON line with the allowed fields', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    emitSandboxEvent('sandbox.exec_completed', { ...ids, durationSec: 90 });
    expect(info).toHaveBeenCalledOnce();
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toEqual({
      event: 'sandbox.exec_completed',
      ...ids,
      durationSec: 90,
    });
  });

  it.each<SandboxEventName>([
    'sandbox.create_requested',
    'sandbox.ready',
    'sandbox.stopped',
    'sandbox.woken',
    'sandbox.revoked',
    'sandbox.deleted',
    'sandbox.delete_blocked_pending',
    'sandbox.exec_completed',
  ])('drops every field outside the allowlist from %s', (event) => {
    const fields = {
      ...ids,
      durationSec: 1,
      command: 'LEAK',
      prompt: 'LEAK',
      path: '/LEAK',
      driveKey: 'LEAK',
      bootToken: 'LEAK',
      nested: { apiKey: 'LEAK' },
    };
    expect(sandboxEvent(event, fields)).toEqual({ event, ...ids, durationSec: 1 });
  });

  it('drops allowed fields that carry the wrong kind of value', () => {
    const fields = {
      accountId,
      sandboxId: '/drive/secret.md',
      driveId: { key: 'LEAK' },
      keyMode: 'rm -rf /',
      durationSec: Number.NaN,
    } as never;
    expect(sandboxEvent('sandbox.ready', fields)).toEqual({ event: 'sandbox.ready', accountId });
  });
});
