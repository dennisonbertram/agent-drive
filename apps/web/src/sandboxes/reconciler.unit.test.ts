import type { PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxRow } from './lifecycle';
import { InMemorySandboxProvider } from './provider';

const { query, provider } = vi.hoisted(() => ({ query: vi.fn(), provider: vi.fn() }));
vi.mock('../db/client', () => ({
  getPool: () => ({ query }),
  withTransaction: (work: (client: unknown) => unknown) => work({ query }),
}));
vi.mock('./runtime', () => ({ sandboxProvider: provider }));

import { checkpointUsage } from './lifecycle';
import { runSandboxMaintenance, sandboxStep } from './reconciler';

const id = '11111111-1111-4111-8111-111111111111';
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

function sandbox(change: Partial<SandboxRow> = {}): SandboxRow {
  return {
    id,
    account_id: '22222222-2222-4222-8222-222222222222',
    agent_id: '33333333-3333-4333-8333-333333333333',
    api_key_id: '44444444-4444-4444-8444-444444444444',
    name: 'pr-bot',
    provider_app_name: `ad-sbx-${id}`,
    provider_network: `ad-sbx-${id}`,
    provider_machine_id: 'm1',
    size: 'shared-2x-4g',
    status: 'running',
    error_code: null,
    error_message: null,
    mount_health: 'mounted',
    mount_health_updated_at: new Date(),
    pending_uploads: 0,
    conflicts_json: [],
    key_mode: 'ephemeral_seal',
    boot_token_hash: null,
    boot_public_key: null,
    pending_seal_json: null,
    idle_timeout_sec: 1800,
    expires_at: null,
    last_active_at: minutesAgo(60),
    created_at: minutesAgo(60),
    ...change,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  query.mockReset();
  provider.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('sandboxStep', () => {
  it.each<[string, Partial<SandboxRow>, string | undefined]>([
    ['healthy', {}, 'usage'],
    ['silent', { mount_health_updated_at: minutesAgo(6) }, 'heartbeat'],
    ['expired', { expires_at: minutesAgo(1) }, 'expire'],
    ['expired and stopped', { status: 'stopped', expires_at: minutesAgo(1) }, 'expire'],
    ['not expired yet', { status: 'stopped', expires_at: minutesAgo(-1) }, undefined],
    ['stopped', { status: 'stopped' }, undefined],
    ['deleting', { status: 'deleting' }, 'delete'],
    ['revoked, still to stop', { status: 'revoked', error_code: 'stop_pending' }, 'revoke'],
    ['revoked and stopped', { status: 'revoked' }, undefined],
    ['waiting too long for a seal', { status: 'awaiting_seal' }, 'boot_timeout'],
    [
      'waiting a while for a seal',
      { status: 'awaiting_seal', last_active_at: minutesAgo(5) },
      undefined,
    ],
    ['stuck stopping', { status: 'stopping' }, 'stop'],
    ['still flushing', { status: 'stopping', last_active_at: minutesAgo(1) }, undefined],
    [
      'being created',
      { status: 'creating', provider_machine_id: null, created_at: minutesAgo(2) },
      undefined,
    ],
    ['abandoned while created', { status: 'creating', provider_machine_id: null }, 'boot_timeout'],
  ])('%s', (_label, change, step) => expect(sandboxStep(sandbox(change))).toBe(step));
});

describe('checkpointUsage', () => {
  const open = (startedAt: string, checkpointedAt = startedAt) =>
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'u1',
          account_id: 'a1',
          started_at: new Date(startedAt),
          checkpointed_at: new Date(checkpointedAt),
        },
      ],
    });
  const client = { query } as unknown as PoolClient;

  it('splits at the UTC month boundary and leaves the new month open', async () => {
    open('2026-11-30T23:00:00Z');
    query.mockResolvedValue({ rows: [] });
    const at = new Date('2026-12-01T00:30:00Z');
    expect(await checkpointUsage(client, id, at)).toBe(5400);
    const boundary = new Date('2026-12-01T00:00:00Z');
    expect(query.mock.calls[1]![1]).toEqual(['u1', boundary, 3600, boundary]);
    expect(query.mock.calls[2]![1]).toEqual(['a1', id, '2026-12', boundary, at, 1800, null]);
  });

  it('closes the stretch, and never moves a checkpoint back', async () => {
    open('2026-12-10T10:00:00Z', '2026-12-10T11:00:00Z');
    query.mockResolvedValue({ rows: [] });
    expect(await checkpointUsage(client, id, new Date('2026-12-10T10:30:00Z'), true)).toBe(3600);
    const end = new Date('2026-12-10T11:00:00Z');
    expect(query.mock.calls[1]![1]).toEqual(['u1', end, 3600, end]);
  });

  it('does nothing when the sandbox was not running', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    expect(await checkpointUsage(client, id, new Date(), true)).toBe(0);
    expect(query).toHaveBeenCalledOnce();
  });
});

describe('runSandboxMaintenance', () => {
  it('needs no provider when there is nothing to do', async () => {
    query.mockResolvedValue({ rows: [] });
    await runSandboxMaintenance();
    expect(provider).not.toHaveBeenCalled();
  });

  it('retries a failed stop, tries every sandbox, and reports the failure', async () => {
    const fly = new InMemorySandboxProvider();
    const rows: SandboxRow[] = [];
    for (const sandboxId of [id, '55555555-5555-4555-8555-555555555555']) {
      const ref = await fly.create({
        sandboxId,
        image: 'i',
        size: 's',
        bootToken: 't',
        apiOrigin: 'https://agentdrive.xyz',
      });
      rows.push(
        sandbox({
          id: sandboxId,
          provider_app_name: ref.appName,
          provider_machine_id: ref.machineId,
          status: 'revoked',
          error_code: 'stop_pending',
        }),
      );
    }
    provider.mockReturnValue(fly);
    const cleared: unknown[] = [];
    query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (/ORDER BY random/u.test(sql)) return { rows };
      if (/^\s*UPDATE sandboxes SET error_code = NULL/u.test(sql)) cleared.push(params[0]);
      return { rows: rows.filter((row) => row.id === params[0]) };
    });
    fly.failNext('stop');
    await expect(runSandboxMaintenance()).rejects.toThrow('1 sandboxes');
    expect(cleared).toEqual([rows[1]!.id]);
    await runSandboxMaintenance();
    expect([...fly.machines.values()].map(({ state }) => state)).toEqual(['stopped', 'stopped']);
    expect(cleared).toContain(id);
  });
});
