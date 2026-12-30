import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { billingState, enforceWriteBudget, lockBillingAccount } from '../../billing/ledger';
import { monthBounds, PLANS, type PlanName } from '../../billing/policy';
import { getPool, withTransaction } from '../../db/client';
import { sandboxMonth } from '../../sandboxes/billing';
import { emitSandboxEvent } from '../../sandboxes/events';
import {
  attempt,
  beginDelete,
  eventIds,
  finishDelete,
  haltMachine,
  lockSandbox,
  revokeSandboxes,
  sandboxAccount,
  sandboxRef,
  stopRevoked,
  type SandboxRow,
} from '../../sandboxes/lifecycle';
import {
  assertSandboxAllowed,
  assertSandboxTotal,
  CONCURRENT_STATUSES,
  periodMonth,
  SANDBOX_PLANS,
  sandboxIdleTimeout,
  sandboxIncludedHours,
  sandboxKeyGrant,
  sandboxName,
  sandboxTtl,
  sandboxWritePaths,
} from '../../sandboxes/policy';
import type { SandboxSecret } from '../../sandboxes/kms';
import type { KeyMode, SandboxRef } from '../../sandboxes/provider';
import {
  sandboxImageConfig,
  sandboxProvider,
  sandboxRouter,
  sandboxSecretCipher,
} from '../../sandboxes/runtime';
import { deriveReplayState, signSandboxTicket, TICKET_SECONDS } from '../../sandboxes/ticket';
import { ApiError } from '../errors';
import { assertKeyLive } from '../live-key';
import {
  assertDelegation,
  decodeCursor,
  encodeCursor,
  fixedBytesField,
  jsonBody,
  objectBody,
  onlyFields,
  page,
  readBoundedBodyBytes,
  sealedSlotField,
  stringField,
  uuid,
} from '../validation';

const SIZE = 'shared-2x-4g';

type Caller = {
  keyId: string | null;
  accountId: string;
  agentId: string;
  scopes: string[];
  writePaths: string[];
  driveIds: string[];
};

type ViewRow = SandboxRow & {
  drive_id: string | null;
  drive_name: string | null;
  read_only: boolean | null;
  write_paths: string[] | null;
  dedicated_drive: boolean | null;
  mount_path: string | null;
  key_scopes: string[];
  key_write_paths: string[];
  issued_by_agent_id: string | null;
  running_since: Date | null;
};

const VIEW_SQL = `
  SELECT s.*, sd.drive_id, d.name AS drive_name, sd.read_only, sd.write_paths, sd.dedicated_drive,
         sd.mount_path, k.scopes AS key_scopes, k.write_paths AS key_write_paths,
         k.issued_by_agent_id,
         (SELECT min(u.started_at) FROM sandbox_usage_events u
           WHERE u.sandbox_id = s.id AND u.ended_at IS NULL) AS running_since
    FROM sandboxes s
    JOIN api_keys k ON k.id = s.api_key_id
    LEFT JOIN sandbox_drives sd ON sd.sandbox_id = s.id
    LEFT JOIN drives d ON d.id = sd.drive_id`;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const secretToken = () => randomBytes(32).toString('base64url');
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const unavailable = (message: string) => new ApiError('internal_error', message, 503);

/** The console and `manage` keys act for the whole account. */
const fullAccount = (auth: Caller) => auth.scopes.includes('manage');

/** Never includes a token hash or a pending seal. */
function output(row: ViewRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    agentId: row.agent_id,
    drive: row.drive_id && { id: row.drive_id, name: row.drive_name },
    mountPath: row.mount_path,
    readOnly: row.read_only,
    writePaths: row.write_paths,
    dedicatedDrive: row.dedicated_drive,
    keyMode: row.key_mode,
    size: row.size,
    ...(row.status === 'awaiting_seal' ? { bootPublicKey: row.boot_public_key } : {}),
    mountHealth: row.mount_health,
    mountHealthUpdatedAt: row.mount_health_updated_at,
    pendingUploads: row.pending_uploads,
    conflicts: row.conflicts_json,
    idleTimeoutSec: row.idle_timeout_sec,
    expiresAt: row.expires_at,
    runningSince: row.running_since,
    lastActiveAt: row.last_active_at,
    createdAt: row.created_at,
  };
}

/** A delegate key reaches only sandboxes on its own drives; others look like they do not exist. */
async function visible(auth: Caller, sandboxId: string): Promise<ViewRow> {
  const { rows } = await getPool().query<ViewRow>(
    `${VIEW_SQL} WHERE s.id = $1 AND s.account_id = $2`,
    [sandboxId, auth.accountId],
  );
  const row = rows[0];
  if (!row || !(fullAccount(auth) || (row.drive_id && auth.driveIds.includes(row.drive_id))))
    throw new ApiError('not_found', 'Sandbox not found.');
  return row;
}

/** A shell has the sandbox's own access, so a delegate key must already hold all of it. */
function assertHoldsAccess(
  auth: Caller,
  driveId: string,
  grant: { scopes: string[]; writePaths: string[] },
) {
  if (fullAccount(auth)) return;
  assertDelegation(auth, {
    driveIds: [driveId],
    scopes: grant.scopes,
    // A key that cannot write anywhere has no write path to compare.
    writePaths: grant.scopes.includes('write') ? grant.writePaths : auth.writePaths,
  });
}

/** Holding the drive is not enough: a shell, seal, stop or wake would take over someone else's. */
function assertCanUse(auth: Caller, row: ViewRow) {
  if (!fullAccount(auth) && row.issued_by_agent_id !== auth.agentId)
    throw new ApiError(
      'permission_denied',
      'A delegate key can use only the sandboxes it created.',
    );
  assertHoldsAccess(auth, row.drive_id ?? '', {
    scopes: row.key_scopes,
    writePaths: row.key_write_paths,
  });
}

/** A stored drive key outlives any one boot, so only the account decides whether to keep one. */
function assertManagesUnattended(auth: Caller) {
  if (!fullAccount(auth))
    throw new ApiError('permission_denied', 'Changing unattended wake needs the manage scope.');
}

function assertCanRemove(auth: Caller, row: ViewRow) {
  if (fullAccount(auth) || (row.issued_by_agent_id === auth.agentId && row.expires_at)) return;
  throw new ApiError(
    'permission_denied',
    'A delegate key can revoke or delete only the sandboxes it created with a ttlSec.',
  );
}

async function usage(accountId: string) {
  const now = new Date();
  const { liveSeconds } = await sandboxMonth(getPool(), accountId, now);
  const { rows } = await getPool().query<{
    plan: PlanName | null;
    base_cents: string | null;
    concurrent: number;
  }>(
    `SELECT (SELECT plan FROM billing_accounts WHERE account_id = $1) AS plan,
            (SELECT base_cents::text FROM billing_periods
              WHERE account_id = $1 AND period_start = $3) AS base_cents,
            (SELECT count(*)::int FROM sandboxes
              WHERE account_id = $1 AND status = ANY($2::text[])) AS concurrent`,
    [accountId, CONCURRENT_STATUSES, monthBounds(now).start],
  );
  const plan = rows[0]!.plan ?? 'free';
  // A downgrade keeps the month's paid hours. An upgrade may not be in the snapshot yet.
  const baseCents = Math.max(Number(rows[0]!.base_cents ?? 0), PLANS[plan].baseCents);
  return {
    periodMonth: periodMonth(now),
    hoursUsed: Math.round((liveSeconds / 3600) * 100) / 100,
    hoursLimit: sandboxIncludedHours(baseCents),
    concurrent: rows[0]!.concurrent,
    maxConcurrent: SANDBOX_PLANS[plan]?.maxConcurrent ?? 0,
  };
}

/**
 * Checks plan, spend cap and concurrency, and for a create (no `exceptId`) the total too. Locks the
 * account, so two requests cannot both pass.
 */
async function assertAllowed(client: PoolClient, accountId: string, exceptId: string | null) {
  const state = await billingState(client, accountId);
  const { rows } = await client.query<{ concurrent: number; total: number }>(
    `SELECT count(*) FILTER (WHERE status = ANY($2::text[]))::int AS concurrent,
            count(*) FILTER (WHERE status <> 'deleting')::int AS total
       FROM sandboxes WHERE account_id = $1 AND id IS DISTINCT FROM $3::uuid`,
    [accountId, CONCURRENT_STATUSES, exceptId],
  );
  const { concurrent, total } = rows[0]!;
  const { maxConcurrent } = assertSandboxAllowed({ ...sandboxAccount(state), concurrent });
  if (exceptId === null) assertSandboxTotal(maxConcurrent, total);
}

function idempotencyKey(request: Request) {
  const value = request.headers.get('idempotency-key');
  if (value !== null && !/^[\x21-\x7e]{1,128}$/u.test(value))
    throw new ApiError(
      'validation_error',
      'Idempotency-Key must be 1 to 128 printable characters without spaces.',
    );
  return value;
}

function parseCreate(body: Record<string, unknown>, delegated: boolean) {
  onlyFields(body, [
    'name',
    'driveId',
    'newDrive',
    'readOnly',
    'writePath',
    'keyMode',
    'unattendedDriveKey',
    'ttlSec',
    'idleTimeoutSec',
  ]);
  const name = sandboxName(body.name);
  if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean')
    throw new ApiError('validation_error', 'readOnly must be a boolean.');
  const readOnly = body.readOnly === true;
  const keyMode = (body.keyMode ?? 'ephemeral_seal') as KeyMode;
  if (keyMode !== 'ephemeral_seal' && keyMode !== 'unattended_bundle')
    throw new ApiError(
      'validation_error',
      'keyMode must be "ephemeral_seal" or "unattended_bundle".',
    );
  if ((keyMode === 'unattended_bundle') !== (body.unattendedDriveKey !== undefined))
    throw new ApiError(
      'validation_error',
      'Pass unattendedDriveKey together with keyMode "unattended_bundle".',
    );
  if ((body.driveId === undefined) === (body.newDrive === undefined))
    throw new ApiError('validation_error', 'Pass either driveId or newDrive.');
  let newDrive;
  if (body.newDrive !== undefined) {
    const input = objectBody(body.newDrive);
    onlyFields(input, ['driveId', 'name', 'accountKeyId', 'sealedAccountSlot'], 'newDrive');
    newDrive = {
      // Chosen by the client: the account slot is encrypted for this exact drive ID.
      id: uuid(stringField(input, 'driveId', { required: true }), 'newDrive.driveId').toLowerCase(),
      name: stringField(input, 'name', { required: true, max: 128 })!,
      accountKeyId: uuid(
        stringField(input, 'accountKeyId', { required: true }),
        'newDrive.accountKeyId',
      ),
      sealed: sealedSlotField(input.sealedAccountSlot),
    };
  }
  const writePaths = sandboxWritePaths({
    name,
    writePath: body.writePath,
    readOnly,
    dedicatedDrive: !!newDrive,
  });
  return {
    name,
    readOnly,
    newDrive,
    keyMode,
    unattendedDriveKey:
      body.unattendedDriveKey === undefined
        ? undefined
        : fixedBytesField(body.unattendedDriveKey, 'unattendedDriveKey', 32),
    driveId:
      newDrive?.id ??
      uuid(stringField(body, 'driveId', { required: true }), 'driveId').toLowerCase(),
    writePaths,
    grant: sandboxKeyGrant({ writePaths, readOnly }),
    ttlSec: sandboxTtl(body.ttlSec, delegated),
    idleTimeoutSec: sandboxIdleTimeout(body.idleTimeoutSec),
  };
}
type CreateInput = ReturnType<typeof parseCreate>;

async function insertDrive(
  client: PoolClient,
  accountId: string,
  drive: NonNullable<CreateInput['newDrive']>,
) {
  await enforceWriteBudget(client, accountId, { drives: 1n });
  const key = await client.query<{ id: string }>(
    'SELECT id FROM account_keys WHERE account_id = $1 FOR UPDATE',
    [accountId],
  );
  if (!key.rows[0]) throw new ApiError('conflict', 'The account has no account key yet.');
  if (key.rows[0].id !== drive.accountKeyId)
    throw new ApiError('conflict', 'The account key changed. Fetch it again and reseal.');
  const inserted = await client.query(
    'INSERT INTO drives (id, account_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [drive.id, accountId, drive.name],
  );
  if (!inserted.rowCount)
    throw new ApiError('conflict', 'A drive with this name or ID already exists.');
  await client.query(
    `INSERT INTO account_key_slots (drive_id, account_id, account_key_id, format, sealed)
     VALUES ($1, $2, $3, 1, $4::jsonb)`,
    [drive.id, accountId, drive.accountKeyId, JSON.stringify(drive.sealed)],
  );
}

/**
 * Creates the folders a sandbox may write, and their parents, on an existing drive. The sandbox's
 * own key cannot: `/sandboxes` is outside its write path. The caller holds the drive row lock.
 */
async function ensureWriteFolders(client: PoolClient, driveId: string, writePaths: string[]) {
  const folders = [
    ...new Set(
      writePaths
        .filter((path) => path !== '/')
        .flatMap((path) =>
          path
            .split('/')
            .slice(1)
            .map((_, index, parts) => `/${parts.slice(0, index + 1).join('/')}`),
        ),
    ),
  ];
  if (!folders.length) return;
  const file = await client.query<{ path: string }>(
    `SELECT path FROM files
      WHERE drive_id = $1 AND deleted_at IS NULL AND path = ANY($2::text[]) LIMIT 1`,
    [driveId, folders],
  );
  if (file.rows[0])
    throw new ApiError(
      'conflict',
      `The sandbox needs a folder at ${file.rows[0].path}, but a file is there.`,
    );
  await client.query(
    `INSERT INTO drive_directories (drive_id, path) SELECT $1::uuid, unnest($2::text[])
     ON CONFLICT (drive_id, path) DO NOTHING`,
    [driveId, folders],
  );
}

/** The sandbox an earlier request with this key created, if any. */
async function findReplay(
  client: PoolClient,
  auth: Caller,
  input: CreateInput,
  key: string | null,
): Promise<string | undefined> {
  if (!key) return undefined;
  const { rows } = await client.query<ViewRow>(
    `${VIEW_SQL} WHERE s.account_id = $1 AND s.idempotency_key = $2`,
    [auth.accountId, key],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (
    row.name !== input.name ||
    row.drive_id !== input.driveId ||
    row.key_mode !== input.keyMode ||
    row.read_only !== input.readOnly ||
    row.idle_timeout_sec !== input.idleTimeoutSec ||
    JSON.stringify(row.write_paths) !== JSON.stringify(input.writePaths)
  )
    throw new ApiError('conflict', 'This Idempotency-Key was used for a different sandbox.');
  if (row.status === 'deleting')
    throw new ApiError('conflict', 'This sandbox is being removed. Try again shortly.');
  return row.id;
}

async function storeSecret(client: PoolClient, sandboxId: string, secret: SandboxSecret) {
  await client.query(
    `INSERT INTO sandbox_secrets (sandbox_id, kms_key_id, ciphertext) VALUES ($1, $2, $3)
     ON CONFLICT (sandbox_id) DO UPDATE
       SET kms_key_id = EXCLUDED.kms_key_id, ciphertext = EXCLUDED.ciphertext, created_at = now()`,
    [sandboxId, secret.kmsKeyId, secret.ciphertext],
  );
}

/** Adds the sandbox with its own agent, machine and API key, after every check has passed. */
async function insertSandbox(
  client: PoolClient,
  auth: Caller,
  input: CreateInput,
  options: {
    sandboxId: string;
    image: string;
    bootToken: string;
    idempotencyKey: string | null;
    secret: SandboxSecret | undefined;
  },
): Promise<void> {
  const { accountId } = auth;
  const { sandboxId } = options;
  await assertAllowed(client, accountId, null);
  const taken = await client.query('SELECT 1 FROM sandboxes WHERE account_id = $1 AND name = $2', [
    accountId,
    input.name,
  ]);
  if (taken.rowCount)
    throw new ApiError('conflict', `A sandbox named "${input.name}" already exists.`);
  if (input.newDrive) await insertDrive(client, accountId, input.newDrive);
  else {
    const drive = await client.query(
      'SELECT 1 FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
      [input.driveId, accountId],
    );
    if (!drive.rowCount) throw new ApiError('not_found', 'Drive not found.');
    await ensureWriteFolders(client, input.driveId, input.writePaths);
  }
  // The agent outlives the sandbox, because file versions refer to it, so a name can come back.
  const identity = `sandbox:${input.name}`;
  const agentId = (
    await client.query<{ id: string }>(
      `INSERT INTO agents (account_id, name) VALUES ($1, $2)
       ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [accountId, identity],
    )
  ).rows[0]!.id;
  const machineId = (
    await client.query<{ id: string }>(
      `INSERT INTO machines (account_id, agent_id, name) VALUES ($1, $2, $3)
       ON CONFLICT (account_id, agent_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [accountId, agentId, identity],
    )
  ).rows[0]!.id;
  // Nobody knows this token. The daemon gets a fresh one with its seal, so none is ever stored.
  const keyId = (
    await client.query<{ id: string }>(
      `INSERT INTO api_keys
         (account_id, agent_id, label, token_hash, drive_ids, scopes, write_paths, issued_by_agent_id)
       VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7::text[], $8) RETURNING id`,
      [
        accountId,
        agentId,
        identity,
        sha256(secretToken()),
        [input.driveId],
        input.grant.scopes,
        input.grant.writePaths,
        auth.agentId,
      ],
    )
  ).rows[0]!.id;
  await client.query(
    `INSERT INTO sandboxes
       (id, account_id, agent_id, machine_id, api_key_id, name, image, size, boot_token_hash,
        idempotency_key, idle_timeout_sec, expires_at, key_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      sandboxId,
      accountId,
      agentId,
      machineId,
      keyId,
      input.name,
      options.image,
      SIZE,
      sha256(options.bootToken),
      options.idempotencyKey,
      input.idleTimeoutSec,
      input.ttlSec === undefined ? null : new Date(Date.now() + input.ttlSec * 1000),
      input.keyMode,
    ],
  );
  await client.query(
    `INSERT INTO sandbox_drives (sandbox_id, drive_id, read_only, write_paths, dedicated_drive)
     VALUES ($1, $2, $3, $4::text[], $5)`,
    [sandboxId, input.driveId, input.readOnly, input.writePaths, !!input.newDrive],
  );
  if (options.secret) await storeSecret(client, sandboxId, options.secret);
}

/** Undoes a create the provider refused, so the same request can be sent again. */
async function abandonCreate(accountId: string, sandboxId: string, newDriveId?: string) {
  await withTransaction(async (client) => {
    await beginDelete(client, await lockSandbox(client, accountId, sandboxId));
    // The account lock is held, so nothing can start using the drive between check and delete.
    if (newDriveId)
      await client.query(
        `DELETE FROM drives d WHERE d.id = $1 AND d.account_id = $2
            AND NOT EXISTS (SELECT 1 FROM files f WHERE f.drive_id = d.id)
            AND NOT EXISTS (SELECT 1 FROM upload_intents u WHERE u.drive_id = d.id)
            AND NOT EXISTS (SELECT 1 FROM drive_directories f WHERE f.drive_id = d.id)
            AND NOT EXISTS (SELECT 1 FROM sandbox_drives sd
                             WHERE sd.drive_id = d.id AND sd.sandbox_id <> $3)`,
        [newDriveId, accountId, sandboxId],
      );
  });
  await finishDelete(sandboxId, { createEnded: true });
}

/**
 * Without the machine ID nothing can stop the machine, so a passing database error is retried.
 * Returns the status, or undefined when the row is gone.
 */
async function recordMachine(sandboxId: string, ref: SandboxRef) {
  for (let tries = 1; ; tries += 1) {
    try {
      // The daemon may already have called back, and the owner may have revoked or deleted it.
      const { rows } = await getPool().query<{ status: string }>(
        `UPDATE sandboxes SET provider_app_name = $2, provider_network = $3, provider_machine_id = $4,
            status = CASE WHEN status = 'creating' THEN 'starting' ELSE status END
          WHERE id = $1 RETURNING status`,
        [sandboxId, ref.appName, ref.network, ref.machineId],
      );
      return rows[0]?.status;
    } catch (error) {
      if (tries === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * tries));
    }
  }
}

async function createSandbox(request: Request, auth: Caller) {
  const delegated = !fullAccount(auth);
  const input = parseCreate(await jsonBody(request), delegated);
  if (input.newDrive && delegated)
    throw new ApiError('permission_denied', 'Creating a drive needs the manage scope.');
  if (input.keyMode === 'unattended_bundle') assertManagesUnattended(auth);
  assertHoldsAccess(auth, input.driveId, input.grant);
  const key = idempotencyKey(request);
  const { image, apiOrigin } = sandboxImageConfig();
  const { secret: routerSecret } = sandboxRouter();
  const provider = sandboxProvider();
  const { accountId } = auth;
  const bootToken = secretToken();
  const event = { accountId, driveId: input.driveId, keyMode: input.keyMode };
  const newId = randomUUID();
  const secret =
    input.unattendedDriveKey === undefined
      ? undefined
      : await sandboxSecretCipher().encrypt(input.unattendedDriveKey, {
          sandboxId: newId,
          accountId,
          driveId: input.driveId,
        });

  let created: { id: string; replayed: boolean };
  try {
    created = await withTransaction(async (client) => {
      await lockBillingAccount(client, accountId);
      await assertKeyLive(client, auth.keyId);
      const earlier = await findReplay(client, auth, input, key);
      if (earlier) return { id: earlier, replayed: true };
      await insertSandbox(client, auth, input, {
        sandboxId: newId,
        image,
        bootToken,
        idempotencyKey: key,
        secret,
      });
      return { id: newId, replayed: false };
    });
  } catch (error) {
    emitSandboxEvent('sandbox.create_requested', event);
    throw error;
  }
  const sandboxId = created.id;
  if (created.replayed) return json({ sandbox: output(await visible(auth, sandboxId)) }, 201);
  emitSandboxEvent('sandbox.create_requested', { ...event, sandboxId });

  let ref: SandboxRef;
  try {
    ref = await provider.create({
      sandboxId,
      image,
      size: SIZE,
      bootToken,
      replayState: deriveReplayState(sandboxId, routerSecret),
      apiOrigin,
      idleTimeoutSec: input.idleTimeoutSec,
    });
  } catch {
    console.error('Sandbox provisioning failed.');
    await attempt(() => abandonCreate(accountId, sandboxId, input.newDrive?.id));
    throw unavailable('The sandbox could not be started. Try again shortly.');
  }
  let status: string | undefined;
  try {
    status = await recordMachine(sandboxId, ref);
  } catch {
    console.error('The sandbox machine could not be recorded.');
    // Destroyed first: the database may still be down, and the reconciler removes the row later.
    await attempt(() => provider.destroy(ref));
    await attempt(() => abandonCreate(accountId, sandboxId, input.newDrive?.id));
    throw unavailable('The sandbox could not be started. Try again shortly.');
  }
  if (status === 'revoked') await attempt(() => stopRevoked(sandboxId));
  if (status === 'deleting') await attempt(() => finishDelete(sandboxId));
  if (!status) await attempt(() => provider.destroy(ref));
  if (!status || status === 'deleting')
    throw new ApiError('conflict', 'The sandbox was deleted while it was being created.');
  return json({ sandbox: output(await visible(auth, sandboxId)) }, 201);
}

async function listSandboxes(auth: Caller, url: URL) {
  const { limit, cursor } = page(url);
  const after = decodeCursor(cursor, 'name');
  const { rows } = await getPool().query<ViewRow>(
    `${VIEW_SQL}
      WHERE s.account_id = $1 AND ($2::uuid[] IS NULL OR sd.drive_id = ANY($2::uuid[]))
        AND ($3::text IS NULL OR (s.name, s.id) > ($3::text, $4::uuid))
      ORDER BY s.name, s.id LIMIT $5`,
    [
      auth.accountId,
      fullAccount(auth) ? null : auth.driveIds,
      after?.value ?? null,
      after?.id ?? null,
      limit + 1,
    ],
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return json({
    items: items.map(output),
    nextCursor:
      rows.length > limit && last ? encodeCursor({ value: last.name, id: last.id }) : null,
    usage: await usage(auth.accountId),
  });
}

async function sealSandbox(request: Request, auth: Caller, row: ViewRow) {
  assertCanUse(auth, row);
  const seal = sealedSlotField(await jsonBody(request));
  // Sealed to the key pair of one boot, so it is refused unless that boot is waiting for it.
  const { rowCount } = await getPool().query(
    `UPDATE sandboxes SET pending_seal_json = $2::jsonb
      WHERE id = $1 AND status = 'awaiting_seal' AND boot_public_key IS NOT NULL`,
    [row.id, JSON.stringify(seal)],
  );
  if (!rowCount) throw new ApiError('conflict', 'The sandbox is not waiting for a drive key.');
  return json({ sandbox: output(await visible(auth, row.id)) }, 202);
}

async function optionalBody(request: Request): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBodyBytes(request);
  if (!bytes.length) return {};
  try {
    return objectBody(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw new ApiError('validation_error', 'The request body must be valid JSON.');
  }
}

/** Stores the drive key, encrypted by KMS, so the sandbox can wake with no client online. */
async function enableUnattended(request: Request, auth: Caller, view: ViewRow) {
  assertManagesUnattended(auth);
  const body = await jsonBody(request);
  onlyFields(body, ['driveKey']);
  const driveKey = fixedBytesField(body.driveKey, 'driveKey', 32);
  if (!view.drive_id) throw new ApiError('conflict', 'The sandbox has no drive.');
  const secret = await sandboxSecretCipher().encrypt(driveKey, {
    sandboxId: view.id,
    accountId: auth.accountId,
    driveId: view.drive_id,
  });
  await withTransaction(async (client) => {
    const row = await lockSandbox(client, auth.accountId, view.id);
    if (row.status === 'revoked' || row.status === 'deleting')
      throw new ApiError('conflict', `A sandbox that is ${row.status} cannot wake.`);
    await storeSecret(client, row.id, secret);
    await client.query(`UPDATE sandboxes SET key_mode = 'unattended_bundle' WHERE id = $1`, [
      row.id,
    ]);
  });
  return json({ sandbox: output(await visible(auth, view.id)) });
}

async function disableUnattended(auth: Caller, view: ViewRow) {
  assertManagesUnattended(auth);
  await withTransaction(async (client) => {
    const row = await lockSandbox(client, auth.accountId, view.id);
    await client.query('DELETE FROM sandbox_secrets WHERE sandbox_id = $1', [row.id]);
    await client.query(`UPDATE sandboxes SET key_mode = 'ephemeral_seal' WHERE id = $1`, [row.id]);
  });
  return json({ sandbox: output(await visible(auth, view.id)) });
}

async function connectSandbox(request: Request, auth: Caller, row: ViewRow) {
  assertCanUse(auth, row);
  const body = await optionalBody(request);
  onlyFields(body, ['mode']);
  const mode = body.mode ?? 'shell';
  if (mode !== 'shell' && mode !== 'exec')
    throw new ApiError('validation_error', 'mode must be "shell" or "exec".');
  const { url, secret } = sandboxRouter();
  const { rows } = await getPool().query<SandboxRow>(
    `UPDATE sandboxes SET last_active_at = now() WHERE id = $1 AND status = 'running' RETURNING *`,
    [row.id],
  );
  if (!rows[0]) throw new ApiError('conflict', 'The sandbox is not running. Wake it first.');
  const { appName, machineId } = sandboxRef(rows[0]);
  const exp = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
  return json({
    url,
    token: signSandboxTicket({ sandboxId: row.id, appName, machineId, mode, exp }, secret),
  });
}

async function stopSandbox(auth: Caller, view: ViewRow) {
  assertCanUse(auth, view);
  const sandboxId = view.id;
  const stopping = await withTransaction(async (client) => {
    const row = await lockSandbox(client, auth.accountId, sandboxId);
    if (['stopping', 'stopped'].includes(row.status)) return undefined;
    if (!['starting', 'awaiting_seal', 'running'].includes(row.status) || !row.provider_machine_id)
      throw new ApiError('conflict', `A sandbox that is ${row.status} cannot be stopped.`);
    await client.query(
      `UPDATE sandboxes SET status = 'stopping', last_active_at = now() WHERE id = $1`,
      [row.id],
    );
    return row;
  });
  // The daemon uploads what is left, unmounts, and reports the stop itself.
  if (stopping) await attempt(() => haltMachine(stopping));
  return json({ sandbox: output(await visible(auth, sandboxId)) }, 202);
}

/** `{ "unattended": true }` says no client will seal a key, so the sandbox must hold its own. */
async function wakeSandbox(request: Request, auth: Caller, view: ViewRow) {
  assertCanUse(auth, view);
  const body = await optionalBody(request);
  onlyFields(body, ['unattended']);
  if (body.unattended !== undefined && typeof body.unattended !== 'boolean')
    throw new ApiError('validation_error', 'unattended must be a boolean.');
  const provider = sandboxProvider();
  // Derived again, so a sandbox follows a changed router secret.
  const replayState = deriveReplayState(view.id, sandboxRouter().secret);
  const bootToken = secretToken();
  const row = await withTransaction(async (client) => {
    const current = await lockSandbox(client, auth.accountId, view.id);
    if (!['stopped', 'error'].includes(current.status) || !current.provider_machine_id)
      throw new ApiError('conflict', `A sandbox that is ${current.status} cannot be woken.`);
    if (current.expires_at && current.expires_at.getTime() <= Date.now())
      throw new ApiError('conflict', 'The sandbox has expired and is being deleted.');
    if (body.unattended) {
      const secret = await client.query('SELECT 1 FROM sandbox_secrets WHERE sandbox_id = $1', [
        current.id,
      ]);
      if (current.key_mode !== 'unattended_bundle' || !secret.rowCount)
        throw new ApiError(
          'conflict',
          'Unattended wake is off for this sandbox, so a client with the drive key must wake it.',
          409,
          { detail: 'client_seal_required' },
        );
    }
    await assertAllowed(client, auth.accountId, current.id);
    // `unsaved_uploads` stays until the drive is mounted again: a failed wake saves nothing.
    await client.query(
      `UPDATE sandboxes SET status = 'starting', boot_token_hash = $2, daemon_token_hash = NULL,
          boot_public_key = NULL, pending_seal_json = NULL,
          error_code = CASE WHEN error_code = 'unsaved_uploads' THEN error_code END,
          error_message = CASE WHEN error_code = 'unsaved_uploads' THEN error_message END,
          mount_health = 'unmounted', last_active_at = now()
        WHERE id = $1`,
      [current.id, sha256(bootToken)],
    );
    return current;
  });
  try {
    await provider.start(sandboxRef(row), { bootToken, replayState });
  } catch {
    // A start whose reply was lost may still boot. Once it has called back, leave it running.
    const undone = await getPool().query(
      `UPDATE sandboxes SET status = 'stopped', boot_token_hash = NULL
        WHERE id = $1 AND status = 'starting' AND boot_token_hash = $2
          AND daemon_token_hash IS NULL`,
      [row.id, sha256(bootToken)],
    );
    if (undone.rowCount) throw unavailable('The sandbox could not be woken. Try again shortly.');
  }
  emitSandboxEvent('sandbox.woken', { ...eventIds(row), driveId: view.drive_id });
  return json({ sandbox: output(await visible(auth, row.id)) }, 202);
}

async function revokeSandbox(auth: Caller, view: ViewRow) {
  assertCanRemove(auth, view);
  const revoked = await withTransaction(async (client) => {
    const row = await lockSandbox(client, auth.accountId, view.id);
    if (row.status === 'deleting')
      throw new ApiError('conflict', 'The sandbox is being deleted; its access has ended.');
    return revokeSandboxes(client, auth.accountId, { sandboxId: view.id });
  });
  await stopRevokedSandboxes(revoked);
  return json({ sandbox: output(await visible(auth, view.id)) });
}

/** Call after the commit that revoked them. A stop that fails is retried by the reconciler. */
export async function stopRevokedSandboxes(rows: SandboxRow[]) {
  for (const row of rows) {
    emitSandboxEvent('sandbox.revoked', eventIds(row));
    await attempt(() => stopRevoked(row.id));
  }
}

async function deleteSandbox(auth: Caller, view: ViewRow, url: URL) {
  assertCanRemove(auth, view);
  const forceText = url.searchParams.get('force') ?? 'false';
  if (forceText !== 'true' && forceText !== 'false')
    throw new ApiError('validation_error', 'force must be true or false.');
  const force = forceText === 'true';
  const next = await withTransaction(async (client) => {
    const row = await lockSandbox(client, auth.accountId, view.id);
    if (row.status === 'deleting') return 'destroy';
    // `unsaved_uploads` with zero counts: it stopped without a last report, so nobody knows.
    const unsaved =
      row.pending_uploads > 0 ||
      row.conflicts_json.length > 0 ||
      row.error_code === 'unsaved_uploads';
    if (!force && unsaved) {
      emitSandboxEvent('sandbox.delete_blocked_pending', eventIds(row));
      throw new ApiError(
        'conflict',
        'The sandbox has files that are not saved to the drive yet, or that may not be.',
        409,
        {
          detail: 'unsaved_uploads',
          pendingUploads: row.pending_uploads,
          conflicts: row.conflicts_json,
        },
      );
    }
    // The last report can be 15 seconds old, so a mounted sandbox stops cleanly before it goes:
    // deleting it now would revoke its key and lose any file written since.
    if (!force && (row.status === 'running' || row.status === 'stopping')) {
      await client.query(
        `UPDATE sandboxes SET error_code = 'delete_pending', status = 'stopping',
            last_active_at = CASE WHEN status = 'running' THEN now() ELSE last_active_at END
          WHERE id = $1`,
        [row.id],
      );
      return row.status === 'running' ? 'stop' : 'wait';
    }
    await beginDelete(client, row);
    return 'destroy';
  });
  if (next === 'stop') await attempt(() => haltMachine(view));
  if (next === 'destroy' && (await attempt(() => finishDelete(view.id))))
    return json({ id: view.id, deleted: true });
  return json(
    { id: view.id, deleted: false, status: next === 'destroy' ? 'deleting' : 'stopping' },
    202,
  );
}

/** `/sandboxes/*` under both /api/v1 and /api/console. The caller is already authenticated. */
export async function sandboxEndpoint(
  request: Request,
  auth: Caller,
  parts: string[],
  url: URL,
): Promise<Response | undefined> {
  if (parts[0] !== 'sandboxes') return undefined;
  if (!fullAccount(auth) && !auth.scopes.includes('delegate'))
    throw new ApiError('permission_denied', 'The API key needs the delegate or manage scope.');
  const { method } = request;
  if (parts.length === 1 && method === 'GET') return listSandboxes(auth, url);
  if (parts.length === 1 && method === 'POST') return createSandbox(request, auth);
  if (parts.length === 1 || parts.length > 3) return undefined;
  const row = await visible(auth, uuid(parts[1], 'sandbox id'));
  if (parts.length === 2) {
    if (method === 'GET') return json({ sandbox: output(row), usage: await usage(auth.accountId) });
    if (method === 'DELETE') return deleteSandbox(auth, row, url);
    return undefined;
  }
  if (parts[2] === 'unattended' && method === 'DELETE') return disableUnattended(auth, row);
  if (method !== 'POST') return undefined;
  switch (parts[2]) {
    case 'seal':
      return sealSandbox(request, auth, row);
    case 'connect':
      return connectSandbox(request, auth, row);
    case 'stop':
      return stopSandbox(auth, row);
    case 'wake':
      return wakeSandbox(request, auth, row);
    case 'revoke':
      return revokeSandbox(auth, row);
    case 'unattended':
      return enableUnattended(request, auth, row);
    default:
      return undefined;
  }
}
