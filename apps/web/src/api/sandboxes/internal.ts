import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPool, withTransaction } from '../../db/client';
import { emitSandboxEvent } from '../../sandboxes/events';
import {
  attempt,
  eventIds,
  finishDelete,
  recordStopped,
  startUsage,
  type SandboxRow,
} from '../../sandboxes/lifecycle';
import type { MountHealth } from '../../sandboxes/provider';
import { sandboxSecretCipher } from '../../sandboxes/runtime';
import { sealDriveKey, type SealedKey } from '../../device/seal';
import { ApiError, errorFromDatabase, responseForError } from '../errors';
import { ecPointField, jsonBody, onlyFields, secureTransportAllowed } from '../validation';

// Callbacks from infra/sandbox-image/daemon/ad-sandboxd.mjs. They write no audit events, so they do
// not count as operations. The daemon stops itself on 401, 403, 404 or 410.
const PATH =
  /^\/api\/internal\/sandboxes\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/(boot|seal|heartbeat|idle-stopped)$/u;
const MAX_CONFLICTS = 500;

type Operation = 'boot' | 'seal' | 'heartbeat' | 'idle-stopped';
type Tokens = { boot_token_hash: string | null; daemon_token_hash: string | null };
type DaemonRow = SandboxRow & Tokens;
type Reply = { status: number; body?: unknown; deleted?: boolean };

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const refused = () => new ApiError('unauthorized', 'The sandbox token is invalid or has ended.');

/** No stored hash means no access. */
export function sandboxTokenMatches(token: string, storedHash: string | null) {
  const stored = Buffer.from(storedHash ?? '', 'hex');
  return stored.length === 32 && timingSafeEqual(sha256(token), stored);
}

/**
 * Which of the sandbox's tokens this is; throws when it may not do `operation`. The boot token works
 * until the first heartbeat with the daemon token, so a lost seal reply can be fetched again. It can
 * also report a stop, because the daemon may be told to stop before it has the other token.
 */
function authorize(token: string, row: Tokens | undefined, operation: Operation) {
  if (row && sandboxTokenMatches(token, row.boot_token_hash)) return 'boot';
  const reporting = operation === 'heartbeat' || operation === 'idle-stopped';
  if (row && reporting && sandboxTokenMatches(token, row.daemon_token_hash)) return 'daemon';
  throw refused();
}

type Report = {
  mountHealth: MountHealth;
  pendingUploads: number;
  conflicts: string[];
  errorCode?: string;
};

function parseReport(body: Record<string, unknown>, stopped: boolean): Report {
  onlyFields(
    body,
    stopped
      ? ['pendingUploads', 'conflicts']
      : ['mountHealth', 'pendingUploads', 'conflicts', 'errorCode'],
  );
  const { pendingUploads, conflicts, errorCode } = body;
  const mountHealth = stopped ? 'unmounted' : body.mountHealth;
  if (mountHealth !== 'mounted' && mountHealth !== 'unmounted' && mountHealth !== 'degraded')
    throw new ApiError('validation_error', 'mountHealth is invalid.');
  if (
    typeof pendingUploads !== 'number' ||
    !Number.isInteger(pendingUploads) ||
    pendingUploads < 0 ||
    pendingUploads > 0x7fffffff
  )
    throw new ApiError('validation_error', 'pendingUploads is invalid.');
  if (!Array.isArray(conflicts) || conflicts.some((path) => typeof path !== 'string'))
    throw new ApiError('validation_error', 'conflicts must be a list of paths.');
  if (
    errorCode !== undefined &&
    (typeof errorCode !== 'string' || !/^[a-z_]{1,64}$/u.test(errorCode))
  )
    throw new ApiError('validation_error', 'errorCode is invalid.');
  return {
    mountHealth,
    pendingUploads,
    // Postgres JSON cannot hold a NUL or an unpaired surrogate.
    conflicts: conflicts
      .slice(0, MAX_CONFLICTS)
      .map((path: string) => path.replace(/[\0\p{Surrogate}]/gu, '\ufffd')),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

type UnattendedSeal = { ciphertext: Buffer; sealed: SealedKey };

/**
 * Seals the stored drive key of an unattended sandbox to this boot, as a client would. The key is
 * only ever in memory here. Undefined when a client has to do it. Throws 503 when KMS fails, which
 * the daemon retries.
 */
async function unattendedSeal(
  sandboxId: string,
  bootPublicKey: string,
): Promise<UnattendedSeal | undefined> {
  const { rows } = await getPool().query<{
    account_id: string;
    drive_id: string;
    kms_key_id: string;
    ciphertext: Buffer;
  }>(
    `SELECT s.account_id, sd.drive_id, x.kms_key_id, x.ciphertext
       FROM sandboxes s
       JOIN sandbox_drives sd ON sd.sandbox_id = s.id
       JOIN sandbox_secrets x ON x.sandbox_id = s.id
      WHERE s.id = $1 AND s.key_mode = 'unattended_bundle' AND s.status IN ('creating', 'starting')`,
    [sandboxId],
  );
  const secret = rows[0];
  if (!secret) return undefined;
  const { ciphertext, drive_id: driveId } = secret;
  const driveKey = await sandboxSecretCipher().decrypt(
    { kmsKeyId: secret.kms_key_id, ciphertext },
    { sandboxId, accountId: secret.account_id, driveId },
  );
  return { ciphertext, sealed: await sealDriveKey(bootPublicKey, driveId, driveKey) };
}

async function boot(
  client: PoolClient,
  row: DaemonRow,
  bootPublicKey: string,
  unattended: UnattendedSeal | undefined,
): Promise<Reply> {
  // A repeat after a lost reply.
  if (row.status === 'awaiting_seal' && row.boot_public_key === bootPublicKey)
    return { status: 204 };
  // Once a seal was handed over, this boot's key pair is settled.
  if ((row.status !== 'creating' && row.status !== 'starting') || row.daemon_token_hash)
    throw new ApiError('conflict', 'The sandbox is not booting.');
  // Unattended wake may have been turned off since the key was read.
  const allowed =
    unattended &&
    row.key_mode === 'unattended_bundle' &&
    (
      await client.query(
        'SELECT 1 FROM sandbox_secrets WHERE sandbox_id = $1 AND ciphertext = $2',
        [row.id, unattended.ciphertext],
      )
    ).rowCount;
  await client.query(
    `UPDATE sandboxes SET status = 'awaiting_seal', boot_public_key = $2, pending_seal_json = $3::jsonb
      WHERE id = $1`,
    [row.id, bootPublicKey, allowed ? JSON.stringify(unattended.sealed) : null],
  );
  return { status: 204 };
}

/**
 * Hands the seal over with a new API key and daemon token, which are stored only as hashes. The seal
 * and the boot token stay until the first heartbeat, so the daemon can ask again after a lost reply;
 * each repeat replaces the API key and daemon token of the one before.
 */
async function takeSeal(client: PoolClient, row: DaemonRow): Promise<Reply> {
  // While stopping, the daemon has a signal on its way and will report the stop itself.
  if (row.status === 'stopping') return { status: 202 };
  const repeated = row.status === 'starting' && row.daemon_token_hash;
  if (row.status !== 'awaiting_seal' && !repeated)
    throw new ApiError('conflict', 'The sandbox is not waiting for a drive key.');
  if (!row.pending_seal_json) return { status: 202 };
  const apiKey = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  const daemonToken = randomBytes(32).toString('base64url');
  const key = await client.query(
    'UPDATE api_keys SET token_hash = $2 WHERE id = $1 AND revoked_at IS NULL',
    [row.api_key_id, sha256(apiKey).toString('hex')],
  );
  const drive = await client.query<{ drive_id: string }>(
    'SELECT drive_id FROM sandbox_drives WHERE sandbox_id = $1',
    [row.id],
  );
  if (!key.rowCount || !drive.rows[0]) throw refused();
  await client.query(
    `UPDATE sandboxes SET status = 'starting', daemon_token_hash = $2, boot_public_key = NULL
      WHERE id = $1`,
    [row.id, sha256(daemonToken).toString('hex')],
  );
  return {
    status: 200,
    body: {
      sealedDriveKey: row.pending_seal_json,
      apiKey,
      driveId: drive.rows[0].drive_id,
      daemonToken,
    },
  };
}

async function heartbeat(
  client: PoolClient,
  row: DaemonRow,
  report: Report,
  fromDaemonToken: boolean,
): Promise<Reply> {
  const { mountHealth, pendingUploads, conflicts, errorCode } = report;
  // The daemon reports `unmounted` only on its way out.
  if (errorCode || mountHealth === 'unmounted') {
    const deleted = await recordStopped(client, row, {
      pendingUploads,
      conflicts,
      ...(errorCode ? { errorCode } : {}),
    });
    return { status: 204, deleted };
  }
  // The mount needs what came with the daemon token, so the boot token cannot report it ready.
  const mounted = fromDaemonToken && mountHealth === 'mounted';
  const ready = mounted && row.status === 'starting';
  const now = new Date();
  // The daemon has the files from before the last stop again, and counts them itself from here on.
  const recovered = mounted && row.error_code === 'unsaved_uploads';
  await client.query(
    `UPDATE sandboxes SET mount_health = $2, mount_health_updated_at = $3, pending_uploads = $4,
        conflicts_json = $5::jsonb, status = $6, error_code = $7, error_message = $8,
        boot_token_hash = CASE WHEN $9::boolean THEN NULL ELSE boot_token_hash END,
        pending_seal_json = CASE WHEN $9::boolean THEN NULL ELSE pending_seal_json END
      WHERE id = $1`,
    [
      row.id,
      mountHealth,
      now,
      pendingUploads,
      JSON.stringify(conflicts),
      ready ? 'running' : row.status,
      recovered ? null : row.error_code,
      recovered ? null : row.error_message,
      fromDaemonToken,
    ],
  );
  if (ready) {
    await startUsage(client, row, now);
    emitSandboxEvent('sandbox.ready', {
      ...eventIds(row),
      durationSec: Math.max(0, (now.getTime() - row.last_active_at.getTime()) / 1000),
    });
  }
  return { status: 204 };
}

export async function handleInternalSandboxRequest(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (!secureTransportAllowed(url.protocol, process.env.NODE_ENV))
      throw new ApiError('permission_denied', 'HTTPS is required for API requests.');
    const [, sandboxId, action] = PATH.exec(url.pathname) ?? [];
    const operation = action as Operation;
    if (!sandboxId || request.method !== (operation === 'seal' ? 'GET' : 'POST'))
      throw new ApiError('not_found', 'Endpoint not found.');
    const token = /^Bearer (\S{1,256})$/u.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) throw refused();
    // Checked before taking locks, so a stranger cannot hold up a sandbox, and again under them.
    const found = await getPool().query<Tokens & { account_id: string }>(
      'SELECT account_id, boot_token_hash, daemon_token_hash FROM sandboxes WHERE id = $1',
      [sandboxId],
    );
    authorize(token, found.rows[0], operation);

    const body = operation === 'seal' ? {} : await jsonBody(request);
    let bootPublicKey = '';
    let report: Report | undefined;
    if (operation === 'boot') {
      onlyFields(body, ['bootPublicKey']);
      bootPublicKey = ecPointField(body.bootPublicKey, 'bootPublicKey');
    } else if (operation !== 'seal') report = parseReport(body, operation === 'idle-stopped');
    // Before the transaction: no lock is held while KMS answers.
    const unattended = bootPublicKey ? await unattendedSeal(sandboxId, bootPublicKey) : undefined;

    const reply = await withTransaction(async (client) => {
      await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR KEY SHARE', [
        found.rows[0]!.account_id,
      ]);
      const { rows } = await client.query<DaemonRow>(
        'SELECT * FROM sandboxes WHERE id = $1 FOR UPDATE',
        [sandboxId],
      );
      const row = rows[0];
      const kind = authorize(token, row, operation);
      if (!row) throw refused();
      if (operation === 'boot') return boot(client, row, bootPublicKey, unattended);
      if (operation === 'seal') return takeSeal(client, row);
      return heartbeat(client, row, report!, kind === 'daemon');
    });
    if (reply.deleted) await attempt(() => finishDelete(sandboxId));
    const headers = { 'Cache-Control': 'no-store' };
    return reply.body === undefined
      ? new Response(null, { status: reply.status, headers })
      : Response.json(reply.body, { status: reply.status, headers });
  } catch (error) {
    const mapped = error instanceof ApiError ? error : errorFromDatabase(error);
    if (mapped.status >= 500) console.error('A sandbox callback failed.');
    return responseForError(mapped);
  }
}
