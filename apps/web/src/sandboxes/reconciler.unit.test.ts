import type { PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxRow } from './lifecycle';
import { InMemorySandboxProvider } from './provider';

const { query, provider, billing } = vi.hoisted(() => ({
  query: vi.fn(),
  provider: vi.fn(),
  billing: { state: vi.fn(), totalCents: 0n },
}));
vi.mock('../billing/ledger', async (original) => ({
  ...(await original<typeof import('../billing/ledger')>()),
  billingState: billing.state,
  quoteState: () => ({ totalCents: billing.totalCents }),
}));
vi.mock('../db/client', () => ({
  getPool: () => ({ query }),
  withTransaction: (work: (client: unknown) => unknown) => work({ query }),
}));
vi.mock('./runtime', () => ({ sandboxProvider: provider }));

import { checkpointUsage, recordStopped } from './lifecycle';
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
  billing.state.mockReset();
  billing.totalCents = 0n;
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
    [
      'running, but its machine was never recorded',
      { provider_machine_id: null, expires_at: minutesAgo(1) },
      'boot_timeout',
    ],
    [
      'running, and its machine may still be recorded',
      { provider_machine_id: null, created_at: minutesAgo(2) },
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
        replayState: 'r',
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
    query.mockImplementation(async (sql: string, params: unknown[] = []) => {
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

  /** One sandbox with a live machine, on a database that remembers its status. */
  async function live(change: Partial<SandboxRow>, account: Record<string, unknown> = {}) {
    const fly = new InMemorySandboxProvider();
    const ref = await fly.create({
      sandboxId: id,
      image: 'i',
      size: 's',
      bootToken: 't',
      replayState: 'r',
      apiOrigin: 'https://agentdrive.xyz',
    });
    provider.mockReturnValue(fly);
    const row = sandbox({ provider_machine_id: ref.machineId, ...change });
    const paid = {
      account_id: row.account_id,
      plan: 'developer',
      subscription_status: 'active',
      spend_cap_cents: null,
      ...account,
    };
    billing.state.mockResolvedValue({ account: paid, sandbox: { cents: 0n, liveCents: 0n } });
    const usage: { at: Date; endedAt: Date | null }[] = [];
    query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const found = { rows: [row], rowCount: 1 };
      if (/SELECT DISTINCT s\.account_id/u.test(sql))
        return {
          rows: ['running', 'starting', 'awaiting_seal'].includes(row.status) ? [paid] : [],
        };
      // A copy, as a database returns. Check before `FROM sandbox_usage_events` because the
      // maintenance query contains an EXISTS subquery against `sandbox_usage_events`.
      if (/SELECT \* FROM sandboxes/u.test(sql)) return { rows: [{ ...row }], rowCount: 1 };
      if (/FROM accounts/u.test(sql)) return { rows: [{ id: row.account_id }], rowCount: 1 };
      if (/FROM sandbox_usage_events/u.test(sql))
        return {
          rows: [{ id: 'u1', started_at: new Date(), checkpointed_at: new Date() }],
        };
      if (/UPDATE sandbox_usage_events/u.test(sql))
        usage.push({ at: params[1] as Date, endedAt: params[3] as Date | null });
      if (/UPDATE sandboxes SET status = 'stopping'/u.test(sql)) {
        row.status = 'stopping';
        row.last_active_at = new Date();
        return found;
      }
      if (/UPDATE sandboxes SET status = 'deleting'/u.test(sql)) row.status = 'deleting';
      if (/UPDATE sandboxes SET status = \$2/u.test(sql)) {
        row.status = params[1] as SandboxRow['status'];
        row.error_code = params[2] as string | null;
      }
      return { rows: [], rowCount: 0 };
    });
    return { fly, row, usage, machine: () => fly.machines.get(ref.appName)?.state };
  }

  it.each<[string, Record<string, unknown>, bigint]>([
    ['a plan without sandboxes', { plan: 'free' }, 0n],
    ['no billing account', { plan: null, subscription_status: null }, 0n],
    ['a canceled subscription', { subscription_status: 'canceled' }, 0n],
    ['a spend cap that is reached', { spend_cap_cents: '2000' }, 2000n],
  ])('stops running sandboxes of an account with %s', async (_label, account, totalCents) => {
    for (const status of ['running', 'starting', 'awaiting_seal'] as const) {
      const run = await live({ status, last_active_at: minutesAgo(1) }, account);
      // billingState never returns a missing plan.
      if (!account.plan && 'plan' in account)
        billing.state.mockResolvedValue({
          account: { plan: 'free', subscription_status: null, spend_cap_cents: null },
          sandbox: { cents: 0n, liveCents: 0n },
        });
      billing.totalCents = totalCents;
      await runSandboxMaintenance();
      expect(run.row.status).toBe('stopping');
      expect(run.machine()).toBe('stopped');
    }
  });

  it('counts running time toward the cap, and leaves accounts below it alone', async () => {
    const run = await live({}, { spend_cap_cents: '2000', subscription_status: 'trialing' });
    billing.totalCents = 1999n;
    await runSandboxMaintenance();
    expect(run.row.status).toBe('running');
    const { account } = await billing.state();
    billing.state.mockResolvedValue({ account, sandbox: { cents: 0n, liveCents: 1n } });
    await runSandboxMaintenance();
    expect(run.row.status).toBe('stopping');
    expect(run.machine()).toBe('stopped');
  });

  it('takes no billing lock for a paid account without a cap', async () => {
    const run = await live({});
    await runSandboxMaintenance();
    expect(billing.state).not.toHaveBeenCalled();
    expect(run.machine()).toBe('started');
  });

  it('reports a stop that the provider refused, and leaves it to be tried again', async () => {
    const run = await live({}, { plan: 'free' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    run.fly.failNext('stop');
    await expect(runSandboxMaintenance()).rejects.toThrow('could not be reconciled');
    expect(run.row.status).toBe('stopping');
    expect(run.machine()).toBe('started');
    run.row.last_active_at = minutesAgo(4);
    await runSandboxMaintenance();
    expect(run.machine()).toBe('stopped');
    expect(run.row.status).toBe('stopped');
  });

  it('stops a live machine that has been silent for 15 minutes, billing up to the stop', async () => {
    const run = await live({ mount_health_updated_at: minutesAgo(14) });
    await runSandboxMaintenance();
    expect(run.row.status).toBe('running');
    expect(run.machine()).toBe('started');

    run.row.mount_health_updated_at = minutesAgo(16);
    await runSandboxMaintenance();
    expect(run.row.status).toBe('stopping');
    expect(run.machine()).toBe('stopped');
    expect(run.usage).toEqual([]);

    // The daemon never reports, so a later pass confirms the stop.
    run.row.last_active_at = minutesAgo(4);
    const before = Date.now();
    await runSandboxMaintenance();
    expect(run.row.status).toBe('stopped');
    expect(run.usage).toHaveLength(1);
    expect(run.usage[0]!.endedAt!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('keeps a sandbox whose delete never got a final report', async () => {
    const run = await live({
      status: 'stopping',
      error_code: 'delete_pending',
      last_active_at: minutesAgo(4),
    });
    await runSandboxMaintenance();
    expect(run.row).toMatchObject({ status: 'stopped', error_code: 'unsaved_uploads' });
    expect(run.machine()).toBe('stopped');
  });

  it('never stops a sandbox that was woken after it was listed', async () => {
    const run = await live({ status: 'stopping', last_active_at: minutesAgo(4) });
    const inspect = run.fly.inspect.bind(run.fly);
    vi.spyOn(run.fly, 'inspect').mockImplementationOnce(async (ref) => {
      const state = await inspect(ref);
      run.row.status = 'starting';
      run.row.last_active_at = new Date();
      return state;
    });
    const stop = vi.spyOn(run.fly, 'stop');
    await runSandboxMaintenance();
    expect(stop).not.toHaveBeenCalled();
    expect(run.machine()).toBe('started');
    expect(run.row.status).toBe('starting');
  });

  it('destroys a running sandbox whose machine was never recorded, and closes its usage', async () => {
    const run = await live({ provider_machine_id: null });
    await runSandboxMaintenance();
    expect(run.row.status).toBe('deleting');
    expect(run.machine()).toBeUndefined();
    expect(run.usage).toEqual([expect.objectContaining({ endedAt: expect.any(Date) })]);
  });

  it('marks unsaved files after any unconfirmed stop of a mounted sandbox', async () => {
    const clean = { pendingUploads: 0, conflicts: [] };
    const client = { query } as unknown as PoolClient;
    const unmounted = { mount_health: 'unmounted' } as const;
    const marked = { ...unmounted, error_code: 'unsaved_uploads' };
    const cases: [
      Partial<SandboxRow>,
      Parameters<typeof recordStopped>[2],
      Pick<SandboxRow, 'status' | 'error_code'>,
    ][] = [
      [{}, clean, { status: 'stopped', error_code: null }],
      [{}, {}, { status: 'stopped', error_code: 'unsaved_uploads' }],
      [{ mount_health: 'degraded' }, {}, { status: 'stopped', error_code: 'unsaved_uploads' }],
      [{}, { errorCode: 'machine_lost' }, { status: 'error', error_code: 'unsaved_uploads' }],
      [unmounted, { errorCode: 'boot_timeout' }, { status: 'error', error_code: 'boot_timeout' }],
      // Woken after an unconfirmed stop, and stopped again before it mounted.
      [marked, clean, { status: 'stopped', error_code: 'unsaved_uploads' }],
    ];
    for (const [change, outcome, expected] of cases) {
      const run = await live({ status: 'stopping', ...change });
      expect(await recordStopped(client, { ...run.row }, outcome)).toBe(false);
      expect(run.row).toMatchObject(expected);
    }
  });

  it('deletes only after a clean final report', async () => {
    const clean = { pendingUploads: 0, conflicts: [] };
    const client = { query } as unknown as PoolClient;
    const cases: [Parameters<typeof recordStopped>[2], boolean][] = [
      [clean, true],
      [{}, false],
      [{ ...clean, pendingUploads: 1 }, false],
      [{ ...clean, conflicts: ['/a'] }, false],
      [{ ...clean, errorCode: 'mount_failed' }, false],
    ];
    for (const [outcome, deleted] of cases) {
      const run = await live({ status: 'stopping', error_code: 'delete_pending' });
      expect(await recordStopped(client, { ...run.row }, outcome)).toBe(deleted);
      expect(run.row.error_code).toBe(deleted ? 'delete_pending' : 'unsaved_uploads');
    }
  });
});
