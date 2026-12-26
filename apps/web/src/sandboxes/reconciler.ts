import type { PoolClient } from 'pg';
import { ApiError } from '../api/errors';
import { billingState } from '../billing/ledger';
import type { PlanName } from '../billing/policy';
import { getPool, withTransaction } from '../db/client';
import {
  attempt,
  beginDelete,
  checkpointUsage,
  finishDelete,
  haltMachine,
  lockSandbox,
  machineHalted,
  maybeProvisioning,
  PROVISION_TIMEOUT_MS,
  recordStopped,
  sandboxAccount,
  stopRevoked,
  type SandboxRow,
} from './lifecycle';
import { assertSandboxAllowed, CONCURRENT_STATUSES } from './policy';
import type { SandboxStatus } from './provider';

/** From create or wake until the drive is mounted. Waiting for a seal is not billed, so it is short. */
const BOOT_TIMEOUT_MS = 15 * 60_000;
/** The daemon has 120 seconds to flush and unmount. */
const STOP_TIMEOUT_MS = 3 * 60_000;
/** The daemon reports every 15 seconds. */
const HEARTBEAT_TIMEOUT_MS = 5 * 60_000;
/** A live machine that has been silent this long is stopped, or it would run unbilled for good. */
const SILENT_TIMEOUT_MS = 15 * 60_000;
/** Leaves room for one slow provider call within the cron route's 300 seconds. */
const RUN_BUDGET_MS = 200_000;
// ponytail: one bounded, sequential pass; Fly allows about one change per second. Add leases and
// parallel workers if a backlog stays above this.
const BATCH = 100;

const older = (at: Date | null, ms: number, now: number) => !at || now - at.getTime() > ms;

type Step = 'delete' | 'revoke' | 'expire' | 'boot_timeout' | 'stop' | 'heartbeat' | 'usage';

/** What this sandbox needs now, if anything. */
export function sandboxStep(row: SandboxRow, now = Date.now()): Step | undefined {
  const { status } = row;
  if (status === 'deleting') return 'delete';
  if (maybeProvisioning(row) && status !== 'error' && status !== 'stopped') return undefined;
  // The create request died before it recorded the machine, even if the daemon got as far as running.
  if (!row.provider_machine_id && CONCURRENT_STATUSES.includes(status)) return 'boot_timeout';
  if (row.expires_at && row.expires_at.getTime() <= now && status !== 'stopping') return 'expire';
  if (status === 'revoked') return row.error_code === 'stop_pending' ? 'revoke' : undefined;
  if (status === 'creating')
    return older(row.created_at, PROVISION_TIMEOUT_MS, now) ? 'boot_timeout' : undefined;
  if (status === 'starting' || status === 'awaiting_seal')
    return older(row.last_active_at, BOOT_TIMEOUT_MS, now) ? 'boot_timeout' : undefined;
  if (status === 'stopping')
    return older(row.last_active_at, STOP_TIMEOUT_MS, now) ? 'stop' : undefined;
  if (status === 'running')
    return older(row.mount_health_updated_at, HEARTBEAT_TIMEOUT_MS, now) ? 'heartbeat' : 'usage';
  return undefined;
}

/** Runs `change` on the locked row, unless the sandbox moved on since it was listed. */
function whileStill<T>(
  row: SandboxRow,
  statuses: SandboxStatus[],
  change: (client: PoolClient, current: SandboxRow) => Promise<T>,
) {
  return withTransaction(async (client) => {
    const current = await lockSandbox(client, row.account_id, row.id);
    // A wake in between starts a new boot, which the old finding says nothing about.
    if (
      !statuses.includes(current.status) ||
      current.last_active_at.getTime() !== row.last_active_at.getTime()
    )
      return undefined;
    return change(client, current);
  });
}

const markStopping = (client: PoolClient, sandboxId: string) =>
  client.query(`UPDATE sandboxes SET status = 'stopping', last_active_at = now() WHERE id = $1`, [
    sandboxId,
  ]);

async function reconcile(row: SandboxRow, step: Step) {
  switch (step) {
    case 'delete':
      await finishDelete(row.id);
      return;
    case 'revoke':
      await stopRevoked(row.id);
      return;
    case 'expire': {
      // A running sandbox flushes its uploads first; recordStopped then sees that it has expired.
      const stopping = await whileStill(row, [row.status], async (client, current) => {
        if (current.status !== 'running') {
          await beginDelete(client, current);
          return false;
        }
        await markStopping(client, row.id);
        return true;
      });
      if (stopping === true) await haltMachine(row);
      if (stopping === false) await finishDelete(row.id);
      return;
    }
    case 'boot_timeout': {
      if (!row.provider_machine_id) {
        // Nothing can stop or wake it, and its app may or may not exist. This also closes its usage.
        const marked = await whileStill(row, [row.status], async (client, current) => {
          if (current.provider_machine_id) return false;
          await beginDelete(client, current);
          return true;
        });
        if (marked) await finishDelete(row.id);
        return;
      }
      const expired = await whileStill(row, [row.status], async (client, current) => {
        // `stopping` until the provider confirms, so a failed stop is tried again.
        await client.query(
          `UPDATE sandboxes SET status = 'stopping',
              error_code = CASE WHEN error_code = 'unsaved_uploads' THEN error_code
                                ELSE 'boot_timeout' END,
              boot_token_hash = NULL, daemon_token_hash = NULL, boot_public_key = NULL, pending_seal_json = NULL
            WHERE id = $1`,
          [current.id],
        );
        return true;
      });
      if (expired) await finishStop({ ...row, status: 'stopping' });
      return;
    }
    case 'stop':
      await finishStop(row);
      return;
    case 'heartbeat': {
      if (!(await machineHalted(row))) {
        // It may only be unable to reach us for a while, so it gets some time to come back.
        const silent = await whileStill(row, ['running'], async (client, current) => {
          const lastSeen = current.mount_health_updated_at ?? current.last_active_at;
          if (!older(lastSeen, SILENT_TIMEOUT_MS, Date.now())) return false;
          await markStopping(client, current.id);
          return true;
        });
        // Billed until the stop is confirmed, by the daemon or by a later `stop` step.
        if (silent) await haltMachine(row);
        return;
      }
      const deleted = await whileStill(row, ['running'], (client, current) =>
        older(current.mount_health_updated_at, HEARTBEAT_TIMEOUT_MS, Date.now())
          ? recordStopped(client, current, {
              errorCode: 'machine_lost',
              ...(current.mount_health_updated_at ? { at: current.mount_health_updated_at } : {}),
            })
          : Promise.resolve(false),
      );
      if (deleted) await finishDelete(row.id);
      return;
    }
    case 'usage':
      // Up to the last report, so time after a crash is never billed.
      await whileStill(row, ['running'], async (client, current) => {
        if (current.mount_health_updated_at)
          await checkpointUsage(client, current.id, current.mount_health_updated_at);
      });
  }
}

/** Stops the machine if it still runs, then records the stop that the daemon never reported. */
async function finishStop(row: SandboxRow) {
  if (!(await machineHalted(row))) {
    // The daemon may have reported its stop, and the owner woken it, since the row was listed. The
    // row lock is held during the call, so that a wake waits and its start comes after this stop.
    // Only this row: an account lock would hold up every write of the account.
    const asked = await withTransaction(async (client) => {
      const { rows } = await client.query<SandboxRow>(
        'SELECT * FROM sandboxes WHERE id = $1 FOR UPDATE',
        [row.id],
      );
      const current = rows[0];
      if (
        current?.status !== 'stopping' ||
        current.last_active_at.getTime() !== row.last_active_at.getTime()
      )
        return false;
      await haltMachine(current);
      return true;
    });
    if (!asked) return;
    if (!(await machineHalted(row))) return; // Still flushing; the next run looks again.
  }
  const deleted = await whileStill(row, ['stopping'], (client, current) =>
    recordStopped(
      client,
      current,
      current.error_code === 'boot_timeout' ? { errorCode: 'boot_timeout' } : {},
    ),
  );
  if (deleted) await finishDelete(row.id);
}

type PaidAccount = {
  account_id: string;
  plan: PlanName | null;
  subscription_status: string | null;
  spend_cap_cents: string | null;
};

/** False when the account could not start a sandbox now: its plan ended or its cap is reached. */
function mayRun(account: Omit<Parameters<typeof assertSandboxAllowed>[0], 'concurrent'>) {
  try {
    assertSandboxAllowed({ ...account, concurrent: 0 });
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'payment_required') return false;
    throw error;
  }
}

/** Stops an account's sandboxes if it may no longer run them. Each one uploads what is left first. */
async function enforceAccount(account: PaidAccount) {
  // Most accounts end here, without a lock or a quote.
  if (
    account.spend_cap_cents === null &&
    mayRun({
      plan: account.plan ?? 'free',
      subscriptionStatus: account.subscription_status,
      spendCapCents: null,
      totalCents: 0n,
    })
  )
    return 0;
  const stopping = await withTransaction(async (client) => {
    const state = await billingState(client, account.account_id, undefined, {
      allowDeleting: true,
    });
    if (mayRun(sandboxAccount(state))) return [];
    // Without a machine ID the create is still running; the next pass finds it.
    const { rows } = await client.query<SandboxRow>(
      `UPDATE sandboxes SET status = 'stopping', last_active_at = now()
        WHERE account_id = $1 AND status IN ('running', 'starting', 'awaiting_seal')
          AND provider_machine_id IS NOT NULL
        RETURNING *`,
      [account.account_id],
    );
    return rows;
  });
  let failed = 0;
  // One refusal must not leave the others running. The `stop` step tries a failed one again.
  for (const row of stopping) if (!(await attempt(() => haltMachine(row)))) failed += 1;
  return failed;
}

/**
 * Finishes provider work that failed, enforces plans, spend caps, expiry and timeouts, and
 * checkpoints usage. Safe to run twice at once. Every sandbox is tried; it throws at the end if any
 * failed.
 */
export async function runSandboxMaintenance() {
  const startedAt = Date.now();
  let failed = 0;
  const { rows: accounts } = await getPool().query<PaidAccount>(
    `SELECT DISTINCT s.account_id, b.plan, b.subscription_status, b.spend_cap_cents
       FROM sandboxes s LEFT JOIN billing_accounts b ON b.account_id = s.account_id
      WHERE s.status IN ('running', 'starting', 'awaiting_seal')`,
  );
  for (const account of accounts) {
    // Half, so that a slow provider here cannot hold back the work below.
    if (Date.now() - startedAt > RUN_BUDGET_MS / 2) break;
    try {
      failed += await enforceAccount(account);
    } catch {
      failed += 1;
    }
  }
  const { rows } = await getPool().query<SandboxRow>(
    `SELECT * FROM sandboxes
      WHERE status IN ('deleting', 'creating', 'starting', 'awaiting_seal', 'stopping')
         OR (status = 'revoked' AND error_code = 'stop_pending')
         OR expires_at <= now()
         OR (status = 'running' AND (
              provider_machine_id IS NULL
              OR mount_health_updated_at IS NULL
              OR mount_health_updated_at < now() - interval '5 minutes'
              OR EXISTS (SELECT 1 FROM sandbox_usage_events u
                          WHERE u.sandbox_id = sandboxes.id AND u.ended_at IS NULL
                            AND (u.checkpointed_at < now() - interval '1 hour'
                                 OR u.period_month <> to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')))))
      ORDER BY random() LIMIT $1`, // So sandboxes that keep failing cannot hold back the rest.
    [BATCH],
  );
  for (const row of rows) {
    if (Date.now() - startedAt > RUN_BUDGET_MS) break;
    const step = sandboxStep(row);
    if (!step) continue;
    try {
      await reconcile(row, step);
    } catch {
      failed += 1;
    }
  }
  if (failed) throw new Error(`${failed} sandboxes or accounts could not be reconciled.`);
}
