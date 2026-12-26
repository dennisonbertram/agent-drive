import type { PoolClient } from 'pg';
import { ApiError } from '../api/errors';
import { lockBillingAccount, quoteState, type BillingState } from '../billing/ledger';
import { getPool, withTransaction } from '../db/client';
import { emitSandboxEvent } from './events';
import { periodMonth, splitSandboxUsage } from './policy';
import {
  sandboxAppName,
  type KeyMode,
  type MountHealth,
  type SandboxRef,
  type SandboxStatus,
} from './provider';
import { sandboxProvider } from './runtime';

// State changes shared by the API, account and key deletion, and the reconciler.
//
// Locks: a request locks the account row FOR UPDATE and then the sandbox row. A daemon callback
// takes the account row FOR KEY SHARE first, so the two never wait on each other in a cycle.
//
// Provider calls happen after the commit. A row in one of these states is retried by the
// reconciler until the provider has done its part:
//   deleting                                      destroy the app, then remove the row
//   revoked  with error_code = 'stop_pending'     stop the machine
//   stopping                                      stop the machine
//   stopping with error_code = 'delete_pending'   the same, then delete if the daemon confirmed that
//                                                 nothing was left unsaved

export type SandboxRow = {
  id: string;
  account_id: string;
  agent_id: string;
  api_key_id: string;
  name: string;
  provider_app_name: string | null;
  provider_network: string | null;
  provider_machine_id: string | null;
  size: string;
  status: SandboxStatus;
  error_code: string | null;
  error_message: string | null;
  mount_health: MountHealth;
  mount_health_updated_at: Date | null;
  pending_uploads: number;
  conflicts_json: unknown[];
  key_mode: KeyMode;
  boot_token_hash: string | null;
  boot_public_key: string | null;
  pending_seal_json: { epk: string; iv: string; ct: string } | null;
  idle_timeout_sec: number;
  expires_at: Date | null;
  /** Start of the last create, wake, stop or connect. Boot and stop timeouts count from it. */
  last_active_at: Date;
  created_at: Date;
};

/** A create request can still be talking to the provider for this long after the row appears. */
export const PROVISION_TIMEOUT_MS = 10 * 60_000;
/** A revoked key cannot upload anything, so there is no flush to wait for. */
const REVOKE_STOP_SEC = 10;

export const eventIds = (row: SandboxRow) => ({
  accountId: row.account_id,
  sandboxId: row.id,
  keyMode: row.key_mode,
});

export function sandboxRef(row: SandboxRow): SandboxRef {
  const appName = row.provider_app_name ?? sandboxAppName(row.id);
  return {
    appName,
    network: row.provider_network ?? appName,
    machineId: row.provider_machine_id ?? '',
  };
}

/** The create request may not have recorded its machine yet; removing the app now could race it. */
export const maybeProvisioning = (row: SandboxRow) =>
  !row.provider_machine_id && Date.now() - row.created_at.getTime() < PROVISION_TIMEOUT_MS;

export async function lockSandbox(client: PoolClient, accountId: string, sandboxId: string) {
  await lockBillingAccount(client, accountId, { allowDeleting: true });
  const { rows } = await client.query<SandboxRow>(
    'SELECT * FROM sandboxes WHERE id = $1 AND account_id = $2 FOR UPDATE',
    [sandboxId, accountId],
  );
  if (!rows[0]) throw new ApiError('not_found', 'Sandbox not found.');
  return rows[0];
}

/** What `assertSandboxAllowed` needs to know about an account, apart from its concurrency. */
export function sandboxAccount(state: BillingState) {
  const { plan, subscription_status: subscriptionStatus, spend_cap_cents: cap } = state.account;
  return {
    plan,
    subscriptionStatus,
    // Postgres returns bigint as text.
    spendCapCents: cap === null ? null : Number(cap),
    // The quote bills recorded time; a sandbox running now counts here too.
    totalCents: quoteState(state).totalCents - state.sandbox.cents + state.sandbox.liveCents,
  };
}

// ---------------------------------------------------------------- usage

export async function startUsage(client: PoolClient, row: SandboxRow, at: Date) {
  await client.query(
    `INSERT INTO sandbox_usage_events (account_id, sandbox_id, period_month, started_at, checkpointed_at)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (sandbox_id) WHERE ended_at IS NULL DO NOTHING`,
    [row.account_id, row.id, periodMonth(at), at],
  );
}

/**
 * Records running time up to `at`, with one row per UTC month, and closes the stretch when `end` is
 * set. Repeating it changes nothing. Returns the seconds in the open stretch.
 */
export async function checkpointUsage(
  client: PoolClient,
  sandboxId: string,
  at: Date,
  end = false,
): Promise<number> {
  const { rows } = await client.query<{
    id: string;
    account_id: string;
    started_at: Date;
    checkpointed_at: Date;
  }>(
    `SELECT id, account_id, started_at, checkpointed_at FROM sandbox_usage_events
      WHERE sandbox_id = $1 AND ended_at IS NULL FOR UPDATE`,
    [sandboxId],
  );
  const open = rows[0];
  if (!open) return 0;
  const until = at > open.checkpointed_at ? at : open.checkpointed_at;
  const [first, ...rest] = splitSandboxUsage(open.started_at, until);
  await client.query(
    `UPDATE sandbox_usage_events SET checkpointed_at = $2, billable_seconds = $3, ended_at = $4
      WHERE id = $1`,
    [
      open.id,
      first?.endedAt ?? until,
      first?.billableSeconds ?? 0,
      end || rest.length ? (first?.endedAt ?? until) : null,
    ],
  );
  for (const [index, part] of rest.entries())
    await client.query(
      `INSERT INTO sandbox_usage_events
         (account_id, sandbox_id, period_month, started_at, checkpointed_at, billable_seconds, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        open.account_id,
        sandboxId,
        part.periodMonth,
        part.startedAt,
        part.endedAt,
        part.billableSeconds,
        end || index < rest.length - 1 ? part.endedAt : null,
      ],
    );
  return [first, ...rest].reduce((total, part) => total + (part?.billableSeconds ?? 0), 0);
}

// ---------------------------------------------------------------- transitions (inside a transaction)

/** Ends everything the sandbox could still do: its API key, stored secret and daemon token. */
async function closeAccess(client: PoolClient, row: SandboxRow) {
  await client.query(
    'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 AND account_id = $2',
    [row.api_key_id, row.account_id],
  );
  await client.query('DELETE FROM sandbox_secrets WHERE sandbox_id = $1', [row.id]);
  await checkpointUsage(client, row.id, new Date(), true);
}

/** Follow with `finishDelete` after the commit. */
export async function beginDelete(client: PoolClient, row: SandboxRow) {
  await closeAccess(client, row);
  await client.query(
    `UPDATE sandboxes SET status = 'deleting', error_code = NULL, error_message = NULL,
        mount_health = 'unmounted', boot_token_hash = NULL, daemon_token_hash = NULL,
        boot_public_key = NULL, pending_seal_json = NULL
      WHERE id = $1`,
    [row.id],
  );
}

/**
 * Revokes the matching sandboxes and returns them. Follow with `stopRevoked` after the commit.
 * `agentId` matches sandboxes that run as the agent and those it created.
 */
export async function revokeSandboxes(
  client: PoolClient,
  accountId: string,
  match:
    | { sandboxId: string }
    | { agentId: string }
    | { apiKeyId: string }
    | { issuedByAgentId: string },
) {
  const issued =
    'api_key_id IN (SELECT id FROM api_keys WHERE account_id = $1 AND issued_by_agent_id = $2)';
  const [condition, value] =
    'sandboxId' in match
      ? ['id = $2', match.sandboxId]
      : 'agentId' in match
        ? [`(agent_id = $2 OR ${issued})`, match.agentId]
        : 'apiKeyId' in match
          ? ['api_key_id = $2', match.apiKeyId]
          : [issued, match.issuedByAgentId];
  const { rows } = await client.query<SandboxRow>(
    `SELECT * FROM sandboxes WHERE account_id = $1 AND ${condition}
        AND status NOT IN ('revoked', 'deleting') ORDER BY id FOR UPDATE`,
    [accountId, value],
  );
  for (const row of rows) {
    // A stopped machine needs no `stop_pending`, so a warning about unsaved files can stay.
    const stopped = row.status === 'stopped';
    const unsaved = stopped && row.error_code === 'unsaved_uploads';
    await closeAccess(client, row);
    await client.query(
      `UPDATE sandboxes SET status = 'revoked', error_code = $2, error_message = $3,
          mount_health = 'unmounted', boot_token_hash = NULL, daemon_token_hash = NULL,
          boot_public_key = NULL, pending_seal_json = NULL
        WHERE id = $1`,
      [
        row.id,
        unsaved ? row.error_code : stopped ? null : 'stop_pending',
        unsaved ? row.error_message : null,
      ],
    );
  }
  return rows;
}

const ERROR_MESSAGES: Record<string, string> = {
  mount_failed: 'The drive could not be mounted.',
  key_unseal_failed: 'The drive key could not be opened in the sandbox.',
  boot_timeout: 'The sandbox was not ready in time.',
  machine_lost: 'The sandbox machine stopped unexpectedly.',
  unsaved_uploads: 'The sandbox stopped before it confirmed that every file was uploaded.',
};

/**
 * Records that the machine has stopped or is about to. True when the sandbox is now `deleting`,
 * because it had expired or a delete was waiting for its uploads; then call `finishDelete`.
 */
export async function recordStopped(
  client: PoolClient,
  row: SandboxRow,
  outcome: {
    errorCode?: string;
    pendingUploads?: number;
    conflicts?: unknown[];
    /** When the machine really stopped, if that was not now. */
    at?: Date;
  } = {},
): Promise<boolean> {
  // A boot that never mounted cannot see what an earlier one left, so its report of nothing must not
  // replace those counts. The first heartbeat of a mounted drive does.
  const neverMounted = row.mount_health === 'unmounted';
  const leftBefore = neverMounted && (row.pending_uploads > 0 || row.conflicts_json.length > 0);
  const pendingUploads =
    (neverMounted && row.pending_uploads) || (outcome.pendingUploads ?? row.pending_uploads);
  const conflicts =
    neverMounted && row.conflicts_json.length
      ? row.conflicts_json
      : (outcome.conflicts ?? row.conflicts_json);
  const seconds = await checkpointUsage(client, row.id, outcome.at ?? new Date(), true);
  // Only the daemon's own final report shows that nothing is left. Without one, or when the mount
  // failed, the last counts can be older than the last write.
  const confirmed =
    outcome.pendingUploads !== undefined && outcome.conflicts !== undefined && !outcome.errorCode;
  const unsaved = !confirmed || pendingUploads > 0 || conflicts.length > 0;
  const deleteAsked = row.error_code === 'delete_pending';
  // Set when it was mounted, or when an earlier stop left the mark or counts and no mount has cleared
  // them. A clean report from a boot that never mounted says nothing about those older files.
  const mayHaveUnsaved =
    row.error_code === 'unsaved_uploads' || leftBefore || (!neverMounted && !confirmed);
  emitSandboxEvent('sandbox.stopped', { ...eventIds(row), durationSec: seconds });
  if ((row.expires_at && row.expires_at.getTime() <= Date.now()) || (deleteAsked && !unsaved)) {
    await beginDelete(client, row);
    return true;
  }
  const errorCode = deleteAsked || mayHaveUnsaved ? 'unsaved_uploads' : (outcome.errorCode ?? null);
  await client.query(
    `UPDATE sandboxes SET status = $2, error_code = $3, error_message = $4,
        mount_health = 'unmounted', mount_health_updated_at = now(), pending_uploads = $5,
        conflicts_json = $6::jsonb, boot_token_hash = NULL, daemon_token_hash = NULL,
        boot_public_key = NULL, pending_seal_json = NULL
      WHERE id = $1`,
    [
      row.id,
      outcome.errorCode ? 'error' : 'stopped',
      errorCode,
      errorCode && (ERROR_MESSAGES[errorCode] ?? 'The sandbox stopped with an error.'),
      pendingUploads,
      JSON.stringify(conflicts),
    ],
  );
  return false;
}

// ---------------------------------------------------------------- provider work (after the commit)

const halted = (state: string) => state === 'stopped' || state === 'destroyed';

/** Asks for a stop. A refusal is fine when the machine is not running anyway. */
export async function haltMachine(row: SandboxRow, timeoutSec?: number) {
  const provider = sandboxProvider();
  const ref = sandboxRef(row);
  try {
    await provider.stop(ref, timeoutSec);
  } catch (error) {
    if (!halted((await provider.inspect(ref)).state)) throw error;
  }
}

export async function machineHalted(row: SandboxRow) {
  return halted((await sandboxProvider().inspect(sandboxRef(row))).state);
}

/** Throws when the provider fails; the reconciler tries again. */
export async function stopRevoked(sandboxId: string) {
  const { rows } = await getPool().query<SandboxRow>(
    `SELECT * FROM sandboxes WHERE id = $1 AND status = 'revoked' AND error_code = 'stop_pending'`,
    [sandboxId],
  );
  const row = rows[0];
  if (!row || maybeProvisioning(row)) return;
  if (row.provider_machine_id) await haltMachine(row, REVOKE_STOP_SEC);
  else await sandboxProvider().destroy(sandboxRef(row));
  await getPool().query(
    `UPDATE sandboxes SET error_code = NULL
      WHERE id = $1 AND status = 'revoked' AND error_code = 'stop_pending'`,
    [sandboxId],
  );
}

/**
 * Destroys the provider's app and then removes the row, so a row exists for as long as a machine
 * might. Returns false while a create may still be running. Throws when the provider fails.
 */
export async function finishDelete(sandboxId: string, options: { createEnded?: boolean } = {}) {
  const { rows } = await getPool().query<SandboxRow>('SELECT * FROM sandboxes WHERE id = $1', [
    sandboxId,
  ]);
  const row = rows[0];
  if (!row) return true;
  if (row.status !== 'deleting' || (!options.createEnded && maybeProvisioning(row))) return false;
  await sandboxProvider().destroy(sandboxRef(row));
  const removed = await getPool().query(
    `DELETE FROM sandboxes WHERE id = $1 AND status = 'deleting'`,
    [sandboxId],
  );
  if (removed.rowCount) emitSandboxEvent('sandbox.deleted', eventIds(row));
  return true;
}

/** Runs provider work whose failure the reconciler will retry. Returns whether it succeeded. */
export async function attempt(work: () => Promise<unknown>) {
  try {
    return (await work()) !== false;
  } catch {
    // No detail: provider errors can name the account's resources.
    console.error('Sandbox provider call failed; it will be retried.');
    return false;
  }
}

/** Marks all of an account's sandboxes for destruction, inside the caller's transaction. */
export async function beginDeleteAll(client: PoolClient, accountId: string) {
  const { rows } = await client.query<SandboxRow>(
    `SELECT * FROM sandboxes WHERE account_id = $1 AND status <> 'deleting' ORDER BY id FOR UPDATE`,
    [accountId],
  );
  for (const row of rows) await beginDelete(client, row);
}

/** Throws unless every machine is gone: the account row must outlive them, or they are orphaned. */
export async function destroyAccountSandboxes(accountId: string) {
  await withTransaction(async (client) => {
    await lockBillingAccount(client, accountId, { allowDeleting: true });
    await beginDeleteAll(client, accountId);
  });
  const { rows } = await getPool().query<{ id: string }>(
    'SELECT id FROM sandboxes WHERE account_id = $1 ORDER BY id',
    [accountId],
  );
  for (const { id } of rows)
    if (!(await finishDelete(id))) throw new Error('A sandbox is still being removed.');
}
