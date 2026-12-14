import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient, QueryResultRow } from 'pg';
import { getPool, TransactionCommitUnknownError, withTransaction } from '../db/client';
import { reverificationErrorResponse } from '@clerk/nextjs/server';
import { plaintextSize } from '../../../../packages/agent-drive/src/crypto-format.ts';
import { ApiError, errorFromDatabase, responseForError } from './errors';
import {
  boundedSize,
  canonicalPath,
  decodeCursor,
  escapeLikeLiteral,
  encodeCursor,
  ecPointField,
  escapedLike,
  jsonBody,
  kdfField,
  onlyFields,
  passkeyWrapField,
  positiveRevision,
  sealedSlotField,
  wrappedPrivateKeyField,
  ACCOUNT_KEY_KDF_NAME,
  MAX_QUERY_LENGTH,
  optionalString,
  page,
  isoMicros,
  listDelimiter,
  listSort,
  prefix,
  type ListSort,
  queryValue,
  stringField,
  secureTransportAllowed,
  tags,
  uuid,
  withinWritePaths,
  writePaths,
  assertDelegation,
} from './validation';
import {
  copyObject,
  deleteObject,
  objectInfo,
  presignedDownload,
  presignedRangeDownload,
  presignedUpload,
} from './storage';
import {
  checkDriveQuota,
  checkDriveQuotaWithReservations,
  commitPut,
  putConflict,
  type PutMode,
} from './versions';
import {
  assertNoExplicitDirectoryAtFilePath,
  assertNoLiveFileNamespaceCollision,
} from './directories';
import { maybeCleanupExpiredUploads } from './upload-cleanup';
import { renameFile } from './mount-rename';
import { inboxRecordDigest } from './trace-webhook';
import { sealTraceInboxChallenge } from '../../../../packages/agent-drive/src/trace-inbox.ts';
import { REQUEST_ID_PATTERN, REQUEST_LIMITS, sanitizeRequestFileName } from '../share/request';
import { formatMetered } from '../format/bytes';
import { bearerDeviceEndpoint, consoleDeviceEndpoint } from './device';
import { consoleOAuthEndpoint } from './oauth';
import {
  authorizeDownload,
  billingState,
  billingSummary,
  enforceConsoleRateLimit,
  enforceKeyRateLimit,
  enforceOperationBudget,
  enforceShareRateLimit,
  enforceWriteBudget,
  lockBillingAccount,
  queueBillingDeliveries,
  readOnlyBillingSnapshot,
} from '../billing/ledger';
import { isVerifiedConsoleEmail } from '../console/identity';
import {
  checkoutConfigured,
  createCheckout,
  createPortal,
  egressMeteringConfigured,
  emailConfigured,
} from '../billing/providers';

type Auth = {
  keyId: string | null;
  accountId: string;
  agentId: string;
  scopes: string[];
  writePaths: string[];
  driveIds: string[];
  userId?: string;
  accountName?: string;
};
type ConsoleDriveSelection = 'all' | 'none' | { driveId: string };
type RequestContext = {
  auth?: Auth;
  accountId?: string | null;
  action: string;
  status: number;
  errorCode?: string;
  auditId?: string;
};
// Database rows are intentionally untyped at this boundary; all externally visible fields are selected explicitly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = QueryResultRow & Record<string, any>;
// API-generated version ids are UUIDv4 values, so this sentinel cannot be a real version id.
// upload_intents.base_version_id has no foreign key and external clients cannot set new version ids.
const ABSENT_VERSION_MARKER = '00000000-0000-0000-0000-000000000000';
// Postgres regex capturing the job id of /jobs/<id>/submitted.md; mirrors JOB_ID in
// packages/agent-drive/src/jobs.ts (1-64 chars: alphanumeric, then alphanumeric, "_" or "-").
const JOB_SUBMITTED_PATH_PATTERN = '^/jobs/([A-Za-z0-9][A-Za-z0-9_-]{0,63})/submitted\\.md$';
// The JS equivalent, for exact path validation in the jobApproval metadata read.
const JOB_SUBMITTED_PATH = /^\/jobs\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/submitted\.md$/u;
// The exact claims receipt path commit-job-claim guards; the job id mirrors JOB_ID in
// packages/agent-drive/src/jobs.ts.
const JOB_CLAIM_PATH = /^\/jobs\/\.agent-drive\/claims\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.json$/u;
// The newest authentic approval of the live submitted.md: the version pinned by that file's
// newest qualifying request.md -> submitted.md move. The jobApproval metadata read and the
// commit-job-claim guard share this SELECT so both resolve the same submission.
const JOB_APPROVED_SUBMISSION_SQL = `SELECT v.*, f.path
   FROM files f
   JOIN file_events e
     ON e.drive_id = f.drive_id AND e.file_id = f.id AND e.path = f.path
   JOIN versions v ON v.id = e.version_id
  WHERE f.drive_id = $1 AND f.path = $2 AND f.deleted_at IS NULL
    AND e.operation = 'move'
    AND e.version_id IS NOT NULL
    AND e.previous_path = $3
  ORDER BY e.seq DESC
  LIMIT 1`;
// jobApproval=1 is a metadata-only read; every other get option is an unsupported combination.
const JOB_APPROVAL_EXCLUSIVE_OPTIONS = [
  'versionId',
  'authorizeRange',
  'range',
  'maxPlaintextBytes',
  'authorizeIfWithinLimit',
];

const scopeNames = new Set(['read', 'write', 'delete', 'share', 'manage', 'delegate']);
const DEFAULT_DRIVE_QUOTA_BYTES = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_FOLDER_ROWS = 200;
const MAX_RANGE_DOWNLOAD_BYTES = 8n * 1024n * 1024n + 128n;
const quotaControlledActions = new Set([
  'drives.create',
  'console.oauth.approve',
  'drive.put',
  'drive.commit',
  'drive.commit_job_claim',
  'drive.mkdir',
  'drive.rmdir',
  'drive.get',
  'drive.trace_inbox.read',
  'drive.list',
  'drive.versions',
  'drive.recent',
  'drive.search',
  'drive.trash',
  'drive.move',
  'drive.rename',
  'drive.copy',
  'drive.restore',
  'share.create',
  'request.create',
  'drive.trace_inbox.create',
]);
// Reads the console user makes just by looking at a page. GET audit?consoleReads=0 hides them.
export const consoleReadActions = [
  'drive.get',
  'drive.versions',
  'drive.recent',
  'drive.search',
  'drive.trash',
  'console.account_key.slots',
];

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function bearer(request: Request) {
  const value = request.headers.get('authorization');
  if (!value?.startsWith('Bearer ') || value.length <= 7) {
    throw new ApiError('unauthorized', 'A bearer API key is required.');
  }
  return value.slice(7);
}

async function authenticate(request: Request): Promise<Auth> {
  const result = await getPool().query(
    `SELECT k.id, k.account_id, k.agent_id, k.scopes, k.write_paths, k.drive_ids
       FROM api_keys k
       JOIN accounts a ON a.id=k.account_id AND a.deleting_at IS NULL
      WHERE k.token_hash = $1 AND k.revoked_at IS NULL`,
    [hashToken(bearer(request))],
  );
  const row = result.rows[0] as Row | undefined;
  if (!row) throw new ApiError('unauthorized', 'The API key is invalid or revoked.');
  return {
    keyId: row.id,
    accountId: row.account_id,
    agentId: row.agent_id,
    scopes: row.scopes ?? [],
    writePaths: row.write_paths ?? [],
    driveIds: row.drive_ids ?? [],
  };
}

async function authenticateConsole(
  userId: string,
  driveSelection: ConsoleDriveSelection = 'all',
): Promise<Auth> {
  if (!userId || userId.length > 256 || /[\u0000-\u001f\u007f]/u.test(userId)) {
    throw new ApiError('unauthorized', 'The console session is invalid.');
  }
  const userHash = hashToken(userId);
  const driveIdsSql =
    driveSelection === 'none'
      ? 'ARRAY[]::uuid[]'
      : typeof driveSelection === 'object'
        ? `ARRAY(SELECT d.id FROM drives d WHERE d.account_id = a.id AND d.id = $3::uuid)`
        : 'ARRAY(SELECT d.id FROM drives d WHERE d.account_id = a.id ORDER BY d.id)';
  const resolveParams =
    typeof driveSelection === 'object'
      ? [userId, userHash, driveSelection.driveId]
      : [userId, userHash];
  const resolved = await getPool().query<{
    account_id: string;
    account_name: string;
    deleting_at: Date | null;
    agent_id: string;
    drive_ids: string[] | null;
  }>(
    `SELECT a.id AS account_id, a.name AS account_name, a.deleting_at, g.id AS agent_id,
            ${driveIdsSql} AS drive_ids
       FROM accounts a
       JOIN agents g ON g.account_id = a.id AND g.name = '__console__'
      WHERE a.external_clerk_user_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM console_user_tombstones t WHERE t.external_user_hash = $2
        )`,
    resolveParams,
  );
  const resolvedRow = resolved.rows[0];
  if (resolvedRow) {
    return {
      keyId: null,
      accountId: resolvedRow.account_id,
      accountName: resolvedRow.account_name,
      agentId: resolvedRow.agent_id,
      scopes: [...scopeNames],
      writePaths: [],
      driveIds: resolvedRow.deleting_at ? [] : (resolvedRow.drive_ids ?? []),
      userId,
    };
  }
  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [userId]);
    if (
      (
        await client.query('SELECT 1 FROM console_user_tombstones WHERE external_user_hash = $1', [
          userHash,
        ])
      ).rowCount
    )
      throw new ApiError('unauthorized', 'The console session is invalid.');
    const existing = await client.query(
      'SELECT id, name, deleting_at FROM accounts WHERE external_clerk_user_id = $1',
      [userId],
    );
    if (existing.rows[0]?.deleting_at) {
      const agent = await client.query(
        "SELECT id FROM agents WHERE account_id = $1 AND name = '__console__'",
        [existing.rows[0].id],
      );
      if (!agent.rows[0])
        throw new ApiError('unauthorized', 'The console session is no longer valid.');
      return {
        keyId: null,
        accountId: existing.rows[0].id as string,
        accountName: existing.rows[0].name as string,
        agentId: agent.rows[0]?.id as string,
        scopes: [...scopeNames],
        writePaths: [],
        driveIds: [],
        userId,
      };
    }
    const account = await client.query(
      `INSERT INTO accounts (name, external_clerk_user_id)
       VALUES ('Personal workspace', $1)
       ON CONFLICT (external_clerk_user_id) WHERE external_clerk_user_id IS NOT NULL
       DO UPDATE SET external_clerk_user_id = EXCLUDED.external_clerk_user_id
       RETURNING id, name`,
      [userId],
    );
    const accountId = account.rows[0].id as string;
    const agent = await client.query(
      `INSERT INTO agents (account_id, name) VALUES ($1, '__console__')
       ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [accountId],
    );
    const drives =
      driveSelection === 'none'
        ? { rows: [] }
        : await client.query(
            `SELECT id FROM drives WHERE account_id = $1${typeof driveSelection === 'object' ? ' AND id = $2::uuid' : ''} ORDER BY id`,
            typeof driveSelection === 'object' ? [accountId, driveSelection.driveId] : [accountId],
          );
    return {
      keyId: null,
      accountId,
      accountName: account.rows[0].name as string,
      agentId: agent.rows[0].id as string,
      scopes: [...scopeNames],
      writePaths: [],
      driveIds: drives.rows.map((row) => row.id as string),
      userId,
    };
  });
}

function need(auth: Auth, scope: string, driveId?: string) {
  if (!auth.scopes.includes(scope))
    throw new ApiError('permission_denied', `The API key lacks the "${scope}" scope.`);
  if (driveId && !auth.driveIds.includes(driveId)) {
    throw new ApiError('permission_denied', 'The API key is not scoped to this drive.');
  }
}

function needWritePath(auth: Auth, path: string) {
  if (!withinWritePaths(auth.writePaths, path))
    throw new ApiError(
      'permission_denied',
      `The API key may only write under ${auth.writePaths.join(', ')}.`,
    );
}

function manage(auth: Auth) {
  need(auth, 'manage');
}

function driveQuota(value: unknown, fallback: bigint) {
  if (value === undefined) return Number(fallback);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ApiError('validation_error', 'quotaBytes must be a positive safe integer.');
  }
  return value;
}

function billingFlags() {
  return {
    checkoutConfigured: checkoutConfigured(),
    egressMeteringConfigured: egressMeteringConfigured(),
    egressNotMetered: process.env.S3_EGRESS_METERING === 'none',
    emailConfigured: emailConfigured(),
  };
}

async function machineId(client: PoolClient, auth: Auth, request: Request) {
  const name = request.headers.get('x-agent-drive-machine') ?? 'unknown';
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._:@-]{0,127}$/u.test(name)) {
    throw new ApiError('validation_error', 'The machine name is invalid.');
  }
  const result = await client.query(
    `INSERT INTO machines (account_id, agent_id, name) VALUES ($1, $2, $3)
     ON CONFLICT (account_id, agent_id, name) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [auth.accountId, auth.agentId, name],
  );
  return result.rows[0].id as string;
}

function response(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function deletionJobOutput(row: Row) {
  return {
    deletion: {
      id: row.id,
      kind: row.kind,
      targetId: row.target_id,
      status: row.completed_at ? 'complete' : row.last_error ? 'blocked' : 'pending',
      requestedAt: row.requested_at,
      notBefore: row.not_before,
      completedAt: row.completed_at,
      lastError: row.last_error,
    },
  };
}

function rowVersion(row: Row) {
  return {
    id: row.id,
    path: row.path,
    ciphertextSize: Number(row.ciphertext_size),
    wrappedKey: row.wrapped_key,
    agentId: row.agent_id,
    machineId: row.machine_id,
    userId: row.user_id,
    tags: row.tags ?? [],
    description: row.description,
    createdAt: row.created_at,
  };
}

function errorStatus(error: unknown) {
  return error instanceof ApiError ? error.status : 500;
}

export function actionFor(method: string, parts: string[], bearer = false) {
  if (bearer && parts[0] === 'device' && parts.length === 2 && method === 'GET')
    return 'device.read';
  if (bearer && parts[0] === 'device' && parts.length === 3 && parts[2] === 'grant')
    return 'device.grant';
  if (parts[0] === 'device' && parts.length === 2 && method === 'GET') return 'console.device.read';
  if (parts[0] === 'device' && parts.length === 3 && method === 'POST' && parts[2] === 'approve')
    return 'console.device.approve';
  if (parts[0] === 'device' && parts.length === 3 && method === 'POST' && parts[2] === 'deny')
    return 'console.device.deny';
  if (!bearer && parts[0] === 'oauth' && parts.length === 2) {
    if (parts[1] === 'request' && method === 'GET') return 'console.oauth.request';
    if (parts[1] === 'approve' && method === 'POST') return 'console.oauth.approve';
  }
  if (parts.length === 1 && parts[0] === 'deletions' && method === 'GET')
    return 'console.deletions.list';
  if (parts.length === 1 && parts[0] === 'audit' && method === 'GET') return 'console.audit.list';
  if (parts[0] === 'account-key') {
    if (parts.length === 1)
      return (
        {
          GET: bearer ? 'account_key.read' : 'console.account_key.read',
          POST: 'console.account_key.create',
          PATCH: 'console.account_key.update',
          DELETE: 'console.account_key.reset',
        }[method] ?? 'unknown'
      );
    if (parts.length === 2 && parts[1] === 'slots' && method === 'GET')
      return 'console.account_key.slots';
    if (parts.length === 2 && parts[1] === 'passkey' && method === 'POST')
      return 'console.account_key.passkey';
  }
  if (
    bearer &&
    parts.length === 3 &&
    parts[0] === 'drives' &&
    parts[2] === 'account-key-slot' &&
    method === 'POST'
  )
    return 'drive.account_key_slot.put';
  if (parts.length === 3 && parts[0] === 'drives' && parts[2] === 'account-key') {
    if (method === 'POST') return 'console.drive.account_key.put';
    if (method === 'DELETE') return 'console.drive.account_key.delete';
  }
  if (parts.length === 1 && parts[0] === 'account' && method === 'DELETE')
    return 'console.account.delete';
  if (parts.length === 2 && parts[0] === 'drives' && method === 'DELETE')
    return 'console.drive.delete';
  if (parts.length === 1 && parts[0] === 'session' && method === 'GET')
    return 'console.session.read';
  if (parts.length === 1 && parts[0] === 'usage' && method === 'GET')
    return bearer ? 'usage.read' : 'console.usage.read';
  if (parts.length === 2 && parts[0] === 'usage' && parts[1] === 'folders' && method === 'GET')
    return bearer ? 'usage.folders.read' : 'console.usage.folders.read';
  if (parts[0] === 'billing') {
    if (parts.length === 1 && method === 'GET') return 'billing.read';
    if (parts.length === 2 && parts[1] === 'statements' && method === 'GET')
      return 'billing.statements.list';
    if (parts.length === 2 && parts[1] === 'settings' && method === 'PATCH')
      return 'billing.settings.update';
    if (parts.length === 2 && parts[1] === 'checkout' && method === 'POST')
      return 'billing.checkout';
    if (parts.length === 2 && parts[1] === 'portal' && method === 'POST') return 'billing.portal';
  }
  if (parts.length === 1 && parts[0] === 'whoami' && method === 'GET') return 'whoami.read';
  if (parts.length === 1 && parts[0] === 'agents' && method === 'GET') return 'agents.list';
  if (parts.length === 1 && parts[0] === 'agents' && method === 'POST') return 'agents.create';
  if (parts.length === 1 && parts[0] === 'drives' && method === 'GET') return 'drives.list';
  if (parts.length === 1 && parts[0] === 'drives' && method === 'POST') return 'drives.create';
  if (parts.length === 1 && parts[0] === 'keys' && method === 'GET') return 'keys.list';
  if (parts.length === 1 && parts[0] === 'keys' && method === 'POST') return 'keys.create';
  if (parts.length === 2 && parts[0] === 'keys' && method === 'DELETE') return 'keys.revoke';
  if (parts.length === 3 && parts[0] === 'agents' && parts[2] === 'revoke' && method === 'POST')
    return 'agents.revoke';
  const actions: Record<string, string> = {
    'POST:put': 'drive.put',
    'POST:commit': 'drive.commit',
    'POST:commit-job-claim': 'drive.commit_job_claim',
    'GET:get': 'drive.get',
    'GET:list': 'drive.list',
    'POST:move': 'drive.move',
    'POST:rename': 'drive.rename',
    'POST:unlink': 'drive.delete',
    'POST:copy': 'drive.copy',
    'POST:delete': 'drive.delete',
    'POST:mkdir': 'drive.mkdir',
    'POST:rmdir': 'drive.rmdir',
    'POST:restore': 'drive.restore',
    'GET:versions': 'drive.versions',
    'GET:recent': 'drive.recent',
    'GET:search': 'drive.search',
    'GET:trash': 'drive.trash',
  };
  if (parts.length === 3 && parts[0] === 'drives' && parts[2] === 'trace-inbox') {
    if (method === 'GET') return 'drive.trace_inbox.read';
    if (method === 'POST')
      return bearer ? 'drive.trace_inbox.create' : 'console.drive.trace_inbox.create';
  }
  if (
    parts.length === 4 &&
    parts[0] === 'drives' &&
    parts[2] === 'trace-inbox' &&
    parts[3] === 'challenge' &&
    method === 'POST'
  )
    return 'console.drive.trace_inbox.challenge';
  if (parts.length === 3 && parts[0] === 'drives' && parts[2] === 'webhook-token') {
    const action = { GET: 'read', POST: 'create', DELETE: 'revoke' }[method];
    if (action) return `console.drive.webhook_token.${action}`;
  }
  if (parts.length === 3 && parts[0] === 'drives' && parts[2] === 'shares')
    return `share.${method === 'POST' ? 'create' : method === 'GET' ? 'list' : 'unknown'}`;
  if (parts.length === 4 && parts[0] === 'drives' && parts[2] === 'shares') return 'share.revoke';
  if (parts.length === 3 && parts[0] === 'drives' && parts[2] === 'requests')
    return `request.${method === 'POST' ? 'create' : method === 'GET' ? 'list' : 'unknown'}`;
  if (parts.length === 4 && parts[0] === 'drives' && parts[2] === 'requests')
    return 'request.revoke';
  if (parts.length === 3 && parts[0] === 'drives' && parts[2] === 'key-backup' && method === 'POST')
    return 'drive.key_backup';
  if (parts.length === 3 && parts[0] === 'drives')
    return actions[`${method}:${parts[2]}`] ?? 'unknown';
  return 'unknown';
}

// Safe server log for unauthenticated, unreserved failures: action, status, and
// error code only — never headers, tokens, or request bodies.
function logUnaudited(context: RequestContext) {
  console.warn(
    JSON.stringify({
      event: 'request.unaudited',
      action: context.action,
      status: context.status,
      errorCode: context.errorCode ?? null,
    }),
  );
}

async function audit(
  context: RequestContext,
  client: PoolClient | ReturnType<typeof getPool> = getPool(),
  pending = false,
) {
  const outcome = pending ? 'pending' : context.status >= 400 ? 'failure' : 'success';
  if (context.auditId && !pending) {
    if (context.action === 'drive.rename.replay') {
      await client.query(
        `UPDATE audit_events SET action = $2 WHERE id = $1 AND outcome = 'pending'`,
        [context.auditId, context.action],
      );
    }
    const updated = await client.query(
      `UPDATE audit_events SET outcome = $2, error_code = $3, http_status = $4
       WHERE id = $1 AND outcome = 'pending'`,
      [context.auditId, outcome, context.errorCode ?? null, context.status],
    );
    if (updated.rowCount !== 1) {
      // Rename transactions finalize this reservation with the receipt. A lost COMMIT reply can
      // still reach this request finalizer after that transaction committed successfully.
      if (context.action === 'drive.rename') {
        const existing = await client.query<{ action: string; outcome: string }>(
          'SELECT action, outcome FROM audit_events WHERE id = $1',
          [context.auditId],
        );
        if (existing.rows[0]?.action === 'drive.rename' && existing.rows[0].outcome === 'success')
          return context.auditId;
      }
      throw new Error('The reserved audit event was not found.');
    }
    return context.auditId;
  }
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO audit_events
      (api_key_id, account_id, agent_id, user_id, action, outcome, error_code, http_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      context.auth?.keyId ?? null,
      context.auth?.accountId ?? context.accountId ?? null,
      context.auth?.agentId ?? null,
      context.auth?.userId ?? null,
      context.action,
      outcome,
      context.errorCode ?? null,
      pending ? 102 : context.status,
    ],
  );
  return inserted.rows[0]!.id;
}

async function reserveOperation(context: RequestContext) {
  const accountId = context.auth?.accountId ?? context.accountId;
  if (!accountId) throw new Error('An account is required to reserve an operation.');
  context.auditId = await withTransaction(async (client) => {
    if (context.action === 'share.access' || context.action === 'request.access') {
      await enforceShareRateLimit(client, accountId, context.action);
    }
    await enforceOperationBudget(client, accountId);
    return audit(context, client, true);
  });
}

async function ensureDrive(auth: Auth, driveId: string) {
  if (!auth.driveIds.includes(driveId)) {
    throw new ApiError('permission_denied', 'The API key is not scoped to this drive.');
  }
  const result = await getPool().query(
    `SELECT d.id, d.account_id, d.name, d.quota_bytes, d.agent_only
       FROM drives d JOIN accounts a ON a.id = d.account_id
      WHERE d.id = $1 AND d.deleting_at IS NULL AND a.deleting_at IS NULL`,
    [driveId],
  );
  if (!result.rows[0]) throw new ApiError('not_found', 'Drive not found.');
  if (result.rows[0].account_id !== auth.accountId) {
    throw new ApiError('permission_denied', 'The API key is not authorized for this drive.');
  }
  return result.rows[0] as Row;
}

function collection(
  rows: Row[],
  limit: number,
  valueOf: (row: Row) => string,
  idOf: (row: Row) => string = (row) => row.id,
) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      rows.length > limit && last ? encodeCursor({ value: valueOf(last), id: idOf(last) }) : null,
  };
}

// Microsecond-exact ISO text for cursors (Date.parse accepts it; created_at::text does not parse).
const isoText = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// Flat sort=modified reuses the 'timestamp' cursor; a path cursor must not reach the SQL cast.
function decodeModifiedCursor(cursor: string | undefined) {
  const decoded = decodeCursor(cursor, 'timestamp');
  if (decoded && !isoMicros(decoded.value))
    throw new ApiError('validation_error', 'cursor is invalid.');
  return decoded;
}

// Immediate children of `base` (files and folders). Filters apply to files before grouping.
// The path grouping also uses explicit directory paths, so empty descendants keep their virtual
// ancestors visible after the files that first created those ancestors have been deleted.
async function listChildren(
  url: URL,
  accountId: string,
  driveId: string,
  p: string,
  sort: ListSort,
  limit: number,
  cursor: string | undefined,
) {
  const base = p || '/';
  const bind = createHash('sha256')
    .update(`${driveId}\0${base}\0${sort}`)
    .digest('base64url')
    .slice(0, 16);
  const decoded = decodeCursor(cursor, 'child', sort);
  if (decoded && decoded.bind !== bind)
    throw new ApiError('validation_error', 'cursor is invalid.');
  const params: unknown[] = [driveId, `${escapeLikeLiteral(base)}%`, base];
  const filters = appendFileFilters(url, params, true, accountId);
  let outer = '';
  if (decoded) {
    if (sort === 'modified') {
      params.push(decoded.value, decoded.id);
      const [v, k] = [params.length - 1, params.length];
      outer = `WHERE created_at < $${v}::timestamptz OR (created_at = $${v}::timestamptz AND key COLLATE "C" > $${k})`;
    } else {
      params.push(decoded.id);
      outer = `WHERE key COLLATE "C" > $${params.length}`;
    }
  }
  params.push(limit + 1);
  const rows = await getPool().query(
    `WITH live AS (
       SELECT f.id, f.path, substr(f.path, length($3::text) + 1) AS rest, v.id AS version_id,
              v.ciphertext_size, v.agent_id, v.machine_id, v.user_id, v.tags, v.description, v.created_at
         FROM files f JOIN versions v ON v.id = f.current_version_id
        WHERE f.drive_id = $1 AND f.deleted_at IS NULL AND f.path LIKE $2 ESCAPE '\\'${filters}
     ), explicit_dirs AS (
       SELECT d.id, d.path, d.created_at,
              substr(d.path, length($3::text) + 1) AS rest
         FROM drive_directories d
        WHERE d.drive_id = $1 AND d.path LIKE $2 ESCAPE '\\'
     ), folder_members AS (
       SELECT split_part(rest, '/', 1) AS parent_name,
              split_part(rest, '/', 2) ||
                CASE WHEN split_part(rest, '/', 3) <> '' THEN '/' ELSE '' END AS child_key,
              ciphertext_size, created_at
         FROM live WHERE strpos(rest, '/') > 0
       UNION ALL
       SELECT split_part(rest, '/', 1), split_part(rest, '/', 2) || '/',
              0::bigint, created_at
         FROM explicit_dirs WHERE strpos(rest, '/') > 0
     ), folder_stats AS (
       SELECT parent_name, count(DISTINCT child_key)::bigint AS items,
              sum(ciphertext_size)::bigint AS ciphertext_size, max(created_at) AS created_at
         FROM folder_members GROUP BY parent_name
     ), folder_candidates AS (
       SELECT NULL::uuid AS id, $3 || s.parent_name AS path, s.items, s.ciphertext_size,
              s.created_at
         FROM folder_stats s
       UNION ALL
       SELECT d.id, d.path, COALESCE(s.items, 0::bigint),
              COALESCE(s.ciphertext_size, 0::bigint), GREATEST(d.created_at, s.created_at)
         FROM explicit_dirs d
         LEFT JOIN folder_stats s ON s.parent_name = d.rest
        WHERE strpos(d.rest, '/') = 0
     ), folders AS (
       SELECT 'folder' AS kind,
              (array_agg(id) FILTER (WHERE id IS NOT NULL))[1] AS id,
              path, NULL::uuid AS version_id,
              max(ciphertext_size)::bigint AS ciphertext_size,
              NULL::uuid AS agent_id, NULL::uuid AS machine_id, NULL::text AS user_id,
              NULL::text[] AS tags, NULL::text AS description, max(created_at) AS created_at,
              max(items)::bigint AS items, path || '/' AS key
         FROM folder_candidates GROUP BY path
     ), direct_files AS (
       SELECT 'file' AS kind, id, path, version_id, ciphertext_size, agent_id, machine_id, user_id,
              tags, description, created_at, NULL::bigint AS items, path AS key
         FROM live WHERE strpos(rest, '/') = 0
     ), children AS (
       SELECT * FROM direct_files
       UNION ALL
       SELECT * FROM folders
     )
     SELECT *, ${isoText('created_at')} AS cursor_created_at FROM children ${outer}
      ORDER BY ${sort === 'modified' ? 'created_at DESC, ' : ''}key COLLATE "C" LIMIT $${params.length}`,
    params,
  );
  const page = rows.rows.slice(0, limit);
  const last = rows.rows[limit - 1];
  return {
    items: page.map((r) =>
      r.kind === 'folder'
        ? {
            kind: r.kind,
            path: r.path,
            ...(r.id ? { directory_id: r.id } : {}),
            items: Number(r.items),
            ciphertext_size: r.ciphertext_size,
            created_at: r.created_at,
          }
        : {
            kind: r.kind,
            id: r.id,
            path: r.path,
            version_id: r.version_id,
            ciphertext_size: r.ciphertext_size,
            agent_id: r.agent_id,
            machine_id: r.machine_id,
            user_id: r.user_id,
            tags: r.tags,
            description: r.description,
            created_at: r.created_at,
          },
    ),
    nextCursor:
      rows.rows.length > limit
        ? encodeCursor(
            sort === 'modified'
              ? { k: last.key, t: last.cursor_created_at, b: bind }
              : { k: last.key, b: bind },
          )
        : null,
  };
}

async function makeDirectory(request: Request, auth: Auth, driveId: string) {
  need(auth, 'write', driveId);
  const body = await jsonBody(request);
  onlyFields(body, ['path']);
  const path = canonicalPath(body.path);
  needWritePath(auth, path);
  const parent = path.slice(0, path.lastIndexOf('/')) || '/';
  const created = await withTransaction(async (client) => {
    await lockBillingAccount(client, auth.accountId);
    const lockedDrive = await client.query(
      'SELECT id FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
      [driveId, auth.accountId],
    );
    if (!lockedDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');

    const fileAtPath = await client.query(
      'SELECT id FROM files WHERE drive_id = $1 AND path = $2',
      [driveId, path],
    );
    if (fileAtPath.rowCount)
      throw new ApiError('conflict', 'A file already exists at this directory path.');
    const directoryAtPath = await client.query(
      'SELECT id FROM drive_directories WHERE drive_id = $1 AND path = $2',
      [driveId, path],
    );
    if (directoryAtPath.rowCount) throw new ApiError('conflict', 'The directory already exists.');

    const childrenAtPath = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM files
          WHERE drive_id = $1 AND deleted_at IS NULL AND strpos(path, $2 || '/') = 1
       ) OR EXISTS (
         SELECT 1 FROM drive_directories
          WHERE drive_id = $1 AND strpos(path, $2 || '/') = 1
       ) AS has_children`,
      [driveId, path],
    );
    if (childrenAtPath.rows[0]!.has_children)
      throw new ApiError('conflict', 'A directory already exists at this path.');

    await assertNoLiveFileNamespaceCollision(client, driveId, path, null);

    if (parent !== '/') {
      const parentDirectoryPrefix = `${parent.replace(/[\\%_]/g, '\\$&')}/%`;
      const parentState = await client.query(
        `SELECT
           EXISTS (SELECT 1 FROM drive_directories WHERE drive_id = $1 AND path = $2) AS has_explicit_directory,
           (EXISTS (SELECT 1 FROM files WHERE drive_id = $1 AND deleted_at IS NULL AND strpos(path, $2 || '/') = 1)
             OR EXISTS (SELECT 1 FROM drive_directories WHERE drive_id = $1 AND path LIKE $3 ESCAPE '\\')) AS has_implicit_directory,
           EXISTS (SELECT 1 FROM files WHERE drive_id = $1 AND path = $2) AS has_file_at_path`,
        [driveId, parent, parentDirectoryPrefix],
      );
      const state = parentState.rows[0] as {
        has_explicit_directory: boolean;
        has_implicit_directory: boolean;
        has_file_at_path: boolean;
      };
      if (!state.has_explicit_directory && !state.has_implicit_directory) {
        if (state.has_file_at_path) throw new ApiError('conflict', 'The parent path is a file.');
        throw new ApiError('not_found', 'The parent directory does not exist.');
      }
    }

    const result = await client.query(
      `INSERT INTO drive_directories (drive_id, path)
       VALUES ($1, $2)
       RETURNING id, path, created_at`,
      [driveId, path],
    );
    return result.rows[0] as Row;
  });
  return response(
    { path: created.path, directory_id: created.id, created_at: created.created_at },
    201,
  );
}

async function removeDirectory(request: Request, auth: Auth, driveId: string) {
  need(auth, 'delete', driveId);
  const body = await jsonBody(request);
  onlyFields(body, ['path']);
  const path = canonicalPath(body.path);
  needWritePath(auth, path);
  const removed = await withTransaction(async (client) => {
    await lockBillingAccount(client, auth.accountId);
    const lockedDrive = await client.query(
      'SELECT id FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
      [driveId, auth.accountId],
    );
    if (!lockedDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');
    const directory = await client.query(
      'SELECT id FROM drive_directories WHERE drive_id = $1 AND path = $2 FOR UPDATE',
      [driveId, path],
    );
    if (!directory.rowCount) throw new ApiError('not_found', 'Directory not found.');
    const children = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM files
          WHERE drive_id = $1 AND deleted_at IS NULL
            AND (path = $2 OR strpos(path, $2 || '/') = 1)
       ) OR EXISTS (
         SELECT 1 FROM drive_directories
          WHERE drive_id = $1 AND path <> $2 AND strpos(path, $2 || '/') = 1
       ) AS has_children`,
      [driveId, path],
    );
    if (children.rows[0]!.has_children)
      throw new ApiError('conflict', 'The directory is not empty.');
    await client.query('DELETE FROM drive_directories WHERE id = $1', [directory.rows[0]!.id]);
    return { path };
  });
  return response(removed);
}

export function appendFileFilters(
  url: URL,
  params: unknown[],
  includeQuery: boolean,
  accountId?: string,
) {
  const clauses: string[] = [];
  const q = includeQuery ? queryValue(url, 'q', 128) : null;
  if (q) {
    params.push(escapedLike(q));
    clauses.push(`f.path ILIKE $${params.length} ESCAPE '\\'`);
  }
  const tag = queryValue(url, 'tag', 64);
  const agentId = queryValue(url, 'agentId', 64);
  const machine = queryValue(url, 'machine', 128);
  const user = queryValue(url, 'user', 256);
  if (tag) {
    params.push(tag);
    clauses.push(`$${params.length} = ANY(v.tags)`);
  }
  if (agentId) {
    params.push(uuid(agentId, 'agentId'));
    clauses.push(`v.agent_id = $${params.length}`);
  }
  if (machine) {
    if (!accountId) {
      throw new ApiError('internal_error', 'Account scope is required for machine filtering.');
    }
    params.push(accountId, machine);
    clauses.push(
      `v.machine_id IN (SELECT id FROM machines WHERE account_id = $${params.length - 1} AND name = $${params.length})`,
    );
  }
  if (user) {
    params.push(user);
    clauses.push(`v.user_id = $${params.length}`);
  }
  return clauses.map((clause) => ` AND ${clause}`).join('');
}

async function controlPlane(request: Request, auth: Auth, parts: string[], isConsole = false) {
  const method = request.method;
  const url = new URL(request.url);
  if (parts[0] === 'device') return bearerDeviceEndpoint(request, auth, parts);
  if (parts.length === 1 && parts[0] === 'whoami' && method === 'GET') {
    return response({
      accountId: auth.accountId,
      agentId: auth.agentId,
      keyId: auth.keyId,
      scopes: auth.scopes,
      writePaths: auth.writePaths,
      driveIds: auth.scopes.includes('manage') ? null : auth.driveIds,
      ...billingFlags(),
    });
  }
  if (parts.length === 1 && parts[0] === 'agents' && method === 'GET') {
    manage(auth);
    const { limit, cursor } = page(new URL(request.url));
    const decoded = decodeCursor(cursor, 'name');
    const params: unknown[] = [auth.accountId];
    let where = 'a.account_id = $1';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ' AND (a.name, a.id) > ($2, $3::uuid)';
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `WITH agent_page AS (
         SELECT a.id, a.name, a.created_at
           FROM agents a
          WHERE ${where}
          ORDER BY a.name, a.id
          LIMIT $${params.length}
       ), key_counts AS (
         SELECT k.agent_id, count(*)::int AS total_key_count,
                count(*) FILTER (WHERE k.revoked_at IS NULL)::int AS active_key_count
           FROM api_keys k JOIN agent_page p ON p.id = k.agent_id
          WHERE k.account_id = $1
          GROUP BY k.agent_id
       )
       SELECT p.id, p.name, p.created_at,
              COALESCE(key_counts.total_key_count, 0)::int AS total_key_count,
              COALESCE(key_counts.active_key_count, 0)::int AS active_key_count
         FROM agent_page p LEFT JOIN key_counts ON key_counts.agent_id = p.id
        ORDER BY p.name, p.id`,
      params,
    );
    return response(collection(rows.rows as Row[], limit, (row) => row.name));
  }
  if (parts.length === 1 && parts[0] === 'agents' && method === 'POST') {
    manage(auth);
    const body = await jsonBody(request);
    const name = stringField(body, 'name', { required: true, max: 128 })!;
    const result = await withTransaction(async (client) => {
      // Account row first, as provisioning and claim merges take it before agent rows: inserting
      // the name first and then waiting on the account (the foreign key check) could deadlock
      // with a merge renaming an agent to the same name.
      await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR KEY SHARE', [auth.accountId]);
      return client.query(
        `INSERT INTO agents (account_id, name) VALUES ($1, $2)
         ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id, name, created_at`,
        [auth.accountId, name],
      );
    });
    return response(result.rows[0], 200);
  }
  if (parts.length === 1 && parts[0] === 'drives' && method === 'GET') {
    if (!auth.scopes.includes('manage')) need(auth, 'read');
    const { limit, cursor } = page(new URL(request.url));
    const decoded = decodeCursor(cursor, 'name');
    const params: unknown[] = [
      auth.accountId,
      auth.scopes.includes('manage') ? null : auth.driveIds,
    ];
    let where = 'account_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ' AND (name, id) > ($3, $4::uuid)';
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT id, name, quota_bytes, created_at, key_backup_at, key_backup_method, agent_only AS "agentOnly" FROM drives WHERE deleting_at IS NULL AND ${where} ORDER BY name, id LIMIT $${params.length}`,
      params,
    );
    return response(collection(rows.rows as Row[], limit, (row) => row.name));
  }
  if (
    parts.length === 3 &&
    parts[0] === 'drives' &&
    parts[2] === 'key-backup' &&
    method === 'POST'
  ) {
    const driveId = uuid(parts[1], 'drive id');
    need(auth, 'write');
    const body = await jsonBody(request);
    const unknown = Object.keys(body).find((name) => name !== 'method');
    if (unknown !== undefined)
      throw new ApiError('validation_error', `Unknown field: ${unknown.slice(0, 64)}.`);
    const backupMethod = body.method;
    if (backupMethod !== 'file' && backupMethod !== 'stdout' && backupMethod !== 'env')
      throw new ApiError('validation_error', 'method must be "file", "stdout", or "env".');
    const result = await getPool().query(
      `UPDATE drives SET key_backup_at = now(), key_backup_method = $3
        WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL AND id = ANY($4::uuid[])
        RETURNING key_backup_at, key_backup_method`,
      [driveId, auth.accountId, backupMethod, auth.driveIds],
    );
    if (!result.rows[0]) throw new ApiError('not_found', 'Drive not found.');
    return response({
      keyBackupAt: result.rows[0].key_backup_at,
      keyBackupMethod: result.rows[0].key_backup_method,
    });
  }
  if (parts[0] === 'drives' && parts.length === 1 && method === 'POST') {
    manage(auth);
    const body = await jsonBody(request);
    const name = stringField(body, 'name', { required: true, max: 128 })!;
    if (body.agentOnly !== undefined && typeof body.agentOnly !== 'boolean')
      throw new ApiError('validation_error', 'agentOnly must be a boolean.');
    const agentOnly = body.agentOnly === true;
    const result = await withTransaction(async (client) => {
      await lockBillingAccount(client, auth.accountId);
      const existing = await client.query(
        'SELECT id, name, quota_bytes, created_at, agent_only AS "agentOnly" FROM drives WHERE account_id = $1 AND deleting_at IS NULL AND name = $2',
        [auth.accountId, name],
      );
      // A create-by-name never changes an existing drive's agent-only state.
      if (existing.rows[0]) return { ...existing.rows[0], created: false };
      await enforceWriteBudget(client, auth.accountId, { drives: 1n });
      const quota = driveQuota(body.quotaBytes, DEFAULT_DRIVE_QUOTA_BYTES);
      const created = await client.query(
        `INSERT INTO drives (account_id, name, quota_bytes, agent_only) VALUES ($1, $2, $3, $4)
         RETURNING id, name, quota_bytes, created_at, agent_only AS "agentOnly"`,
        [auth.accountId, name, quota, agentOnly],
      );
      return { ...created.rows[0], created: true };
    });
    return response(result, 200);
  }
  if (parts.length === 1 && parts[0] === 'account-key' && method === 'GET') {
    const result = await getPool().query(
      'SELECT id, format, public_key FROM account_keys WHERE account_id = $1',
      [auth.accountId],
    );
    const key = result.rows[0];
    return response(
      key ? { keyId: key.id, publicKey: key.public_key, format: key.format } : { accountKey: null },
    );
  }
  if (
    parts.length === 3 &&
    parts[0] === 'drives' &&
    parts[2] === 'account-key-slot' &&
    method === 'POST'
  ) {
    const driveId = uuid(parts[1], 'drive id');
    // A manage-scoped key creates drives, so it can seal them too; otherwise write on the drive.
    if (!auth.scopes.includes('manage')) need(auth, 'write', driveId);
    const body = await jsonBody(request);
    onlyFields(body, ['keyId', 'sealed']);
    const keyId = uuid(typeof body.keyId === 'string' ? body.keyId : undefined, 'keyId');
    const sealed = sealedSlotField(body.sealed);
    const result = await withTransaction(async (client) => {
      const key = await lockVault(client, auth.accountId);
      if (!key) throw new ApiError('conflict', 'The account has no account key yet.');
      if (key.id !== keyId)
        throw new ApiError('conflict', 'The account key changed. Fetch it again and reseal.');
      const drive = await client.query(
        'SELECT id, agent_only FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
        [driveId, auth.accountId],
      );
      if (!drive.rows[0]) throw new ApiError('not_found', 'Drive not found.');
      if (drive.rows[0].agent_only)
        throw new ApiError(
          'conflict',
          'This drive is agent-only; it cannot hold an account-key slot.',
        );
      const inserted = await client.query(
        `INSERT INTO account_key_slots (drive_id, account_id, account_key_id, format, sealed)
         VALUES ($1, $2, $3, 1, $4::jsonb) ON CONFLICT (drive_id) DO NOTHING RETURNING revision`,
        [driveId, auth.accountId, key.id, JSON.stringify(sealed)],
      );
      if (!inserted.rows[0]) return { status: 'exists' as const };
      return { status: 'created' as const, revision: Number(inserted.rows[0].revision) };
    });
    return response(result, result.status === 'exists' ? 200 : 201);
  }
  if (parts.length === 1 && parts[0] === 'keys' && method === 'GET') {
    manage(auth);
    const { limit, cursor } = page(new URL(request.url));
    const decoded = decodeCursor(cursor, 'timestamp');
    const params: unknown[] = [auth.accountId];
    let where = 'account_id = $1';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ' AND (created_at, id) > ($2::timestamptz, $3::uuid)';
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT id, agent_id, label, drive_ids, scopes, write_paths, issued_by_agent_id, revoked_at, created_at,
              created_at::text AS cursor_created_at
         FROM api_keys WHERE ${where} ORDER BY created_at, id LIMIT $${params.length}`,
      params,
    );
    return response(collection(rows.rows as Row[], limit, (row) => row.cursor_created_at));
  }
  if (parts.length === 1 && parts[0] === 'keys' && method === 'POST') {
    const delegated = !auth.scopes.includes('manage');
    const body = await jsonBody(request);
    if (delegated) {
      // A delegate key creates a new agent; it never attaches keys to an existing identity.
      if (!auth.scopes.includes('delegate'))
        throw new ApiError('permission_denied', 'The API key needs the delegate scope.');
      if (body.agentId !== undefined)
        throw new ApiError('validation_error', 'agentId is not allowed; pass agentName.');
    }
    const agentName = delegated
      ? stringField(body, 'agentName', { required: true, max: 64 })!
      : undefined;
    const agentId = delegated
      ? undefined
      : uuid(stringField(body, 'agentId', { required: true }), 'agentId');
    const label = stringField(body, 'label', { required: true, max: 128 })!;
    if (!Array.isArray(body.driveIds) || body.driveIds.length > 100)
      throw new ApiError('validation_error', 'driveIds must be an array of UUIDs.');
    const drives = [
      ...new Set(
        body.driveIds.map((value) =>
          uuid(typeof value === 'string' ? value : undefined, 'driveId'),
        ),
      ),
    ];
    if (
      !Array.isArray(body.scopes) ||
      body.scopes.length === 0 ||
      body.scopes.some((value) => typeof value !== 'string' || !scopeNames.has(value))
    ) {
      throw new ApiError('validation_error', 'scopes must be a non-empty list of valid scopes.');
    }
    const scopes = [...new Set(body.scopes as string[])];
    const paths = writePaths(body);
    if (delegated) assertDelegation(auth, { driveIds: drives, scopes, writePaths: paths });
    if (agentId) {
      const agent = await getPool().query(
        'SELECT id FROM agents WHERE id = $1 AND account_id = $2',
        [agentId, auth.accountId],
      );
      if (!agent.rows[0]) throw new ApiError('not_found', 'Agent not found.');
    }
    const driveCheck = await getPool().query(
      'SELECT count(*)::int AS count FROM drives WHERE account_id = $1 AND deleting_at IS NULL AND id = ANY($2::uuid[])',
      [auth.accountId, drives],
    );
    if (Number(driveCheck.rows[0].count) !== drives.length)
      throw new ApiError('not_found', 'One or more drives were not found.');
    const token = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    const row = await withTransaction(async (client) => {
      let keyAgentId = agentId;
      if (agentName) {
        // Account row before the agent insert (see agent creation above).
        await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR KEY SHARE', [auth.accountId]);
        try {
          keyAgentId = (
            await client.query(
              'INSERT INTO agents (account_id, name) VALUES ($1, $2) RETURNING id',
              [auth.accountId, agentName],
            )
          ).rows[0].id as string;
        } catch (error) {
          if ((error as { code?: string }).code === '23505')
            throw new ApiError(
              'conflict',
              `An agent named "${agentName}" already exists; choose another name.`,
            );
          throw error;
        }
      }
      const result = await client.query(
        `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, write_paths, issued_by_agent_id)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7::text[], $8)
         RETURNING id, agent_id, label, drive_ids, scopes, write_paths, issued_by_agent_id, created_at`,
        [
          auth.accountId,
          keyAgentId,
          label,
          hashToken(token),
          drives,
          scopes,
          paths,
          delegated ? auth.agentId : null,
        ],
      );
      return result.rows[0];
    });
    return response({ ...row, token }, 201);
  }
  if (parts.length === 2 && parts[0] === 'keys' && method === 'DELETE') {
    manage(auth);
    const keyId = uuid(parts[1], 'key id');
    const row = await withTransaction(async (client) => {
      // A key's agent and OAuth client never change, so this unlocked read is safe to lock by.
      const key = await client.query<{ agent_id: string; oauth_client_id: string | null }>(
        'SELECT agent_id, oauth_client_id FROM api_keys WHERE id = $1 AND account_id = $2',
        [keyId, auth.accountId],
      );
      const owner = key.rows[0];
      // Canonical lock order: account, agent, request/code rows, then keys.
      if (owner) await lockBillingAccount(client, auth.accountId, { allowDeleting: true });
      if (owner?.oauth_client_id) {
        // Unredeemed codes for this app go before the key, or one would still mint a new key
        // after the revoke.
        await client.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [owner.agent_id]);
        await client.query(
          `UPDATE oauth_codes SET consumed_at = now(), mcp_wrapped = NULL
            WHERE agent_id = $1 AND client_id = $2 AND account_id = $3 AND consumed_at IS NULL`,
          [owner.agent_id, owner.oauth_client_id, auth.accountId],
        );
      }
      const result = await client.query(
        'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 AND account_id = $2 RETURNING id, revoked_at',
        [keyId, auth.accountId],
      );
      return result.rows[0];
    });
    if (!row) throw new ApiError('not_found', 'API key not found.');
    return response(row);
  }
  if (parts.length === 1 && parts[0] === 'usage' && method === 'GET') {
    const isFullAccount = isConsole || auth.scopes.includes('manage');
    if (!isFullAccount && !auth.scopes.includes('read'))
      throw new ApiError('permission_denied', 'The API key needs read or manage scope.');
    const requestedDrive = url.searchParams.get('drive');
    let allowedDriveIds: string[] | null = isFullAccount ? null : auth.driveIds;
    if (requestedDrive !== null) {
      const driveId = uuid(requestedDrive, 'drive');
      if (isFullAccount) {
        const owned = await getPool().query(
          `SELECT d.id FROM drives d JOIN accounts a ON a.id = d.account_id
            WHERE d.id = $1 AND d.account_id = $2 AND d.deleting_at IS NULL AND a.deleting_at IS NULL`,
          [driveId, auth.accountId],
        );
        if (!owned.rows[0]) throw new ApiError('not_found', 'Drive not found.');
      } else {
        await ensureDrive(auth, driveId);
        need(auth, 'read', driveId);
      }
      allowedDriveIds = [driveId];
    }
    const billing = await readOnlyBillingSnapshot(auth.accountId);
    const observedEgressConfigured = egressMeteringConfigured();
    const driveParams: unknown[] = [auth.accountId, billing.periodStart, billing.periodEnd];
    const driveIdParam =
      allowedDriveIds === null ? null : `$${driveParams.push(allowedDriveIds)}::uuid[]`;
    const driveFilter = driveIdParam ? `AND d.id = ANY(${driveIdParam})` : '';
    const ownedDriveFilter = driveIdParam ? `AND owned.id = ANY(${driveIdParam})` : '';
    const driveUsage = await getPool().query(
      `WITH version_usage AS (
         SELECT v.drive_id, COALESCE(SUM(v.ciphertext_size), 0)::bigint AS storage_bytes,
                COUNT(*)::int AS versions
           FROM versions v JOIN drives owned ON owned.id = v.drive_id
          WHERE owned.account_id = $1 ${ownedDriveFilter}
          GROUP BY v.drive_id
       ), live_usage AS (
         SELECT f.drive_id, COUNT(*)::int AS live_files
           FROM files f JOIN drives owned ON owned.id = f.drive_id
          WHERE owned.account_id = $1 AND f.deleted_at IS NULL ${ownedDriveFilter}
          GROUP BY f.drive_id
       )
       SELECT d.id, d.name, d.quota_bytes, d.deleting_at IS NOT NULL AS deleting,
              COALESCE(vu.storage_bytes, 0)::bigint AS storage_bytes,
              COALESCE(lu.live_files, 0)::int AS live_files,
              COALESCE((SELECT sum(e.bytes_sent) FROM billing_egress_events e
                WHERE e.drive_id = d.id AND e.occurred_at >= $2 AND e.occurred_at < $3), 0)::text AS egress_bytes,
              COALESCE(vu.versions, 0)::int AS versions
         FROM drives d
         LEFT JOIN version_usage vu ON vu.drive_id = d.id
         LEFT JOIN live_usage lu ON lu.drive_id = d.id
        WHERE d.account_id = $1 ${driveFilter}
        ORDER BY d.name, d.id`,
      driveParams,
    );
    const agentParams: unknown[] = [auth.accountId, billing.periodStart, billing.periodEnd];
    const agentDriveParam =
      allowedDriveIds === null ? null : `$${agentParams.push(allowedDriveIds)}::uuid[]`;
    const agentVersionDriveFilter = agentDriveParam ? `AND owned.id = ANY(${agentDriveParam})` : '';
    const agentEgressDriveFilter = agentDriveParam ? `AND drive_id = ANY(${agentDriveParam})` : '';
    const agentOpKeyFilter =
      !isFullAccount && auth.keyId
        ? `AND e.api_key_id = $${agentParams.push(auth.keyId)}::uuid`
        : '';
    const agentFilter = isFullAccount ? '' : `AND a.id = $${agentParams.push(auth.agentId)}::uuid`;
    const agentUsage = await getPool().query(
      `WITH version_usage AS (
         SELECT v.agent_id, COALESCE(SUM(v.ciphertext_size), 0)::bigint AS storage_bytes,
                COUNT(*)::int AS versions
           FROM versions v JOIN drives owned ON owned.id = v.drive_id
          WHERE owned.account_id = $1 ${agentVersionDriveFilter}
          GROUP BY v.agent_id
       ), operation_usage AS (
         SELECT e.agent_id, COUNT(*)::int AS operations
           FROM audit_events e
          WHERE e.account_id = $1 AND e.agent_id IS NOT NULL
            AND e.created_at >= $2 AND e.created_at < $3 AND e.outcome = 'success'
            AND e.action <> 'drive.rename.replay' ${agentOpKeyFilter}
          GROUP BY e.agent_id
       ), egress_usage AS (
         SELECT agent_id, COALESCE(sum(bytes_sent),0)::text AS egress_bytes
           FROM billing_egress_events
          WHERE account_id = $1 AND occurred_at >= $2 AND occurred_at < $3 ${agentEgressDriveFilter}
          GROUP BY agent_id
       )
       SELECT a.id, a.name,
              COALESCE(vu.storage_bytes, 0)::bigint AS storage_bytes,
              COALESCE(vu.versions, 0)::int AS versions,
              COALESCE(ou.operations, 0)::int AS operations,
              eu.egress_bytes
         FROM agents a
         LEFT JOIN version_usage vu ON vu.agent_id = a.id
         LEFT JOIN operation_usage ou ON ou.agent_id = a.id
         LEFT JOIN egress_usage eu ON eu.agent_id = a.id
        WHERE a.account_id = $1 ${agentFilter}
        ORDER BY a.name, a.id`,
      agentParams,
    );
    const drives = (driveUsage.rows as Row[]).map((row) => ({
      id: row.id,
      name: row.name,
      quotaBytes: Number(row.quota_bytes),
      deleting: Boolean(row.deleting),
      storageBytes: Number(row.storage_bytes),
      liveFiles: Number(row.live_files),
      versions: Number(row.versions),
      egressBytes: observedEgressConfigured ? String(row.egress_bytes) : null,
    }));
    const agents = (agentUsage.rows as Row[]).map((row) => ({
      id: row.id,
      name: row.name,
      storageBytes: Number(row.storage_bytes),
      versions: Number(row.versions),
      operations: Number(row.operations),
      egressBytes: observedEgressConfigured ? String(row.egress_bytes ?? 0) : null,
    }));
    const showAccountTotals = isFullAccount && requestedDrive === null;
    const scopedEgressBytes = observedEgressConfigured
      ? String(drives.reduce((total, drive) => total + BigInt(drive.egressBytes ?? '0'), 0n))
      : null;
    // Account-wide allowance usage and subscription state go only to full-account callers and to
    // keys from the remote MCP OAuth flow (the account owner connected that assistant). Other
    // scoped keys, such as delegated one-drive keys, get null, as they do for `operations`.
    // Counts only: no names, money, Stripe or email fields.
    const accountView =
      isFullAccount ||
      (auth.keyId !== null &&
        Boolean(
          (
            await getPool().query(
              'SELECT 1 FROM api_keys WHERE id = $1 AND account_id = $2 AND oauth_client_id IS NOT NULL',
              [auth.keyId, auth.accountId],
            )
          ).rowCount,
        ));
    const activeDrives = accountView
      ? (
          await getPool().query<{ n: number }>(
            'SELECT count(*)::int AS n FROM drives WHERE account_id = $1 AND deleting_at IS NULL',
            [auth.accountId],
          )
        ).rows[0]!.n
      : 0;
    return response({
      plan: billing.plan,
      subscriptionStatus: accountView ? billing.subscriptionStatus : null,
      // Calendar month end, when monthly allowances reset; the same for every account.
      periodEnd: billing.periodEnd,
      // Paid plans with configured rates and a live subscription bill overage instead of blocking.
      overageBilled: accountView
        ? billing.plan !== 'free' &&
          billing.overageConfigured &&
          ['active', 'trialing'].includes(billing.subscriptionStatus ?? '')
        : null,
      allowanceUsage: accountView
        ? {
            drives: activeDrives,
            storageBytes: billing.storageBytes,
            operations: billing.operations,
            downloadBytes: billing.authorizedEgressBytes,
          }
        : null,
      limits: {
        storageBytes: billing.limits.storageBytes,
        operations: billing.limits.operations,
        drives: billing.limits.drives,
        downloadBytes: billing.limits.egressBytes,
      },
      drives,
      agents,
      storageBytes: drives.reduce((total, drive) => total + drive.storageBytes, 0),
      operations: showAccountTotals ? Number(billing.operations) : null,
      egressBytes: showAccountTotals
        ? observedEgressConfigured
          ? billing.egressBytes
          : null
        : scopedEgressBytes,
      egressMeteringConfigured: observedEgressConfigured,
      egressNotMetered: process.env.S3_EGRESS_METERING === 'none',
      cost: showAccountTotals && billing.overageConfigured ? billing.totalCents : null,
    });
  }
  if (parts.length === 2 && parts[0] === 'usage' && parts[1] === 'folders' && method === 'GET') {
    const driveId = uuid(url.searchParams.get('drive') ?? undefined, 'drive');
    const rawPrefix = url.searchParams.get('prefix');
    if (rawPrefix === '')
      throw new ApiError('validation_error', 'prefix must be an absolute POSIX path.');
    const base = !rawPrefix || rawPrefix === '/' ? '/' : `${canonicalPath(rawPrefix, 'prefix')}/`;
    if (isConsole || auth.scopes.includes('manage')) {
      const owned = await getPool().query(
        `SELECT d.id FROM drives d JOIN accounts a ON a.id = d.account_id
          WHERE d.id = $1 AND d.account_id = $2 AND d.deleting_at IS NULL AND a.deleting_at IS NULL`,
        [driveId, auth.accountId],
      );
      if (!owned.rows[0]) throw new ApiError('not_found', 'Drive not found.');
    } else {
      await ensureDrive(auth, driveId);
      need(auth, 'read', driveId);
    }
    const rows = await getPool().query(
      `SELECT CASE WHEN folder THEN segment END AS segment, folder,
              COALESCE(SUM(ciphertext_size), 0)::bigint AS bytes,
              COUNT(DISTINCT file_id)::int AS files
         FROM (
           SELECT f.id AS file_id, v.ciphertext_size,
                  split_part(rest, '/', 1) AS segment,
                  position('/' IN rest) > 0 AS folder
             FROM (
               SELECT f.id, substr(f.path, length($2::text) + 1) AS rest
                 FROM files f
                WHERE f.drive_id = $1 AND f.path LIKE $3 ESCAPE '\\'
             ) f JOIN versions v ON v.file_id = f.id
         ) scoped
        GROUP BY folder, CASE WHEN folder THEN segment END
        ORDER BY bytes DESC, segment`,
      [driveId, base, `${escapeLikeLiteral(base)}%`],
    );
    const folders: { name: string; path: string; bytes: number; files: number }[] = [];
    let directBytes = 0;
    let directFiles = 0;
    for (const row of rows.rows as Row[]) {
      if (row.folder) {
        folders.push({
          name: row.segment,
          path: `${base}${row.segment}`,
          bytes: Number(row.bytes),
          files: Number(row.files),
        });
      } else {
        directBytes += Number(row.bytes);
        directFiles += Number(row.files);
      }
    }
    const rest = folders.slice(MAX_FOLDER_ROWS);
    return response({
      prefix: base === '/' ? '/' : base.slice(0, -1),
      totalBytes: folders.reduce((total, item) => total + item.bytes, directBytes),
      folders: folders.slice(0, MAX_FOLDER_ROWS),
      moreFolders: {
        count: rest.length,
        bytes: rest.reduce((total, item) => total + item.bytes, 0),
      },
      directBytes,
      directFiles,
    });
  }
  return undefined;
}

function accountKeyOutput(row: Row) {
  return {
    accountKey: {
      id: row.id,
      accountId: row.account_id,
      format: row.format,
      publicKey: row.public_key,
      wrappedPrivateKey: row.wrapped_private_key,
      wrapGeneration: row.wrap_generation,
      kdf: { name: row.kdf_name, iterations: row.kdf_iterations, salt: row.kdf_salt },
      passkey: row.passkey_wrap ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
  };
}

// Locking rule for every vault write: account row (shared) -> account key row -> drive row.
// Account and drive deletion take the same rows exclusively, so a write either commits before
// them (and they remove it) or waits and then sees deleting_at / a missing key.
async function lockVault(client: PoolClient, accountId: string) {
  const account = await client.query('SELECT deleting_at FROM accounts WHERE id = $1 FOR SHARE', [
    accountId,
  ]);
  if (!account.rows[0]) throw new ApiError('not_found', 'Account not found.');
  if (account.rows[0].deleting_at) throw new ApiError('conflict', 'The account is being deleted.');
  const key = await client.query('SELECT * FROM account_keys WHERE account_id = $1 FOR UPDATE', [
    accountId,
  ]);
  return key.rows[0] as Row | undefined;
}

async function lockVaultDrive(client: PoolClient, accountId: string, driveId: string) {
  const drive = await client.query(
    'SELECT id, agent_only FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
    [driveId, accountId],
  );
  if (!drive.rows[0]) throw new ApiError('not_found', 'Drive not found.');
  return drive.rows[0] as Row;
}

const TRACE_INBOX_CHALLENGE_TTL_SECONDS = 5 * 60;

function parseTraceInboxRecord(body: Record<string, unknown>) {
  return {
    keyId: uuid(typeof body.keyId === 'string' ? body.keyId : undefined, 'keyId'),
    publicKey: ecPointField(body.publicKey, 'publicKey'),
    wrappedPrivateKey: wrappedPrivateKeyField(body.wrappedPrivateKey),
  };
}

function parseTraceInboxProof(body: Record<string, unknown>) {
  const challengeId = uuid(
    typeof body.challengeId === 'string' ? body.challengeId : undefined,
    'challengeId',
  );
  const proof = body.proof;
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(proof))
    throw new ApiError('validation_error', 'A valid inbox possession proof is required.');
  const bytes = Buffer.from(proof, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== proof)
    throw new ApiError('validation_error', 'A valid inbox possession proof is required.');
  return { challengeId, proofHash: createHash('sha256').update(proof).digest('hex') };
}

async function traceInboxChallengeEndpoint(
  request: Request,
  auth: Auth,
  driveId: string,
  reverified: boolean,
) {
  if (request.method !== 'POST') throw new ApiError('not_found', 'Endpoint not found.');
  if (!reverified) return reverificationErrorResponse('strict');
  await ensureDrive(auth, driveId);
  if (!auth.userId) throw new ApiError('unauthorized', 'The console user is unavailable.');
  const actorUserId = auth.userId;
  const body = await jsonBody(request);
  onlyFields(body, ['action', 'inbox']);
  const action = body.action;
  if (action !== 'enroll' && action !== 'issue-token')
    throw new ApiError('validation_error', 'The inbox proof action is invalid.');
  if (!body.inbox || typeof body.inbox !== 'object' || Array.isArray(body.inbox))
    throw new ApiError('validation_error', 'A complete trace inbox record is required.');
  const recordBody = body.inbox as Record<string, unknown>;
  onlyFields(recordBody, ['keyId', 'publicKey', 'wrappedPrivateKey']);
  const record = parseTraceInboxRecord(recordBody);
  const recordHash = inboxRecordDigest(record.keyId, record.publicKey, record.wrappedPrivateKey);
  const challenge = randomBytes(32).toString('base64url');
  const envelope = await sealTraceInboxChallenge(challenge, { driveId, ...record });
  const challengeId = randomUUID();
  await withTransaction(async (client) => {
    await lockVaultDrive(client, auth.accountId, driveId);
    const current = await client.query(
      'SELECT key_id, public_key, wrapped_private_key FROM drive_trace_inboxes WHERE drive_id = $1 FOR UPDATE',
      [driveId],
    );
    const row = current.rows[0] as Row | undefined;
    if (action === 'enroll' && row)
      throw new ApiError('conflict', 'A trace inbox already exists for this drive.');
    if (action === 'issue-token') {
      if (!row) throw new ApiError('conflict', 'Create the trace inbox first.');
      if (
        record.keyId !== row.key_id ||
        record.publicKey !== row.public_key ||
        record.wrappedPrivateKey !== row.wrapped_private_key
      )
        throw new ApiError(
          'conflict',
          'The trace inbox changed. Reload the page and verify it again before creating a token.',
        );
    }
    // At most one unconsumed challenge per actor, drive and action. Expired rows are ephemeral and
    // safe to discard here; no legacy or persistent account data is touched.
    await client.query('DELETE FROM drive_trace_inbox_challenges WHERE expires_at <= now()');
    await client.query(
      `DELETE FROM drive_trace_inbox_challenges
        WHERE drive_id = $1 AND actor_user_id = $2 AND action = $3`,
      [driveId, actorUserId, action],
    );
    await client.query(
      `INSERT INTO drive_trace_inbox_challenges
         (id, drive_id, actor_user_id, action, inbox_record_hash, challenge_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + ($7 * interval '1 second'))`,
      [
        challengeId,
        driveId,
        actorUserId,
        action,
        recordHash,
        createHash('sha256').update(challenge).digest('hex'),
        TRACE_INBOX_CHALLENGE_TTL_SECONDS,
      ],
    );
  });
  return response({ challengeId, envelope }, 201);
}

async function consumeTraceInboxChallenge(
  client: PoolClient,
  input: {
    challengeId: string;
    proofHash: string;
    userId: string;
    driveId: string;
    action: 'enroll' | 'issue-token';
    recordHash: string;
  },
) {
  const consumed = await client.query(
    `DELETE FROM drive_trace_inbox_challenges
      WHERE id = $1 AND actor_user_id = $2 AND drive_id = $3 AND action = $4
        AND inbox_record_hash = $5 AND challenge_hash = $6 AND expires_at > clock_timestamp()
      RETURNING id`,
    [
      input.challengeId,
      input.userId,
      input.driveId,
      input.action,
      input.recordHash,
      input.proofHash,
    ],
  );
  if (!consumed.rowCount)
    throw new ApiError('conflict', 'The inbox proof expired or no longer matches. Verify again.');
}

const staleKeyMessage = 'Your passphrase was changed elsewhere. Reload the page.';

async function accountKeyEndpoint(
  request: Request,
  auth: Auth,
  parts: string[],
  url: URL,
  reverified: boolean,
): Promise<Response | undefined> {
  const method = request.method;
  if (parts[0] === 'account-key' && parts.length === 1) {
    if (method === 'GET') {
      const result = await getPool().query('SELECT * FROM account_keys WHERE account_id = $1', [
        auth.accountId,
      ]);
      return response(result.rows[0] ? accountKeyOutput(result.rows[0]) : { accountKey: null });
    }
    if (!reverified) return reverificationErrorResponse('strict');
    const body = await jsonBody(request);
    if (method === 'POST') {
      onlyFields(body, ['id', 'publicKey', 'wrappedPrivateKey', 'kdf']);
      const id = uuid(typeof body.id === 'string' ? body.id : undefined, 'id');
      const publicKey = ecPointField(body.publicKey, 'publicKey');
      const wrappedPrivateKey = wrappedPrivateKeyField(body.wrappedPrivateKey);
      const kdf = kdfField(body.kdf);
      const created = await withTransaction(async (client) => {
        await lockVault(client, auth.accountId);
        const inserted = await client.query(
          `INSERT INTO account_keys
             (id, account_id, format, public_key, wrapped_private_key, kdf_name, kdf_iterations, kdf_salt)
           VALUES ($1, $2, 1, $3, $4, $5, $6, $7)
           ON CONFLICT DO NOTHING
           RETURNING *`,
          [
            id,
            auth.accountId,
            publicKey,
            wrappedPrivateKey,
            ACCOUNT_KEY_KDF_NAME,
            kdf.iterations,
            kdf.salt,
          ],
        );
        return inserted.rows[0] as Row | undefined;
      });
      if (!created)
        throw new ApiError('conflict', 'A passphrase is already set up. Reload the page.');
      return response(accountKeyOutput(created), 201);
    }
    if (method === 'PATCH') {
      onlyFields(body, ['expectedKeyId', 'expectedGeneration', 'wrappedPrivateKey', 'kdf']);
      const expectedKeyId = uuid(
        typeof body.expectedKeyId === 'string' ? body.expectedKeyId : undefined,
        'expectedKeyId',
      );
      const expectedGeneration = positiveRevision(
        body.expectedGeneration,
        'expectedGeneration',
        false,
      );
      const wrappedPrivateKey = wrappedPrivateKeyField(body.wrappedPrivateKey);
      const kdf = kdfField(body.kdf);
      const updated = await withTransaction(async (client) => {
        const key = await lockVault(client, auth.accountId);
        if (!key) throw new ApiError('not_found', 'No passphrase is set up.');
        if (key.id !== expectedKeyId || key.wrap_generation !== expectedGeneration)
          throw new ApiError('conflict', staleKeyMessage);
        const result = await client.query(
          `UPDATE account_keys
              SET wrapped_private_key = $2, kdf_iterations = $3, kdf_salt = $4,
                  wrap_generation = wrap_generation + 1, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [key.id, wrappedPrivateKey, kdf.iterations, kdf.salt],
        );
        return result.rows[0] as Row;
      });
      return response(accountKeyOutput(updated));
    }
    if (method === 'DELETE') {
      onlyFields(body, ['expectedKeyId', 'confirmation']);
      const expectedKeyId = uuid(
        typeof body.expectedKeyId === 'string' ? body.expectedKeyId : undefined,
        'expectedKeyId',
      );
      if (body.confirmation !== 'RESET')
        throw new ApiError('validation_error', 'confirmation must be "RESET".');
      return response(
        await withTransaction(async (client) => {
          const key = await lockVault(client, auth.accountId);
          if (!key) throw new ApiError('not_found', 'No passphrase is set up.');
          if (key.id !== expectedKeyId) throw new ApiError('conflict', staleKeyMessage);
          const slots = await client.query(
            'DELETE FROM account_key_slots WHERE account_key_id = $1',
            [key.id],
          );
          await client.query('DELETE FROM account_keys WHERE id = $1', [key.id]);
          return { deletedSlots: slots.rowCount ?? 0 };
        }),
      );
    }
    return undefined;
  }
  // One optional passkey wrap per record. It enrolls only when none exists — reset drops it with
  // the record, a passphrase change keeps it — and it never leaves the console route.
  if (parts[0] === 'account-key' && parts[1] === 'passkey' && parts.length === 2) {
    if (method !== 'POST') return undefined;
    if (!reverified) return reverificationErrorResponse('strict');
    const body = await jsonBody(request);
    onlyFields(body, ['expectedKeyId', 'expectedGeneration', 'passkey']);
    const expectedKeyId = uuid(
      typeof body.expectedKeyId === 'string' ? body.expectedKeyId : undefined,
      'expectedKeyId',
    );
    const expectedGeneration = positiveRevision(
      body.expectedGeneration,
      'expectedGeneration',
      false,
    );
    const passkey = passkeyWrapField(body.passkey);
    const updated = await withTransaction(async (client) => {
      const key = await lockVault(client, auth.accountId);
      if (!key) throw new ApiError('not_found', 'No passphrase is set up.');
      if (key.id !== expectedKeyId || key.wrap_generation !== expectedGeneration)
        throw new ApiError('conflict', staleKeyMessage);
      if (key.passkey_wrap)
        throw new ApiError('conflict', 'A passkey is already enrolled. Reload the page.');
      const result = await client.query(
        `UPDATE account_keys SET passkey_wrap = $2::jsonb, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [key.id, JSON.stringify(passkey)],
      );
      return result.rows[0] as Row;
    });
    return response(accountKeyOutput(updated));
  }
  if (parts[0] === 'account-key' && parts[1] === 'slots' && parts.length === 2) {
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'name');
    const params: unknown[] = [auth.accountId];
    let clause = 's.account_id = $1';
    // Optional single-drive read: an unlocked tab refreshes the slot an agent sealed after it
    // loaded, instead of paging every drive again. A foreign or deleting drive filters to empty.
    const scoped = url.searchParams.get('driveId');
    if (scoped !== null) {
      params.push(uuid(scoped, 'driveId'));
      clause += ` AND s.drive_id = $${params.length}`;
    }
    if (decoded) {
      params.push(decoded.id);
      clause += ` AND s.drive_id > $${params.length}`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT s.drive_id, s.account_key_id, s.format, s.sealed, s.revision
         FROM account_key_slots s
         JOIN drives d ON d.id = s.drive_id AND d.account_id = s.account_id AND d.deleting_at IS NULL
        WHERE ${clause} ORDER BY s.drive_id LIMIT $${params.length}`,
      params,
    );
    const items = rows.rows.slice(0, limit).map((row) => ({
      driveId: row.drive_id as string,
      keyId: row.account_key_id as string,
      format: row.format as number,
      sealed: row.sealed as unknown,
      revision: Number(row.revision),
    }));
    const last = items[items.length - 1];
    return response({
      items,
      nextCursor:
        rows.rows.length > limit && last
          ? encodeCursor({ value: last.driveId, id: last.driveId })
          : null,
    });
  }
  if (parts[0] === 'drives' && parts[2] === 'account-key' && parts.length === 3) {
    const driveId = uuid(parts[1], 'drive id');
    const body = await jsonBody(request);
    const keyId = uuid(typeof body.keyId === 'string' ? body.keyId : undefined, 'keyId');
    if (method === 'POST') {
      onlyFields(body, ['keyId', 'expectedRevision', 'sealed']);
      if (!('expectedRevision' in body))
        throw new ApiError('validation_error', 'expectedRevision is required.');
      const expectedRevision = positiveRevision(body.expectedRevision, 'expectedRevision', true);
      const sealed = sealedSlotField(body.sealed);
      const revision = await withTransaction(async (client) => {
        const key = await lockVault(client, auth.accountId);
        if (!key || key.id !== keyId) throw new ApiError('conflict', staleKeyMessage);
        const drive = await lockVaultDrive(client, auth.accountId, driveId);
        if (drive.agent_only)
          throw new ApiError(
            'conflict',
            'This drive is agent-only; it cannot hold an account-key slot.',
          );
        const existing = await client.query(
          'SELECT revision FROM account_key_slots WHERE drive_id = $1 FOR UPDATE',
          [driveId],
        );
        const current =
          existing.rows[0] === undefined ? undefined : Number(existing.rows[0].revision);
        if (expectedRevision === null) {
          if (current !== undefined)
            throw new ApiError('conflict', 'This drive was already added. Reload the page.');
          const inserted = await client.query(
            `INSERT INTO account_key_slots (drive_id, account_id, account_key_id, format, sealed)
             VALUES ($1, $2, $3, 1, $4::jsonb) RETURNING revision`,
            [driveId, auth.accountId, key.id, JSON.stringify(sealed)],
          );
          return Number(inserted.rows[0].revision);
        }
        if (current !== expectedRevision)
          throw new ApiError('conflict', 'This drive changed elsewhere. Reload the page.');
        const replaced = await client.query(
          `UPDATE account_key_slots
              SET sealed = $2::jsonb, revision = nextval('account_key_slot_revision_seq'),
                  updated_at = now()
            WHERE drive_id = $1 RETURNING revision`,
          [driveId, JSON.stringify(sealed)],
        );
        return Number(replaced.rows[0].revision);
      });
      return response({ revision });
    }
    if (method === 'DELETE') {
      onlyFields(body, ['keyId', 'expectedRevision']);
      const expectedRevision = positiveRevision(body.expectedRevision, 'expectedRevision', false);
      await withTransaction(async (client) => {
        const key = await lockVault(client, auth.accountId);
        if (!key || key.id !== keyId) throw new ApiError('conflict', staleKeyMessage);
        await lockVaultDrive(client, auth.accountId, driveId);
        const existing = await client.query(
          'SELECT revision FROM account_key_slots WHERE drive_id = $1 FOR UPDATE',
          [driveId],
        );
        if (!existing.rows[0])
          throw new ApiError('not_found', 'This drive is not in your account key.');
        if (Number(existing.rows[0].revision) !== expectedRevision)
          throw new ApiError('conflict', 'This drive changed elsewhere. Reload the page.');
        await client.query('DELETE FROM account_key_slots WHERE drive_id = $1', [driveId]);
      });
      return response({ deleted: true });
    }
  }
  return undefined;
}

async function consoleEndpoint(
  request: Request,
  auth: Auth,
  parts: string[],
  url: URL,
  reverified: boolean,
) {
  if (parts.length === 1 && parts[0] === 'deletions' && request.method === 'GET') {
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'timestamp');
    const params: unknown[] = [auth.accountId];
    let clause = 'account_id = $1';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      clause += ` AND (requested_at, id) < ($2::timestamptz, $3::uuid)`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT id, kind, target_id, status, requested_at, requested_at_text, not_before, completed_at, last_error
         FROM (
           SELECT id, kind, target_id, requested_at, not_before, completed_at, last_error,
             requested_at::text AS requested_at_text,
             CASE WHEN completed_at IS NOT NULL THEN 'complete'
                  WHEN last_error IS NOT NULL THEN 'blocked' ELSE 'pending' END AS status,
             account_id
           FROM deletion_jobs WHERE ${clause}
         ) jobs ORDER BY requested_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    const items = rows.rows.slice(0, limit).map((row) => ({
      id: row.id,
      kind: row.kind,
      targetId: row.target_id,
      status: row.status,
      requestedAt: row.requested_at,
      notBefore: row.not_before,
      completedAt: row.completed_at,
      lastError: row.last_error,
    }));
    return response({
      items,
      nextCursor:
        rows.rows.length > limit
          ? encodeCursor({
              value: rows.rows[limit - 1].requested_at_text,
              id: rows.rows[limit - 1].id,
            })
          : null,
    });
  }
  if (parts.length === 1 && parts[0] === 'audit' && request.method === 'GET') {
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'timestamp');
    const params: unknown[] = [auth.accountId];
    let clause = 'e.account_id = $1';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      clause += ` AND (e.created_at, e.id) < ($2::timestamptz, $3::uuid)`;
    }
    // ponytail: filter runs after the (account_id, created_at) index; a page can scan many console reads
    if (url.searchParams.get('consoleReads') === '0') {
      params.push(consoleReadActions);
      clause += ` AND NOT (e.user_id IS NOT NULL AND (e.action LIKE '%.list' OR e.action LIKE '%.read'
        OR e.action = ANY($${params.length}::text[])))`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT e.id, e.action, e.outcome, e.http_status, e.error_code, e.created_at,
              e.created_at::text AS created_at_text,
              a.name AS agent_name, k.label AS key_label, e.user_id
         FROM audit_events e
         LEFT JOIN agents a ON a.id = e.agent_id
         LEFT JOIN api_keys k ON k.id = e.api_key_id
        WHERE ${clause} ORDER BY e.created_at DESC, e.id DESC LIMIT $${params.length}`,
      params,
    );
    return response({
      items: rows.rows.slice(0, limit).map((row) => ({
        id: row.id,
        action: row.action,
        outcome: row.outcome,
        httpStatus: row.http_status,
        errorCode: row.error_code,
        createdAt: row.created_at,
        agentName: row.agent_name,
        keyLabel: row.key_label,
        userId: row.user_id,
      })),
      nextCursor:
        rows.rows.length > limit
          ? encodeCursor({
              value: rows.rows[limit - 1].created_at_text,
              id: rows.rows[limit - 1].id,
            })
          : null,
    });
  }
  if (parts.length === 2 && parts[0] === 'drives' && request.method === 'DELETE') {
    const driveId = uuid(parts[1], 'drive id');
    const body = await jsonBody(request);
    const confirmation = stringField(body, 'confirmation', { required: true, max: 128 });
    const existing = await getPool().query(
      'SELECT * FROM deletion_jobs WHERE kind=$1 AND target_id=$2 AND account_id=$3',
      ['drive', driveId, auth.accountId],
    );
    if (existing.rows[0]) return response(deletionJobOutput(existing.rows[0]), 202);
    return response(
      await withTransaction(async (client) => {
        await lockBillingAccount(client, auth.accountId);
        const retry = await client.query(
          'SELECT * FROM deletion_jobs WHERE kind=$1 AND target_id=$2 AND account_id=$3',
          ['drive', driveId, auth.accountId],
        );
        if (retry.rows[0]) return deletionJobOutput(retry.rows[0]);
        const state = await billingState(client, auth.accountId);
        await queueBillingDeliveries(client, state);
        const drive = await client.query(
          'SELECT id, name FROM drives WHERE id = $1 AND account_id = $2 FOR UPDATE',
          [driveId, auth.accountId],
        );
        if (!drive.rows[0]) throw new ApiError('not_found', 'Drive not found.');
        if (confirmation !== drive.rows[0].name)
          throw new ApiError('validation_error', 'The drive name confirmation is incorrect.');
        await client.query(
          'UPDATE drives SET deleting_at = COALESCE(deleting_at, now()) WHERE id = $1',
          [driveId],
        );
        await client.query('DELETE FROM account_key_slots WHERE drive_id = $1', [driveId]);
        await client.query('DELETE FROM mcp_drive_keys WHERE drive_id = $1', [driveId]);
        await client.query('DELETE FROM mcp_recovery_keys WHERE drive_id = $1', [driveId]);
        await client.query(
          `UPDATE oauth_codes SET consumed_at = COALESCE(consumed_at, now()), mcp_wrapped = NULL
            WHERE drive_id = $1`,
          [driveId],
        );
        await client.query(
          'UPDATE shares SET revoked_at = COALESCE(revoked_at, now()) WHERE drive_id = $1',
          [driveId],
        );
        await client.query(
          'UPDATE api_keys SET drive_ids = array_remove(drive_ids, $1::uuid) WHERE account_id = $2',
          [driveId, auth.accountId],
        );
        const job = await client.query(
          `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before)
         SELECT 'drive',$1,$2,GREATEST(now()+interval '10 minutes',
           COALESCE((SELECT max(expires_at) FROM upload_intents WHERE drive_id=$1 AND committed_version_id IS NULL), now()+interval '10 minutes'))
         RETURNING *`,
          [driveId, auth.accountId],
        );
        return deletionJobOutput(job.rows[0]);
      }),
      202,
    );
  }
  if (parts.length === 1 && parts[0] === 'account' && request.method === 'DELETE') {
    if (!reverified) return reverificationErrorResponse('strict');
    const body = await jsonBody(request);
    const confirmation = stringField(body, 'confirmation', { required: true, max: 64 });
    if (confirmation !== 'DELETE MY ACCOUNT')
      throw new ApiError('validation_error', 'The account confirmation is incorrect.');
    return response(
      await withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [auth.userId]);
        const existing = await client.query(
          'SELECT * FROM deletion_jobs WHERE kind = $1 AND target_id = $2',
          ['account', auth.accountId],
        );
        if (existing.rows[0]) return deletionJobOutput(existing.rows[0]);
        await lockBillingAccount(client, auth.accountId);
        const state = await billingState(client, auth.accountId);
        await queueBillingDeliveries(client, state);
        await client.query(
          'UPDATE accounts SET deleting_at = COALESCE(deleting_at, now()) WHERE id = $1',
          [auth.accountId],
        );
        await client.query('DELETE FROM account_keys WHERE account_id = $1', [auth.accountId]);
        await client.query('DELETE FROM mcp_drive_keys WHERE account_id = $1', [auth.accountId]);
        await client.query('DELETE FROM mcp_recovery_keys WHERE account_id = $1', [auth.accountId]);
        await client.query(
          `UPDATE oauth_codes SET consumed_at = COALESCE(consumed_at, now()), mcp_wrapped = NULL
            WHERE account_id = $1`,
          [auth.accountId],
        );
        await client.query(
          'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE account_id = $1',
          [auth.accountId],
        );
        await client.query(
          'UPDATE shares SET revoked_at = COALESCE(revoked_at, now()) WHERE account_id = $1',
          [auth.accountId],
        );
        await client.query('DELETE FROM billing_notifications WHERE account_id = $1', [
          auth.accountId,
        ]);
        const job = await client.query(
          `INSERT INTO deletion_jobs (kind,target_id,account_id,not_before)
         SELECT 'account',$1,$1,GREATEST(now()+interval '10 minutes',
           COALESCE((SELECT max(expires_at) FROM upload_intents WHERE account_id=$1 AND committed_version_id IS NULL), now()+interval '10 minutes'))
         RETURNING *`,
          [auth.accountId],
        );
        return deletionJobOutput(job.rows[0]);
      }),
      202,
    );
  }
  if (parts.length === 1 && parts[0] === 'billing' && request.method === 'GET') {
    return response({ ...(await billingSummary(auth.accountId)), ...billingFlags() });
  }
  if (
    parts.length === 2 &&
    parts[0] === 'billing' &&
    parts[1] === 'settings' &&
    request.method === 'PATCH'
  ) {
    const body = await jsonBody(request);
    const parseCents = (value: unknown, field: string) => {
      if (value === null) return null;
      if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > 1_000_000_000
      )
        throw new ApiError('validation_error', `${field} must be a nonnegative integer of cents.`);
      return value;
    };
    const spendCapCents = parseCents(body.spendCapCents, 'spendCapCents');
    const alertThresholdCents = parseCents(body.alertThresholdCents, 'alertThresholdCents');
    const alertEmailRaw =
      body.alertEmail === null
        ? null
        : stringField(body, 'alertEmail', { required: true, max: 254 });
    const alertEmail = alertEmailRaw ? alertEmailRaw.trim().toLowerCase() : null;
    if (alertEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(alertEmail))
      throw new ApiError('validation_error', 'alertEmail must be a valid email address.');
    if (alertThresholdCents !== null && !alertEmail)
      throw new ApiError('validation_error', 'alertEmail is required with alertThresholdCents.');
    let alertEmailVerified = false;
    if (alertEmail) {
      alertEmailVerified = auth.userId
        ? await isVerifiedConsoleEmail(auth.userId, alertEmail)
        : false;
      if (!alertEmailVerified) {
        // Allow resubmitting an unchanged legacy unverified alertEmail (e.g. when the billing UI
        // form only edits spendCapCents), keeping alert_email_verified_at NULL so alerts never
        // queue or deliver to it. Reject any new or changed unverified address.
        const existing = await getPool().query<{
          alert_email: string | null;
          alert_email_verified_at: Date | null;
        }>(
          'SELECT alert_email, alert_email_verified_at FROM billing_accounts WHERE account_id = $1',
          [auth.accountId],
        );
        const row = existing.rows[0];
        const unchangedLegacyUnverified =
          !!row &&
          row.alert_email !== null &&
          row.alert_email.trim().toLowerCase() === alertEmail &&
          row.alert_email_verified_at === null;
        if (!unchangedLegacyUnverified) {
          throw new ApiError(
            'validation_error',
            'alertEmail must be a verified email address on your account.',
          );
        }
      }
    }
    await withTransaction(async (client) => {
      const billing = await lockBillingAccount(client, auth.accountId);
      if (alertEmail && !alertEmailVerified) {
        const stillUnchangedLegacy =
          billing.alert_email !== null &&
          billing.alert_email.trim().toLowerCase() === alertEmail &&
          billing.alert_email_verified_at === null;
        if (!stillUnchangedLegacy) {
          throw new ApiError(
            'validation_error',
            'alertEmail must be a verified email address on your account.',
          );
        }
      }
      await client.query(
        `UPDATE billing_accounts
            SET spend_cap_cents = $2,
                alert_threshold_cents = $3,
                alert_email = $4,
                alert_email_verified_at = CASE WHEN $5::boolean THEN now() ELSE NULL END
          WHERE account_id = $1`,
        [auth.accountId, spendCapCents, alertThresholdCents, alertEmail, alertEmailVerified],
      );
      if (alertEmail === null || !alertEmailVerified) {
        await client.query(
          `DELETE FROM billing_notifications
            WHERE account_id = $1 AND sent_at IS NULL
              AND (lease_until IS NULL OR lease_until <= clock_timestamp())`,
          [auth.accountId],
        );
      } else {
        await client.query(
          `DELETE FROM billing_notifications
            WHERE account_id = $1 AND sent_at IS NULL
              AND lower(email) <> lower($2)
              AND (lease_until IS NULL OR lease_until <= clock_timestamp())`,
          [auth.accountId, alertEmail],
        );
      }
    });
    return response({ ...(await billingSummary(auth.accountId)), ...billingFlags() });
  }
  if (
    parts.length === 2 &&
    parts[0] === 'billing' &&
    parts[1] === 'checkout' &&
    request.method === 'POST'
  ) {
    const body = await jsonBody(request);
    const plan = stringField(body, 'plan', { required: true, max: 16 });
    if (plan !== 'developer' && plan !== 'team')
      throw new ApiError('validation_error', 'plan must be developer or team.');
    return response(await createCheckout(auth.accountId, plan));
  }
  if (
    parts.length === 2 &&
    parts[0] === 'billing' &&
    parts[1] === 'portal' &&
    request.method === 'POST'
  ) {
    return response(await createPortal(auth.accountId));
  }
  if (
    parts.length === 2 &&
    parts[0] === 'billing' &&
    parts[1] === 'statements' &&
    request.method === 'GET'
  ) {
    const rows = await getPool().query(
      `SELECT period_start, statement FROM billing_periods
        WHERE account_id = $1 AND statement IS NOT NULL
        ORDER BY period_start DESC`,
      [auth.accountId],
    );
    return response({
      items: rows.rows.map((row) => ({ periodStart: row.period_start, statement: row.statement })),
    });
  }
  if (parts.length === 1 && parts[0] === 'session' && request.method === 'GET') {
    return response({
      account: { id: auth.accountId, name: auth.accountName ?? 'Personal workspace' },
      userId: auth.userId,
    });
  }
  if (
    parts.length === 3 &&
    parts[0] === 'agents' &&
    parts[2] === 'revoke' &&
    request.method === 'POST'
  ) {
    const agentId = uuid(parts[1], 'agent id');
    const result = await withTransaction(async (client) => {
      // Canonical lock order: account, agent, request/code rows, then keys (device exchange and
      // drive deletion take the same order).
      await lockBillingAccount(client, auth.accountId, { allowDeleting: true });
      const agent = await client.query(
        'SELECT id FROM agents WHERE id = $1 AND account_id = $2 FOR UPDATE',
        [agentId, auth.accountId],
      );
      if (!agent.rows[0]) throw new ApiError('not_found', 'Agent not found.');
      // Unredeemed remote MCP authorization codes and approved but unredeemed device logins
      // would otherwise still mint a key afterwards.
      await client.query(
        `UPDATE oauth_codes SET consumed_at = now(), mcp_wrapped = NULL
          WHERE agent_id = $1 AND account_id = $2 AND consumed_at IS NULL`,
        [agentId, auth.accountId],
      );
      await client.query(
        `UPDATE device_authorizations SET status = 'denied'
          WHERE agent_id = $1 AND account_id = $2 AND status = 'approved'`,
        [agentId, auth.accountId],
      );
      const revoked = await client.query(
        `UPDATE api_keys
            SET revoked_at = COALESCE(revoked_at, now())
          WHERE agent_id = $1 AND account_id = $2 AND revoked_at IS NULL
          RETURNING id`,
        [agentId, auth.accountId],
      );
      // Its remote MCP recovery codes stop working; each key's own wrap is cleared by the
      // api_keys trigger (migration 0035).
      await client.query('DELETE FROM mcp_recovery_keys WHERE agent_id = $1 AND account_id = $2', [
        agentId,
        auth.accountId,
      ]);
      return revoked.rowCount ?? 0;
    });
    return response({ id: agentId, revokedKeys: result });
  }
  return undefined;
}

/** `expiresAt` for a share or file request link: 60 seconds to 30 days ahead, default 7 days. */
function linkExpiry(body: Record<string, unknown>) {
  const expiryInput =
    body.expiresAt === undefined
      ? undefined
      : stringField(body, 'expiresAt', { required: true, max: 64 })!;
  if (
    expiryInput !== undefined &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(expiryInput)
  ) {
    throw new ApiError('validation_error', 'expiresAt must be an ISO timestamp.');
  }
  const requestedExpiry =
    expiryInput === undefined
      ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      : new Date(expiryInput);
  const now = Date.now();
  if (
    Number.isNaN(requestedExpiry.getTime()) ||
    requestedExpiry.getTime() < now + 60 * 1000 ||
    requestedExpiry.getTime() > now + 30 * 24 * 60 * 60 * 1000
  ) {
    throw new ApiError(
      'validation_error',
      'expiresAt must be between 60 seconds and 30 days from now.',
    );
  }
  return requestedExpiry;
}

async function shareEndpoint(
  request: Request,
  auth: Auth,
  driveId: string,
  operation: string,
  url: URL,
) {
  await ensureDrive(auth, driveId);
  need(auth, 'share', driveId);
  if (operation === 'shares' && request.method === 'POST') {
    need(auth, 'read', driveId);
    const body = await jsonBody(request);
    const path = canonicalPath(body.path);
    const versionId =
      body.versionId === undefined
        ? undefined
        : uuid(typeof body.versionId === 'string' ? body.versionId : undefined, 'versionId');
    const requestedExpiry = linkExpiry(body);
    const id = randomBytes(16).toString('base64url');
    const userId = auth.userId ?? optionalString(body, 'userId', 256) ?? null;
    const { file, result } = await withTransaction(async (client) => {
      await lockBillingAccount(client, auth.accountId);
      const lockedDrive = await client.query(
        'SELECT id FROM drives WHERE id=$1 AND account_id=$2 AND deleting_at IS NULL FOR UPDATE',
        [driveId, auth.accountId],
      );
      if (!lockedDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');
      const source = await client.query(
        `SELECT f.id AS file_id, f.path, v.id AS version_id, v.wrapped_key
           FROM files f
           JOIN versions v ON v.id = COALESCE($3::uuid, f.current_version_id)
          WHERE f.drive_id = $1 AND f.path = $2 AND f.deleted_at IS NULL AND v.file_id = f.id`,
        [driveId, path, versionId ?? null],
      );
      const file = source.rows[0] as Row | undefined;
      if (!file) throw new ApiError('not_found', 'File not found.');
      const result = await client.query(
        `INSERT INTO shares
          (id, account_id, drive_id, file_id, version_id, agent_id, api_key_id, user_id, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id, expires_at, created_at`,
        [
          id,
          auth.accountId,
          driveId,
          file.file_id,
          file.version_id,
          auth.agentId,
          auth.keyId,
          userId,
          requestedExpiry,
        ],
      );
      return { file, result };
    });
    return response(
      {
        id: result.rows[0].id,
        path: file.path,
        versionId: file.version_id,
        wrappedKey: file.wrapped_key,
        expiresAt: result.rows[0].expires_at,
        createdAt: result.rows[0].created_at,
      },
      201,
    );
  }
  if (operation === 'shares' && request.method === 'GET') {
    const pathValue = queryValue(url, 'path', 1024);
    const filePath = pathValue === null ? null : canonicalPath(pathValue);
    const countOnly = queryValue(url, 'countOnly', 1);
    if (countOnly !== null && countOnly !== '1')
      throw new ApiError('validation_error', 'countOnly must be 1.');
    if (countOnly === '1') {
      if (!filePath) throw new ApiError('validation_error', 'path is required for countOnly.');
      const count = await getPool().query(
        `SELECT count(*)::int AS count
           FROM shares s JOIN files f ON f.id = s.file_id
          WHERE s.drive_id = $1 AND f.drive_id = $1 AND f.path = $2
            AND s.revoked_at IS NULL AND s.expires_at > now()`,
        [driveId, filePath],
      );
      return response({ count: count.rows[0]?.count ?? 0 });
    }
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'share');
    const params: unknown[] = [driveId];
    let where = 's.drive_id = $1 AND f.drive_id = $1';
    if (filePath !== null) {
      params.push(filePath);
      where += ` AND f.path = $${params.length}`;
    }
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ` AND (s.created_at, s.id) > ($${params.length - 1}::timestamptz, $${params.length})`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT s.id, f.path, s.version_id, s.expires_at, s.revoked_at, s.created_at,
              s.created_at::text AS cursor_created_at,
              CASE WHEN s.revoked_at IS NOT NULL THEN 'revoked'
                   WHEN s.expires_at <= now() THEN 'expired'
                   WHEN f.deleted_at IS NOT NULL THEN 'unavailable'
                   ELSE 'active' END AS status
         FROM shares s JOIN files f ON f.id = s.file_id
        WHERE ${where}
        ORDER BY s.created_at, s.id
        LIMIT $${params.length}`,
      params,
    );
    const output = collection(rows.rows as Row[], limit, (row) => row.cursor_created_at);
    return response({
      items: output.items.map((row) => ({
        id: row.id,
        path: row.path,
        versionId: row.version_id,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
        createdAt: row.created_at,
        status: row.status,
      })),
      nextCursor: output.nextCursor,
    });
  }
  if (operation === 'shares' && request.method === 'DELETE') {
    throw new ApiError('not_found', 'Share not found.');
  }
  throw new ApiError('not_found', 'Endpoint not found.');
}

async function revokeShare(request: Request, auth: Auth, driveId: string, shareId: string) {
  await ensureDrive(auth, driveId);
  need(auth, 'share', driveId);
  const result = await getPool().query(
    `UPDATE shares
        SET revoked_at = COALESCE(revoked_at, now())
      WHERE id = $1 AND drive_id = $2 AND account_id = $3
      RETURNING id, revoked_at`,
    [shareId, driveId, auth.accountId],
  );
  if (!result.rows[0]) throw new ApiError('not_found', 'Share not found.');
  return response({ id: result.rows[0].id, revokedAt: result.rows[0].revoked_at });
}

// ---- File request links (docs/plans/file-requests.md) ----
// Senders seal each file in the browser to the drive's trace inbox (envelope v2), so uploads open
// with the normal drive key and the service never holds a key that reads them.

function requestLimit(body: Record<string, unknown>, name: keyof typeof REQUEST_LIMITS) {
  const value = body[name];
  const { default: fallback, max } = REQUEST_LIMITS[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new ApiError('validation_error', `${name} must be an integer from 1 to ${max}.`);
  return value;
}

/** Where uploads land. Never under /jobs (submissions there can start work) or a .agent-drive folder. */
function requestFolder(value: unknown) {
  const folder = value === undefined ? '/inbox' : canonicalPath(value);
  if (folder.length > 700) throw new ApiError('validation_error', 'path is too long.');
  if (
    folder === '/jobs' ||
    folder.startsWith('/jobs/') ||
    folder.split('/').includes('.agent-drive')
  )
    throw new ApiError(
      'validation_error',
      'File requests cannot write under /jobs or .agent-drive.',
    );
  return folder;
}

function fileRequestOutput(row: Row) {
  return {
    id: row.id,
    path: row.folder,
    maxFiles: row.max_files,
    maxFileBytes: Number(row.max_file_bytes),
    maxTotalBytes: Number(row.max_total_bytes),
    filesReceived: row.files_received,
    bytesReceived: Number(row.bytes_received),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

async function fileRequestEndpoint(request: Request, auth: Auth, driveId: string, url: URL) {
  await ensureDrive(auth, driveId);
  need(auth, 'share', driveId);
  if (request.method === 'POST') {
    need(auth, 'write', driveId);
    need(auth, 'read', driveId);
    const body = await jsonBody(request);
    onlyFields(body, [
      'path',
      'expiresAt',
      'maxFiles',
      'maxFileBytes',
      'maxTotalBytes',
      'inbox',
      'userId',
    ]);
    const folder = requestFolder(body.path);
    needWritePath(auth, folder);
    const expiresAt = linkExpiry(body);
    const maxFiles = requestLimit(body, 'maxFiles');
    const maxFileBytes = requestLimit(body, 'maxFileBytes');
    const maxTotalBytes = requestLimit(body, 'maxTotalBytes');
    if (!body.inbox || typeof body.inbox !== 'object' || Array.isArray(body.inbox))
      throw new ApiError('validation_error', 'The verified drive inbox record is required.');
    const inboxBody = body.inbox as Record<string, unknown>;
    onlyFields(inboxBody, ['keyId', 'publicKey', 'wrappedPrivateKey'], 'inbox');
    const expected = parseTraceInboxRecord(inboxBody);
    const id = randomBytes(16).toString('base64url');
    const userId = auth.userId ?? optionalString(body, 'userId', 256) ?? null;
    const created = await withTransaction(async (client) => {
      await lockBillingAccount(client, auth.accountId);
      await lockVaultDrive(client, auth.accountId, driveId);
      const inbox = await client.query(
        'SELECT key_id, public_key, wrapped_private_key FROM drive_trace_inboxes WHERE drive_id = $1 FOR SHARE',
        [driveId],
      );
      const record = inbox.rows[0] as Row | undefined;
      if (!record) throw new ApiError('conflict', 'Create the drive inbox first.');
      if (
        expected.keyId !== record.key_id ||
        expected.publicKey !== record.public_key ||
        expected.wrappedPrivateKey !== record.wrapped_private_key
      )
        throw new ApiError('conflict', 'The drive inbox changed. Run the command again.');
      const ancestors = folder
        .split('/')
        .slice(1)
        .map((_, index, parts) => `/${parts.slice(0, index + 1).join('/')}`);
      const blocking = await client.query(
        'SELECT path FROM files WHERE drive_id = $1 AND deleted_at IS NULL AND path = ANY($2::text[]) LIMIT 1',
        [driveId, ancestors],
      );
      if (blocking.rowCount)
        throw new ApiError(
          'conflict',
          `A file already exists at ${blocking.rows[0].path}. Choose another folder.`,
        );
      const inserted = await client.query(
        `INSERT INTO file_requests
           (id, account_id, drive_id, folder, api_key_id, user_id, inbox_key_id, inbox_record_hash,
            max_files, max_file_bytes, max_total_bytes, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING *`,
        [
          id,
          auth.accountId,
          driveId,
          folder,
          auth.keyId,
          userId,
          record.key_id,
          inboxRecordDigest(record.key_id, record.public_key, record.wrapped_private_key),
          maxFiles,
          maxFileBytes,
          maxTotalBytes,
          expiresAt,
        ],
      );
      return inserted.rows[0] as Row;
    });
    return response(fileRequestOutput(created), 201);
  }
  if (request.method === 'GET') {
    // A request id is an upload credential, so only a key that could create the link itself
    // (read, write and share, with a write path covering its folder) may see it.
    need(auth, 'write', driveId);
    need(auth, 'read', driveId);
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'share');
    const params: unknown[] = [driveId];
    let where = 'r.drive_id = $1';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ` AND (r.created_at, r.id) > ($2::timestamptz, $3)`;
    }
    if (auth.writePaths.length) {
      params.push(
        auth.writePaths,
        auth.writePaths.map((p) => `${escapeLikeLiteral(p)}/%`),
      );
      where += ` AND (r.folder = ANY($${params.length - 1}::text[]) OR r.folder LIKE ANY($${params.length}::text[]))`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT r.*, r.created_at::text AS cursor_created_at, now() AS db_now,
              i.key_id AS current_key_id, i.public_key AS current_public_key,
              i.wrapped_private_key AS current_wrapped_key
         FROM file_requests r
         LEFT JOIN drive_trace_inboxes i ON i.drive_id = r.drive_id
        WHERE ${where}
        ORDER BY r.created_at, r.id
        LIMIT $${params.length}`,
      params,
    );
    const output = collection(rows.rows as Row[], limit, (row) => row.cursor_created_at);
    return response({
      items: output.items.map((row) => ({
        ...fileRequestOutput(row),
        status: fileRequestStatus(row),
      })),
      nextCursor: output.nextCursor,
    });
  }
  throw new ApiError('not_found', 'Endpoint not found.');
}

/** The same checks, in the same order, as public access (activeFileRequest). */
function fileRequestStatus(row: Row) {
  if (row.revoked_at) return 'revoked';
  if (new Date(row.expires_at).getTime() <= new Date(row.db_now).getTime()) return 'expired';
  if (!inboxMatches(row)) return 'unavailable';
  if (
    row.files_received >= row.max_files ||
    Number(row.bytes_received) >= Number(row.max_total_bytes)
  )
    return 'full';
  return 'active';
}

/** True while the drive's inbox is the exact record the link was bound to. */
function inboxMatches(row: Row) {
  return (
    row.current_key_id === row.inbox_key_id &&
    row.current_public_key !== null &&
    inboxRecordDigest(row.current_key_id, row.current_public_key, row.current_wrapped_key) ===
      row.inbox_record_hash
  );
}

async function revokeFileRequest(auth: Auth, driveId: string, requestId: string) {
  await ensureDrive(auth, driveId);
  need(auth, 'share', driveId);
  const result = await getPool().query(
    `UPDATE file_requests
        SET revoked_at = COALESCE(revoked_at, now())
      WHERE id = $1 AND drive_id = $2 AND account_id = $3
      RETURNING id, revoked_at`,
    [requestId, driveId, auth.accountId],
  );
  if (!result.rows[0]) throw new ApiError('not_found', 'File request not found.');
  return response({ id: result.rows[0].id, revokedAt: result.rows[0].revoked_at });
}

async function putIntent(request: Request, auth: Auth, driveId: string) {
  need(auth, 'write', driveId);
  const body = await jsonBody(request);
  const path = canonicalPath(body.path);
  needWritePath(auth, path);
  const ciphertextSize = boundedSize(body.ciphertextSize, 'ciphertextSize');
  const wrappedKey = stringField(body, 'wrappedKey', { required: true, max: 16_384 })!;
  const description = optionalString(body, 'description', 2_048);
  const userId = optionalString(body, 'userId', 256);
  const fileTags = tags(body);
  const hasAllowTrashedCreate = Object.hasOwn(body, 'allowTrashedCreate');
  if (hasAllowTrashedCreate && typeof body.allowTrashedCreate !== 'boolean')
    throw new ApiError('validation_error', 'allowTrashedCreate must be a boolean.');
  const allowTrashedCreate = body.allowTrashedCreate === true;
  if (allowTrashedCreate && (!Object.hasOwn(body, 'ifVersionId') || body.ifVersionId !== null))
    throw new ApiError(
      'validation_error',
      'allowTrashedCreate requires an explicit ifVersionId:null create.',
    );
  const mode = !Object.prototype.hasOwnProperty.call(body, 'ifVersionId')
    ? 'unconditional'
    : body.ifVersionId === null
      ? 'create'
      : 'version';
  const baseVersionId =
    mode === 'version'
      ? uuid(typeof body.ifVersionId === 'string' ? body.ifVersionId : undefined, 'ifVersionId')
      : null;
  // fileEndpoint already ran ensureDrive for this drive; the transaction below re-locks and
  // re-validates the drive row, so a second unlocked read here would change nothing.
  await maybeCleanupExpiredUploads();
  const id = randomUUID();
  const stagingKey = `staging/${auth.accountId}/${driveId}/${id}`;
  const result = await withTransaction(async (client) => {
    await lockBillingAccount(client, auth.accountId);
    const lockedDrive = await client.query(
      'SELECT id, quota_bytes FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
      [driveId, auth.accountId],
    );
    if (!lockedDrive.rows[0]) throw new ApiError('not_found', 'Drive not found.');
    await assertNoExplicitDirectoryAtFilePath(client, driveId, path);
    let intentBaseVersionId = baseVersionId;
    if (allowTrashedCreate) {
      await assertNoLiveFileNamespaceCollision(client, driveId, path, null);
      const existing = await client.query(
        `SELECT current_version_id, deleted_at FROM files
          WHERE drive_id = $1 AND path = $2 FOR UPDATE`,
        [driveId, path],
      );
      const file = existing.rows[0] as Row | undefined;
      if (file && !file.deleted_at)
        throw new ApiError('conflict', 'The file already exists.', 409, {
          state: 'exists',
          currentVersionId: file.current_version_id as string | null,
        });
      if (file && !file.current_version_id)
        throw new ApiError('conflict', 'The trashed file has no current version.', 409, {
          state: 'changed',
          currentVersionId: null,
        });
      intentBaseVersionId =
        (file?.current_version_id as string | undefined) ?? ABSENT_VERSION_MARKER;
    }
    await enforceWriteBudget(client, auth.accountId, {
      bytes: BigInt(ciphertextSize),
      reserveOnly: true,
    });
    const quotaBytes = BigInt(lockedDrive.rows[0].quota_bytes);
    await checkDriveQuotaWithReservations(client, driveId, ciphertextSize, quotaBytes);
    const machine = await machineId(client, auth, request);
    return client.query(
      `INSERT INTO upload_intents
        (id, api_key_id, account_id, agent_id, machine_id, drive_id, path, staging_key, ciphertext_size,
         wrapped_key, conditional_mode, base_version_id, user_id, tags, description, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now() + interval '10 minutes')
       RETURNING id, expires_at`,
      [
        id,
        auth.keyId,
        auth.accountId,
        auth.agentId,
        machine,
        driveId,
        path,
        stagingKey,
        ciphertextSize,
        wrappedKey,
        mode,
        intentBaseVersionId,
        userId ?? null,
        fileTags,
        description ?? null,
      ],
    );
  });
  try {
    const uploadUrl = await presignedUpload(stagingKey, ciphertextSize);
    return response(
      { intentId: id, uploadUrl, expiresAt: result.rows[0].expires_at, ciphertextSize },
      201,
    );
  } catch (error) {
    await getPool().query('DELETE FROM upload_intents WHERE id = $1', [id]);
    throw error;
  }
}

async function commitIntent(request: Request, auth: Auth, driveId: string) {
  need(auth, 'write', driveId);
  const body = await jsonBody(request);
  const intentId = uuid(stringField(body, 'intentId', { required: true }), 'intentId');
  return commitUploadIntent(auth, driveId, intentId);
}

// The guarded receipt commit a worker uses for /jobs/.agent-drive/claims/<id>.json. It runs the
// ordinary commit flow plus one check: under the same locks, the pinned job approval must still
// be the live submission's newest authentic approval.
async function commitJobClaim(request: Request, auth: Auth, driveId: string) {
  need(auth, 'write', driveId);
  need(auth, 'read', driveId);
  const body = await jsonBody(request);
  onlyFields(body, ['intentId', 'ifJobApprovalVersionId']);
  const intentId = uuid(stringField(body, 'intentId', { required: true }), 'intentId');
  const ifJobApprovalVersionId = uuid(
    typeof body.ifJobApprovalVersionId === 'string' ? body.ifJobApprovalVersionId : undefined,
    'ifJobApprovalVersionId',
  ).toLowerCase();
  return commitUploadIntent(auth, driveId, intentId, { ifJobApprovalVersionId });
}

async function commitUploadIntent(
  auth: Auth,
  driveId: string,
  intentId: string,
  jobClaim?: { ifJobApprovalVersionId: string },
) {
  const intent = await getPool().query(
    `SELECT * FROM upload_intents WHERE id = $1 AND drive_id = $2 AND api_key_id = $3`,
    [intentId, driveId, auth.keyId],
  );
  const source = intent.rows[0] as Row | undefined;
  if (!source) throw new ApiError('not_found', 'Upload intent not found.');
  // Validate guarded intent shape before replay using the same source row the shared commit
  // routine already loaded; generic commit keeps its existing unguarded behavior.
  const jobId = jobClaim ? JOB_CLAIM_PATH.exec(String(source.path))?.[1] : undefined;
  if (
    jobClaim &&
    (jobId === undefined || source.conditional_mode !== 'create' || source.base_version_id)
  )
    throw new ApiError(
      'validation_error',
      'commit-job-claim commits only a create-only intent for /jobs/.agent-drive/claims/<id>.json.',
    );
  if (source.committed_version_id) {
    const result = await getPool().query(
      `SELECT v.*, f.path FROM versions v JOIN files f ON f.id = v.file_id WHERE v.id = $1`,
      [source.committed_version_id],
    );
    return response({ version: rowVersion(result.rows[0] as Row) });
  }
  if (new Date(source.expires_at).getTime() < Date.now())
    throw new ApiError('conflict', 'The upload intent has expired.');
  // A missing base id on older create intents remains ordinary flat create mode. Only the
  // sentinel means the opted-in create observed an absent path and must be rechecked as such.
  const intentMode = (row: Row): PutMode => {
    if (row.conditional_mode === 'create' && row.base_version_id) {
      const baseVersionId = String(row.base_version_id);
      return {
        allowTrashedCreate: true,
        baseVersionId: baseVersionId === ABSENT_VERSION_MARKER ? null : baseVersionId,
      };
    }
    return row.conditional_mode === 'create'
      ? 'create'
      : row.conditional_mode === 'version'
        ? { baseVersionId: row.base_version_id as string }
        : 'unconditional';
  };
  // Cheap unlocked reads reject the common conflict and quota failures before the S3 copy,
  // so a rejected commit leaves nothing in objects/ to clean up. The FOR UPDATE in putConflict
  // is only a statement-scoped lock here; lockAndCheck re-runs the same checks under the
  // locks and stays authoritative. The pre-check and the staging HEAD are independent, so they
  // run together instead of paying the storage round-trip after the database one.
  const precheck = getPool()
    .connect()
    .then(async (client) => {
      try {
        await putConflict(client, driveId, source.path, intentMode(source));
        await checkDriveQuota(client, driveId, Number(source.ciphertext_size));
      } finally {
        client.release();
      }
    });
  const [staging, checks] = await Promise.allSettled([objectInfo(source.staging_key), precheck]);
  if (staging.status === 'rejected')
    throw new ApiError('conflict', 'The staged ciphertext is not available.');
  const { size, etag: stagedEtag } = staging.value;
  if (size !== Number(source.ciphertext_size) || !stagedEtag)
    throw new ApiError('conflict', 'Uploaded ciphertext size does not match the intent.');
  if (checks.status === 'rejected') throw checks.reason;
  const versionId = randomUUID();
  const finalKey = `objects/${source.account_id}/${driveId}/${versionId}`;
  // Takes the account, intent and drive locks and re-runs every pre-commit check under them.
  const lockAndCheck = async (
    client: PoolClient,
  ): Promise<{ committed: Row } | { lockedIntent: Row; mode: PutMode; file: Row | undefined }> => {
    await lockBillingAccount(client, auth.accountId);
    const lockedIntentResult = await client.query(
      `SELECT * FROM upload_intents
        WHERE id = $1 AND drive_id = $2 AND api_key_id = $3
        FOR UPDATE`,
      [intentId, driveId, auth.keyId],
    );
    const lockedIntent = lockedIntentResult.rows[0] as Row | undefined;
    if (!lockedIntent) throw new ApiError('not_found', 'Upload intent not found.');
    const lockedDrive = await client.query(
      'SELECT id, quota_bytes FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
      [driveId, auth.accountId],
    );
    if (!lockedDrive.rows[0]) throw new ApiError('not_found', 'Drive not found.');
    if (lockedIntent.committed_version_id) {
      const existingVersion = await client.query(
        'SELECT v.*, f.path FROM versions v JOIN files f ON f.id = v.file_id WHERE v.id = $1',
        [lockedIntent.committed_version_id],
      );
      return { committed: existingVersion.rows[0] as Row };
    }
    await enforceWriteBudget(client, auth.accountId, {
      bytes: BigInt(lockedIntent.ciphertext_size),
      excludeIntentId: intentId,
    });
    if (new Date(lockedIntent.expires_at).getTime() < Date.now())
      throw new ApiError('conflict', 'The upload intent has expired.');
    const mode = intentMode(lockedIntent);
    // The authoritative conflict and quota checks, run once under the locks; commitPut gets the
    // result through `prechecked` instead of re-running them a third time in this transaction.
    const file = await putConflict(client, driveId, source.path, mode);
    await checkDriveQuota(
      client,
      driveId,
      Number(lockedIntent.ciphertext_size),
      Number(lockedDrive.rows[0].quota_bytes),
    );
    if (jobClaim) {
      // Under the same account and drive locks a rename takes, the pinned approval must still
      // be the live submitted.md's newest qualifying submission. Absent or superseded means no
      // receipt commits.
      const approved = await client.query(JOB_APPROVED_SUBMISSION_SQL, [
        driveId,
        `/jobs/${jobId}/submitted.md`,
        `/jobs/${jobId}/request.md`,
      ]);
      const approvedRow = approved.rows[0] as Row | undefined;
      if (!approvedRow || String(approvedRow.id) !== jobClaim.ifJobApprovalVersionId)
        throw new ApiError(
          'job_approval_changed',
          'The approved job submission changed before the claim committed.',
        );
    }
    return { lockedIntent, mode, file };
  };
  let copied = false;
  let copyReferenced = false;
  try {
    // The destination key ends in a fresh random version id, so the copy can run unlocked.
    try {
      await copyObject(source.staging_key, finalKey, stagedEtag);
    } catch (error) {
      // A concurrent request may have committed this intent and deleted the staging object.
      const committed = (
        await getPool().query('SELECT committed_version_id FROM upload_intents WHERE id = $1', [
          intentId,
        ])
      ).rows[0] as Row | undefined;
      if (committed?.committed_version_id) {
        const result = await getPool().query(
          `SELECT v.*, f.path FROM versions v JOIN files f ON f.id = v.file_id WHERE v.id = $1`,
          [committed.committed_version_id],
        );
        return response({ version: rowVersion(result.rows[0] as Row) });
      }
      const status =
        typeof error === 'object' && error !== null && '$metadata' in error
          ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
          : undefined;
      const name =
        typeof error === 'object' && error !== null && 'name' in error
          ? String((error as { name: unknown }).name)
          : '';
      if (status === 412 || name === 'PreconditionFailed')
        throw new ApiError('conflict', 'The staged ciphertext changed before commit.');
      throw error;
    }
    copied = true;
    const result = await withTransaction(async (client) => {
      const checked = await lockAndCheck(client);
      if ('committed' in checked) return checked;
      copyReferenced = true;
      const version = await commitPut(client, {
        accountId: auth.accountId,
        driveId,
        path: checked.lockedIntent.path,
        objectKey: finalKey,
        ciphertextSize: Number(checked.lockedIntent.ciphertext_size),
        wrappedKey: checked.lockedIntent.wrapped_key,
        agentId: checked.lockedIntent.agent_id,
        machineId: checked.lockedIntent.machine_id,
        userId: checked.lockedIntent.user_id,
        tags: checked.lockedIntent.tags,
        description: checked.lockedIntent.description,
        mode: checked.mode,
        versionId,
        prechecked: { file: checked.file },
      });
      await client.query('UPDATE upload_intents SET committed_version_id = $1 WHERE id = $2', [
        versionId,
        intentId,
      ]);
      return { version };
    });
    if ('committed' in result) {
      // A concurrent request committed this intent while the copy ran; the copy is an orphan.
      await deleteObject(finalKey).catch(() => undefined);
      return response({ version: rowVersion(result.committed) });
    }
    // upload-cleanup.ts deletes staging objects of all expired intents and a bucket lifecycle rule expires `staging/`, so a dropped delete is cleaned up later.
    void deleteObject(source.staging_key).catch(() => undefined);
    return response({ version: rowVersion(result.version) }, 201);
  } catch (error) {
    if (copied && !(error instanceof TransactionCommitUnknownError && copyReferenced))
      await deleteObject(finalKey).catch(() => undefined);
    throw error;
  }
}

function traceInboxOutput(row: Row | undefined) {
  return {
    inbox: row
      ? {
          keyId: row.key_id,
          publicKey: row.public_key,
          wrappedPrivateKey: row.wrapped_private_key,
          createdAt: row.created_at,
        }
      : null,
  };
}

// Trace inbox (bearer read + console create) and webhook token (console only) for one drive.
async function traceEndpoint(
  request: Request,
  auth: Auth,
  driveId: string,
  operation: 'trace-inbox' | 'webhook-token',
  url: URL,
  console: boolean,
  reverified: boolean,
) {
  const method = request.method;
  if (operation === 'trace-inbox' && method === 'GET') {
    need(auth, 'read', driveId);
    await ensureDrive(auth, driveId);
    const result = await getPool().query('SELECT * FROM drive_trace_inboxes WHERE drive_id = $1', [
      driveId,
    ]);
    return response(traceInboxOutput(result.rows[0]));
  }
  if (!console && operation === 'trace-inbox' && method === 'POST') {
    // File request links seal to this inbox. A key that may create request links (read, write and
    // share on the drive) may create the drive's inbox once. Create-only: an existing inbox is never
    // replaced, and the creating client checks the pair under its drive key before using it.
    // Existing contract: keys that cannot create request links still see no such route (404).
    if (
      !auth.driveIds.includes(driveId) ||
      !['read', 'write', 'share'].every((scope) => auth.scopes.includes(scope))
    )
      throw new ApiError('not_found', 'Endpoint not found.');
    // The inbox is drive-wide and never replaced, so a key confined to some folders must not be
    // able to choose it for the whole drive.
    if (auth.writePaths.length)
      throw new ApiError(
        'permission_denied',
        'Creating the drive inbox needs a key without write-path restrictions.',
      );
    await ensureDrive(auth, driveId);
    const body = await jsonBody(request);
    onlyFields(body, ['keyId', 'publicKey', 'wrappedPrivateKey']);
    const record = parseTraceInboxRecord(body);
    const created = await withTransaction(async (client) => {
      await lockVaultDrive(client, auth.accountId, driveId);
      const inserted = await client.query(
        `INSERT INTO drive_trace_inboxes (drive_id, account_id, key_id, public_key, wrapped_private_key)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [driveId, auth.accountId, record.keyId, record.publicKey, record.wrappedPrivateKey],
      );
      return inserted.rows[0] as Row | undefined;
    });
    if (!created) throw new ApiError('conflict', 'A trace inbox already exists for this drive.');
    return response(traceInboxOutput(created), 201);
  }
  if (!console) throw new ApiError('not_found', 'Endpoint not found.');
  // Enrolling the inbox and issuing a token are strict routes: only a session that recently
  // passed Clerk strict reverification may change what future traces are sealed to or hand out
  // a new bearer. The GETs and the token DELETE keep ordinary session auth.
  if (method === 'POST' && !reverified) return reverificationErrorResponse('strict');
  await ensureDrive(auth, driveId);
  if (operation === 'trace-inbox') {
    const body = await jsonBody(request);
    onlyFields(body, ['keyId', 'publicKey', 'wrappedPrivateKey', 'challengeId', 'proof']);
    const record = parseTraceInboxRecord(body);
    const proof = parseTraceInboxProof(body);
    if (!auth.userId) throw new ApiError('unauthorized', 'The console user is unavailable.');
    const created = await withTransaction(async (client) => {
      await lockVaultDrive(client, auth.accountId, driveId);
      const recordHash = inboxRecordDigest(
        record.keyId,
        record.publicKey,
        record.wrappedPrivateKey,
      );
      await consumeTraceInboxChallenge(client, {
        ...proof,
        userId: auth.userId!,
        driveId,
        action: 'enroll',
        recordHash,
      });
      const inserted = await client.query(
        `INSERT INTO drive_trace_inboxes (drive_id, account_id, key_id, public_key, wrapped_private_key)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [driveId, auth.accountId, record.keyId, record.publicKey, record.wrappedPrivateKey],
      );
      return inserted.rows[0] as Row | undefined;
    });
    if (!created) throw new ApiError('conflict', 'A trace inbox already exists for this drive.');
    return response(traceInboxOutput(created), 201);
  }
  if (method === 'GET') {
    const result = await getPool().query(
      `SELECT t.id, t.created_at, t.inbox_key_id, t.inbox_record_hash,
              i.key_id AS current_key_id, i.public_key AS current_public_key,
              i.wrapped_private_key AS current_wrapped_key
         FROM drive_webhook_tokens t
         LEFT JOIN drive_trace_inboxes i ON i.drive_id = t.drive_id
        WHERE t.drive_id = $1 AND t.revoked_at IS NULL`,
      [driveId],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return response({ token: null });
    const legacy = row.inbox_key_id === null && row.inbox_record_hash === null;
    const current =
      row.inbox_key_id !== null &&
      row.inbox_record_hash !== null &&
      row.current_key_id === row.inbox_key_id &&
      row.current_key_id !== null &&
      row.current_public_key !== null &&
      row.current_wrapped_key !== null &&
      inboxRecordDigest(row.current_key_id, row.current_public_key, row.current_wrapped_key) ===
        row.inbox_record_hash;
    return response({
      token: {
        id: row.id,
        createdAt: row.created_at,
        status: legacy || current ? 'active' : 'stale',
      },
    });
  }
  if (method === 'POST') {
    // Requiring the full snapshot prevents an older client from silently binding a token to an
    // inbox row that changed after the browser proved it. Older token rows remain usable.
    const verifiedRecordRequired =
      'A full verified trace inbox record is required. Reload the console or update the client before creating a token.';
    if (request.body === null) throw new ApiError('validation_error', verifiedRecordRequired);
    const body = await jsonBody(request);
    onlyFields(body, [
      'keyId',
      'publicKey',
      'wrappedPrivateKey',
      'challengeId',
      'proof',
      'expectedTokenId',
    ]);
    // The token id the page last saw (null for Add). A different active token means another tab
    // or agent changed it since.
    const expectedTokenId = body.expectedTokenId;
    if (
      expectedTokenId !== undefined &&
      expectedTokenId !== null &&
      typeof expectedTokenId !== 'string'
    )
      throw new ApiError('validation_error', 'expectedTokenId must be a string or null.');
    if (
      typeof body.keyId !== 'string' ||
      typeof body.publicKey !== 'string' ||
      typeof body.wrappedPrivateKey !== 'string'
    )
      throw new ApiError('validation_error', verifiedRecordRequired);
    const expected = parseTraceInboxRecord(body);
    const proof = parseTraceInboxProof(body);
    if (!auth.userId) throw new ApiError('unauthorized', 'The console user is unavailable.');
    const token = `adw_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    const created = await withTransaction(async (client) => {
      await lockVaultDrive(client, auth.accountId, driveId);
      const inbox = await client.query(
        'SELECT key_id, public_key, wrapped_private_key FROM drive_trace_inboxes WHERE drive_id = $1 FOR UPDATE',
        [driveId],
      );
      const record = inbox.rows[0] as Row | undefined;
      if (!record) throw new ApiError('conflict', 'Create the trace inbox first.');
      if (
        expected.keyId !== record.key_id ||
        expected.publicKey !== record.public_key ||
        expected.wrappedPrivateKey !== record.wrapped_private_key
      )
        throw new ApiError(
          'conflict',
          'The trace inbox changed. Reload the page and verify it again before creating a token.',
        );
      await consumeTraceInboxChallenge(client, {
        ...proof,
        userId: auth.userId!,
        driveId,
        action: 'issue-token',
        recordHash: inboxRecordDigest(record.key_id, record.public_key, record.wrapped_private_key),
      });
      const agent = await client.query(
        `INSERT INTO agents (account_id, name) VALUES ($1, 'openrouter')
         ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [auth.accountId],
      );
      const revokedRows = await client.query(
        'UPDATE drive_webhook_tokens SET revoked_at = now() WHERE drive_id = $1 AND revoked_at IS NULL RETURNING id',
        [driveId],
      );
      if (expectedTokenId !== undefined && (revokedRows.rows[0]?.id ?? null) !== expectedTokenId)
        throw new ApiError('conflict', 'This changed in another tab.');
      const inserted = await client.query(
        `INSERT INTO drive_webhook_tokens
           (drive_id, account_id, agent_id, token_hash, inbox_key_id, inbox_record_hash)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
        [
          driveId,
          auth.accountId,
          agent.rows[0].id,
          hashToken(token),
          record.key_id,
          inboxRecordDigest(record.key_id, record.public_key, record.wrapped_private_key),
        ],
      );
      return inserted.rows[0] as Row;
    });
    return response(
      {
        id: created.id,
        token,
        url: `${url.origin}/api/webhooks/openrouter/${driveId}`,
        createdAt: created.created_at,
      },
      201,
    );
  }
  if (method === 'DELETE') {
    // Same drive lock as rotation, so a revoke cannot miss a token that a rotation just inserted.
    const revoked = await withTransaction(async (client) => {
      await lockVaultDrive(client, auth.accountId, driveId);
      const result = await client.query(
        `UPDATE drive_webhook_tokens SET revoked_at = now()
          WHERE drive_id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING revoked_at`,
        [driveId, auth.accountId],
      );
      return result.rows[0] as Row | undefined;
    });
    if (!revoked) throw new ApiError('not_found', 'No active webhook token.');
    return response({ revokedAt: revoked.revoked_at });
  }
  throw new ApiError('not_found', 'Endpoint not found.');
}

async function fileEndpoint(
  request: Request,
  auth: Auth,
  driveId: string,
  operation: string,
  url: URL,
  context: RequestContext,
) {
  const drive = await ensureDrive(auth, driveId);
  if (operation === 'put' && request.method === 'POST') return putIntent(request, auth, drive.id);
  if (operation === 'commit' && request.method === 'POST')
    return commitIntent(request, auth, drive.id);
  if (operation === 'commit-job-claim' && request.method === 'POST')
    return commitJobClaim(request, auth, drive.id);
  if (operation === 'mkdir' && request.method === 'POST')
    return makeDirectory(request, auth, drive.id);
  if (operation === 'rmdir' && request.method === 'POST')
    return removeDirectory(request, auth, drive.id);
  if (operation === 'trash' && request.method === 'GET') {
    need(auth, 'read', driveId);
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'path');
    const params: unknown[] = [driveId];
    let where = 'f.drive_id = $1 AND f.deleted_at IS NOT NULL';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ` AND (f.path, f.id) > ($${params.length - 1}, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT f.id, f.path, f.deleted_at, f.current_version_id, v.ciphertext_size
         FROM files f
         LEFT JOIN versions v ON v.id = f.current_version_id
        WHERE ${where}
        ORDER BY f.path, f.id
        LIMIT $${params.length}`,
      params,
    );
    const output = collection(rows.rows as Row[], limit, (row) => row.path);
    return response({
      nextCursor: output.nextCursor,
      // Items carry versionId and restore accepts requireTrashed; clients probe this before
      // offering a version-pinned Put Back.
      pinnedRestore: true,
      items: output.items.map((row) => ({
        id: row.id,
        path: row.path,
        deletedAt: row.deleted_at,
        // The version a restore brings back, so clients can pin it.
        versionId: row.current_version_id ?? null,
        ciphertextSize: row.ciphertext_size == null ? null : Number(row.ciphertext_size),
      })),
    });
  }
  if (operation === 'get' && request.method === 'GET') {
    need(auth, 'read', driveId);
    const path = canonicalPath(url.searchParams.get('path'));
    const jobApproval = queryValue(url, 'jobApproval', 8);
    if (jobApproval !== null) {
      // Worker pickup mode: the version pinned by the live file's newest qualifying
      // request.md -> submitted.md submission. Metadata only — it never signs a URL, so a
      // re-approval on a later feed page supersedes every earlier queued candidate.
      const jobId = JOB_SUBMITTED_PATH.exec(path)?.[1];
      const metadataOnlyValues = url.searchParams.getAll('metadataOnly');
      if (
        jobApproval !== '1' ||
        url.searchParams.getAll('jobApproval').length !== 1 ||
        jobId === undefined ||
        metadataOnlyValues.length !== 1 ||
        metadataOnlyValues[0] !== '1' ||
        JOB_APPROVAL_EXCLUSIVE_OPTIONS.some((name) => url.searchParams.has(name))
      ) {
        throw new ApiError(
          'validation_error',
          'jobApproval requires metadataOnly=1, the exact path /jobs/<id>/submitted.md, and no other options.',
        );
      }
      const approved = await getPool().query(JOB_APPROVED_SUBMISSION_SQL, [
        driveId,
        path,
        `/jobs/${jobId}/request.md`,
      ]);
      const approvedRow = approved.rows[0] as Row | undefined;
      if (!approvedRow)
        throw new ApiError('not_found', 'No approved job submission exists for this file.');
      return response({ ...rowVersion(approvedRow), jobApproval: true });
    }
    const rangeOptInPresent =
      url.searchParams.has('authorizeRange') || url.searchParams.has('range');
    let downloadRange: string | undefined;
    let rangeStart: bigint | undefined;
    let rangeEnd: bigint | undefined;
    if (rangeOptInPresent) {
      const authorizeRangeValues = url.searchParams.getAll('authorizeRange');
      const rangeValues = url.searchParams.getAll('range');
      const metadataOnlyValues = url.searchParams.getAll('metadataOnly');
      const versionIdValues = url.searchParams.getAll('versionId');
      const hasMaximumParameter = [...url.searchParams.keys()].some((name) =>
        name.startsWith('max'),
      );
      if (
        authorizeRangeValues.length !== 1 ||
        authorizeRangeValues[0] !== '1' ||
        rangeValues.length !== 1 ||
        metadataOnlyValues.length !== 1 ||
        metadataOnlyValues[0] !== '1' ||
        versionIdValues.length !== 1 ||
        !versionIdValues[0] ||
        hasMaximumParameter ||
        url.searchParams.has('authorizeIfWithinLimit')
      ) {
        throw new ApiError(
          'validation_error',
          'Range authorization requires metadataOnly=1, authorizeRange=1, one versionId, and one range.',
        );
      }
      downloadRange = queryValue(url, 'range', 64) ?? undefined;
      const parsedRange = downloadRange
        ? /^bytes=(0|[1-9]\d*)-(0|[1-9]\d*)$/u.exec(downloadRange)
        : null;
      if (!parsedRange) {
        throw new ApiError(
          'validation_error',
          'range must be one closed byte range in the form bytes=start-end.',
        );
      }
      rangeStart = BigInt(parsedRange[1]!);
      rangeEnd = BigInt(parsedRange[2]!);
      if (rangeEnd < rangeStart) {
        throw new ApiError('validation_error', 'range end must be greater than or equal to start.');
      }
      if (rangeEnd - rangeStart + 1n > MAX_RANGE_DOWNLOAD_BYTES) {
        throw new ApiError(
          'validation_error',
          'The requested range exceeds the per-request limit.',
        );
      }
    }
    const versionParam = url.searchParams.get('versionId');
    const versionId = versionParam ? uuid(versionParam, 'versionId') : undefined;
    const authorizeIfWithinLimit = queryValue(url, 'authorizeIfWithinLimit', 1);
    if (authorizeIfWithinLimit !== null && authorizeIfWithinLimit !== '1')
      throw new ApiError('validation_error', 'authorizeIfWithinLimit must be 1.');
    const capParam = queryValue(url, 'maxPlaintextBytes', 16);
    let maxPlaintextBytes: number | undefined;
    if (capParam !== null) {
      if (!/^\d+$/u.test(capParam))
        throw new ApiError(
          'validation_error',
          'maxPlaintextBytes must be a non-negative safe integer.',
        );
      maxPlaintextBytes = Number(capParam);
      if (!Number.isSafeInteger(maxPlaintextBytes))
        throw new ApiError(
          'validation_error',
          'maxPlaintextBytes must be a non-negative safe integer.',
        );
    }
    const result = await getPool().query(
      `SELECT v.*, f.path FROM files f JOIN versions v ON v.id = COALESCE($3::uuid, f.current_version_id)
       WHERE f.drive_id = $1 AND f.path = $2 AND f.deleted_at IS NULL AND v.file_id = f.id`,
      [driveId, path, versionId ?? null],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) throw new ApiError('not_found', 'File not found.');
    if (downloadRange !== undefined && rangeStart !== undefined && rangeEnd !== undefined) {
      if (rangeEnd >= BigInt(row.ciphertext_size)) {
        throw new ApiError('validation_error', 'range must fit within the selected version.');
      }
      const downloadUrl = await authorizeDownload(auth.accountId, rangeEnd - rangeStart + 1n, () =>
        presignedRangeDownload(row.object_key, downloadRange!),
      );
      return response({ ...rowVersion(row), downloadUrl, downloadRange });
    }
    const metadataOnly = url.searchParams.get('metadataOnly') === '1';
    const conditionalAuthorization =
      authorizeIfWithinLimit === '1' && metadataOnly && maxPlaintextBytes !== undefined;
    if (authorizeIfWithinLimit === '1' && !conditionalAuthorization)
      throw new ApiError(
        'validation_error',
        'authorizeIfWithinLimit requires metadataOnly=1 and maxPlaintextBytes.',
      );
    if (metadataOnly && !conditionalAuthorization) return response(rowVersion(row));
    if (
      maxPlaintextBytes !== undefined &&
      plaintextSize(Number(row.ciphertext_size)) > maxPlaintextBytes
    )
      return response(rowVersion(row));
    const downloadUrl = await authorizeDownload(auth.accountId, BigInt(row.ciphertext_size), () =>
      presignedDownload(row.object_key),
    );
    return response({ ...rowVersion(row), downloadUrl });
  }
  if (operation === 'list' && request.method === 'GET') {
    need(auth, 'read', driveId);
    const { limit, cursor } = page(url);
    const p = prefix(url.searchParams.get('prefix'));
    const sort = listSort(url.searchParams.get('sort'));
    if (listDelimiter(url.searchParams.get('delimiter')))
      return response(await listChildren(url, auth.accountId, driveId, p, sort, limit, cursor));
    const decoded =
      sort === 'modified' ? decodeModifiedCursor(cursor) : decodeCursor(cursor, 'path');
    const params: unknown[] = [driveId, `${escapeLikeLiteral(p)}%`];
    let clause = `f.drive_id = $1 AND f.deleted_at IS NULL AND f.path LIKE $2 ESCAPE '\\'`;
    clause += appendFileFilters(url, params, true, auth.accountId);
    if (decoded) {
      params.push(decoded.value, decoded.id);
      clause +=
        sort === 'modified'
          ? ` AND (v.created_at, f.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`
          : ` AND (f.path, f.id) > ($${params.length - 1}, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT f.id, f.path, v.id AS version_id, v.ciphertext_size, v.agent_id, v.machine_id, v.user_id, v.tags, v.description, v.created_at${sort === 'modified' ? `, ${isoText('v.created_at')} AS cursor_created_at` : ''}
       FROM files f JOIN versions v ON v.id = f.current_version_id WHERE ${clause} ORDER BY ${sort === 'modified' ? 'v.created_at DESC, f.id DESC' : 'f.path, f.id'} LIMIT $${params.length}`,
      params,
    );
    const items = rows.rows.slice(0, limit);
    const last = items.at(-1);
    const lastTime = last?.cursor_created_at;
    for (const item of items) delete item.cursor_created_at;
    return response({
      items,
      nextCursor:
        rows.rows.length > limit
          ? encodeCursor(
              sort === 'modified'
                ? { value: lastTime, id: last.id }
                : { value: last.path, id: last.id },
            )
          : null,
    });
  }
  if (operation === 'versions' && request.method === 'GET') {
    need(auth, 'read', driveId);
    const path = canonicalPath(url.searchParams.get('path'));
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'timestamp');
    const params: unknown[] = [driveId, path];
    let cursorClause = '';
    if (decoded) {
      params.push(decoded.value, decoded.id);
      cursorClause = ` AND (v.created_at, v.id) < ($3::timestamptz, $4::uuid)`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT v.*, f.path, v.created_at::text AS cursor_created_at
         FROM versions v JOIN files f ON f.id = v.file_id
        WHERE f.drive_id = $1 AND f.path = $2${cursorClause}
        ORDER BY v.created_at DESC, v.id DESC LIMIT $${params.length}`,
      params,
    );
    const output = collection(rows.rows as Row[], limit, (row) => row.cursor_created_at);
    return response({ ...output, items: output.items.map(rowVersion) });
  }
  if (operation === 'recent' && request.method === 'GET') {
    need(auth, 'read', driveId);
    const head = queryValue(url, 'head', 8);
    if (head !== null && head !== '1') throw new ApiError('validation_error', 'head must be 1.');
    const jobSubmissions = queryValue(url, 'jobSubmissions', 8);
    if (jobSubmissions !== null && jobSubmissions !== '1')
      throw new ApiError('validation_error', 'jobSubmissions must be 1.');
    if (head === '1') {
      // Head mode reads only the newest committed event; cursor and since are ambiguous here.
      if (jobSubmissions === '1')
        throw new ApiError('validation_error', 'head cannot be combined with jobSubmissions.');
      if (url.searchParams.has('cursor') || url.searchParams.has('since'))
        throw new ApiError('validation_error', 'head cannot be combined with cursor or since.');
      const headLimit = url.searchParams.get('limit');
      if (headLimit !== null && headLimit !== '1')
        throw new ApiError('validation_error', 'head only accepts limit=1.');
      const tail = await getPool().query(
        `SELECT e.id, e.seq::text AS seq FROM file_events e
          WHERE e.drive_id = $1 ORDER BY e.seq DESC LIMIT 1`,
        [driveId],
      );
      const latest = tail.rows[0] as Row | undefined;
      return response({
        items: [],
        nextCursor: null,
        latestCursor: latest ? encodeCursor({ value: latest.seq, id: latest.id }) : null,
      });
    }
    const sinceValue = queryValue(url, 'since', 128);
    const since = sinceValue ?? new Date(0).toISOString();
    const { limit, cursor } = page(url);
    // since is ignored (and not validated) when a cursor is sent.
    if (!cursor && Number.isNaN(Date.parse(since)))
      throw new ApiError('validation_error', 'since must be an ISO timestamp.');
    const decoded = decodeCursor(cursor, 'seq');
    // With a cursor, seq is authoritative and since is ignored. Without one, since filters by
    // created_at (transaction start), which is approximate.
    const params: unknown[] = [driveId];
    let where = '';
    if (decoded) {
      params.push(decoded.value);
      where = `e.seq > $2::bigint`;
    } else {
      params.push(since);
      where = `e.created_at > $2`;
    }
    const pending = jobSubmissions === '1';
    if (pending) {
      // Only the transactional absent-target move that marks a job submitted qualifies:
      // /jobs/<id>/request.md -> /jobs/<same id>/submitted.md with the draft version pinned.
      // The moved file must still live at that path (a newer version is fine; the event
      // keeps the original), and a worker receipt file — even trashed — claims the job id.
      where += ` AND e.operation = 'move' AND e.version_id IS NOT NULL
        AND e.previous_path =
          '/jobs/' || substring(e.path from '${JOB_SUBMITTED_PATH_PATTERN}') || '/request.md'
        AND NOT EXISTS (
          SELECT 1 FROM files r
           WHERE r.drive_id = e.drive_id
             AND r.path =
               '/jobs/.agent-drive/claims/' || substring(e.path from '${JOB_SUBMITTED_PATH_PATTERN}') || '.json'
        )`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT e.id, e.operation, e.path, e.previous_path, e.version_id, e.agent_id,
              e.machine_id, e.user_id, e.created_at, e.seq::text AS seq, g.name AS agent_name
         FROM file_events e${
           pending
             ? ' JOIN files f ON f.id = e.file_id AND f.path = e.path AND f.deleted_at IS NULL'
             : ''
         } LEFT JOIN agents g ON g.id = e.agent_id
        WHERE e.drive_id = $1 AND ${where}
        ORDER BY e.seq LIMIT $${params.length}`,
      params,
    );
    const output = collection(rows.rows as Row[], limit, (row) => row.seq);
    const lastItem = output.items[output.items.length - 1];
    const latestCursor = lastItem
      ? encodeCursor({ value: lastItem.seq, id: lastItem.id })
      : (cursor ?? null);
    return response({
      ...output,
      latestCursor,
      items: output.items.map((row) => ({
        id: row.id,
        operation: row.operation,
        path: row.path,
        previousPath: row.previous_path,
        versionId: row.version_id,
        agentId: row.agent_id,
        agentName: row.agent_name ?? null,
        machineId: row.machine_id,
        userId: row.user_id,
        createdAt: row.created_at,
      })),
    });
  }
  if (operation === 'search' && request.method === 'GET') {
    need(auth, 'read', driveId);
    const params: unknown[] = [driveId];
    let where = 'f.drive_id = $1 AND f.deleted_at IS NULL';
    where += appendFileFilters(url, params, true, auth.accountId);
    const { limit, cursor } = page(url);
    const decoded = decodeCursor(cursor, 'path');
    if (decoded) {
      params.push(decoded.value, decoded.id);
      where += ` AND (f.path, f.id) > ($${params.length - 1}, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    const rows = await getPool().query(
      `SELECT v.*, f.path, f.id AS file_id FROM files f JOIN versions v ON v.id = f.current_version_id WHERE ${where} ORDER BY f.path, f.id LIMIT $${params.length}`,
      params,
    );
    const output = collection(
      rows.rows as Row[],
      limit,
      (row) => row.path,
      (row) => row.file_id,
    );
    return response({ ...output, items: output.items.map(rowVersion) });
  }
  if (operation === 'move' && request.method === 'POST') {
    need(auth, 'write', driveId);
    const body = await jsonBody(request);
    const from = canonicalPath(body.path);
    const to = canonicalPath(body.destinationPath, 'destinationPath');
    needWritePath(auth, from);
    needWritePath(auth, to);
    const userId = auth.userId ?? optionalString(body, 'userId', 256) ?? null;
    const moved = await withTransaction(async (client) => {
      await lockBillingAccount(client, auth.accountId);
      await enforceWriteBudget(client, auth.accountId);
      const lockedDrive = await client.query(
        'SELECT id FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
        [driveId, auth.accountId],
      );
      if (!lockedDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');
      await assertNoExplicitDirectoryAtFilePath(client, driveId, to);
      const source = await client.query<{ id: string }>(
        'SELECT id FROM files WHERE drive_id = $1 AND path = $2 AND deleted_at IS NULL FOR UPDATE',
        [driveId, from],
      );
      const sourceFile = source.rows[0];
      if (!sourceFile)
        throw new ApiError('conflict', 'The source is missing or the destination exists.');
      await assertNoLiveFileNamespaceCollision(client, driveId, to, sourceFile.id);
      const machine = await machineId(client, auth, request);
      const result = await client.query(
        `UPDATE files SET path = $1 WHERE id = $2 AND drive_id = $3 AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM files WHERE drive_id = $3 AND path = $1)
         RETURNING id, path, current_version_id`,
        [to, sourceFile.id, driveId],
      );
      const file = result.rows[0] as Row | undefined;
      if (!file) throw new ApiError('conflict', 'The source is missing or the destination exists.');
      await client.query(
        `INSERT INTO file_events
          (drive_id, file_id, operation, path, previous_path, version_id, agent_id, machine_id, user_id)
         VALUES ($1, $2, 'move', $3, $4, $5, $6, $7, $8)`,
        [driveId, file.id, to, from, file.current_version_id, auth.agentId, machine, userId],
      );
      return { id: file.id, path: file.path };
    });
    return response(moved);
  }
  if (operation === 'rename' && request.method === 'POST')
    return renameFile(
      request,
      auth,
      drive.id,
      (client, currentRequest) => machineId(client, auth, currentRequest),
      () => reserveOperation(context),
      () => {
        context.action = 'drive.rename.replay';
      },
      async (client) => {
        if (!context.auditId)
          throw new Error('A rename reservation is required to complete the operation.');
        const completed = await client.query(
          `UPDATE audit_events SET outcome = 'success', error_code = NULL, http_status = 200
            WHERE id = $1 AND action = 'drive.rename' AND outcome = 'pending'
            RETURNING id`,
          [context.auditId],
        );
        if (completed.rowCount !== 1)
          throw new Error('The rename reservation was not pending when the operation committed.');
      },
    );
  if ((operation === 'delete' || operation === 'unlink') && request.method === 'POST') {
    const guarded = operation === 'unlink';
    need(auth, 'delete', driveId);
    const body = await jsonBody(request);
    const path = canonicalPath(body.path);
    const ifVersionId = guarded
      ? uuid(
          typeof body.ifVersionId === 'string' ? body.ifVersionId : undefined,
          'ifVersionId',
        ).toLowerCase()
      : undefined;
    needWritePath(auth, path);
    const userId = auth.userId ?? optionalString(body, 'userId', 256) ?? null;
    const deleted = await withTransaction(async (client) => {
      await lockBillingAccount(client, auth.accountId);
      const lockedDrive = await client.query(
        'SELECT id FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
        [driveId, auth.accountId],
      );
      if (!lockedDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');
      const machine = await machineId(client, auth, request);
      if (ifVersionId) {
        const selected = await client.query(
          `SELECT id, current_version_id, deleted_at
             FROM files WHERE drive_id = $1 AND path = $2 FOR UPDATE`,
          [driveId, path],
        );
        const current = selected.rows[0] as Row | undefined;
        if (!current || current.deleted_at) throw new ApiError('not_found', 'File not found.');
        if (current.current_version_id !== ifVersionId)
          throw new ApiError('conflict', 'The file changed since it was opened.', 409, {
            state: 'changed',
            currentVersionId: String(current.current_version_id),
          });
      }
      const result = await client.query(
        `UPDATE files SET deleted_at = now()
          WHERE drive_id = $1 AND path = $2 AND deleted_at IS NULL
            AND ($3::uuid IS NULL OR current_version_id = $3::uuid)
          RETURNING id, path, current_version_id, deleted_at`,
        [driveId, path, ifVersionId ?? null],
      );
      const file = result.rows[0] as Row | undefined;
      if (!file) {
        if (ifVersionId)
          throw new ApiError('conflict', 'The file changed before unlink completed.');
        throw new ApiError('not_found', 'File not found.');
      }
      await client.query(
        `INSERT INTO file_events
          (drive_id, file_id, operation, path, version_id, agent_id, machine_id, user_id)
         VALUES ($1, $2, 'delete', $3, $4, $5, $6, $7)`,
        [driveId, file.id, file.path, file.current_version_id, auth.agentId, machine, userId],
      );
      return { id: file.id, path: file.path, deleted_at: file.deleted_at };
    });
    return response(deleted);
  }
  if (operation === 'copy' && request.method === 'POST')
    return derivedVersion(request, auth, driveId, false);
  if (operation === 'restore' && request.method === 'POST')
    return derivedVersion(request, auth, driveId, true);
  throw new ApiError('not_found', 'Endpoint not found.');
}

async function derivedVersion(request: Request, auth: Auth, driveId: string, restore: boolean) {
  need(auth, 'read', driveId);
  need(auth, 'write', driveId);
  const body = await jsonBody(request);
  const sourcePath = canonicalPath(body.path);
  const destinationPath = restore
    ? sourcePath
    : canonicalPath(body.destinationPath, 'destinationPath');
  needWritePath(auth, destinationPath);
  const requestedVersion =
    body.versionId === undefined
      ? undefined
      : uuid(typeof body.versionId === 'string' ? body.versionId : undefined, 'versionId');
  if (body.requireTrashed !== undefined && (body.requireTrashed !== true || !restore))
    throw new ApiError(
      'validation_error',
      'requireTrashed must be true and is only valid for restore.',
    );
  const requireTrashed = body.requireTrashed === true;
  if (requireTrashed && requestedVersion === undefined)
    throw new ApiError('validation_error', 'requireTrashed needs versionId.');
  const userId = auth.userId ?? optionalString(body, 'userId', 256) ?? null;
  // Takes the account and drive locks, re-reads the pinned (or current) source version and runs
  // every check that precedes the copy. reserveOnly keeps a write that later fails from raising
  // the billing period's peak storage.
  const prepare = async (
    client: PoolClient,
    versionId: string | undefined,
    reserveOnly: boolean,
  ): Promise<
    | { undeleted: Row }
    | {
        sourceVersionId: string;
        sourceObjectKey: string;
        ciphertextSize: number;
        wrappedKey: string;
        tags: string[];
        description: string | null;
        destinationFileId: string | undefined;
        machine: string;
      }
  > => {
    await lockBillingAccount(client, auth.accountId);
    const lockedDrive = await client.query(
      'SELECT id, quota_bytes FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
      [driveId, auth.accountId],
    );
    if (!lockedDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');
    await assertNoExplicitDirectoryAtFilePath(client, driveId, destinationPath);
    const machine = await machineId(client, auth, request);
    const source = await client.query(
      `SELECT f.*, v.* FROM files f JOIN versions v ON v.id = COALESCE($3::uuid, f.current_version_id)
       WHERE f.drive_id = $1 AND f.path = $2 AND v.file_id = f.id ${restore ? '' : 'AND f.deleted_at IS NULL'} FOR UPDATE`,
      [driveId, sourcePath, versionId ?? null],
    );
    const row = source.rows[0] as Row | undefined;
    if (!row) throw new ApiError('not_found', 'Source file or version not found.');
    // Finder's Put Back: only undelete a file that is still in the trash at the version the
    // caller saw. Never copy an older version over a newer live file.
    if (requireTrashed && (!row.deleted_at || row.id !== row.current_version_id))
      throw new ApiError('conflict', 'The file is no longer in the trash at that version.');
    if (restore && row.id === row.current_version_id) {
      // Restoring the current version is an undelete: no copy, no new version, no quota check.
      if (row.deleted_at) {
        await assertNoLiveFileNamespaceCollision(client, driveId, destinationPath, null);
        await client.query('UPDATE files SET deleted_at = NULL WHERE id = $1', [row.file_id]);
        await client.query(
          `INSERT INTO file_events
            (drive_id, file_id, operation, path, version_id, agent_id, machine_id, user_id)
           VALUES ($1, $2, 'restore', $3, $4, $5, $6, $7)`,
          [driveId, row.file_id, sourcePath, row.id, auth.agentId, machine, userId],
        );
      }
      const current = await client.query(
        'SELECT v.*, f.path FROM versions v JOIN files f ON f.id = v.file_id WHERE v.id = $1',
        [row.id],
      );
      return { undeleted: current.rows[0] as Row };
    }
    if (!restore || row.deleted_at)
      await assertNoLiveFileNamespaceCollision(client, driveId, destinationPath, null);
    await enforceWriteBudget(client, auth.accountId, {
      bytes: BigInt(row.ciphertext_size),
      reserveOnly,
    });
    const existing = await client.query('SELECT id FROM files WHERE drive_id = $1 AND path = $2', [
      driveId,
      destinationPath,
    ]);
    if (existing.rows[0] && (!restore || existing.rows[0].id !== row.file_id))
      throw new ApiError('conflict', 'The destination exists.');
    const used = await client.query(
      'SELECT COALESCE(SUM(ciphertext_size),0)::bigint AS used FROM versions WHERE drive_id = $1',
      [driveId],
    );
    if (
      Number(used.rows[0].used) + Number(row.ciphertext_size) >
      Number(lockedDrive.rows[0].quota_bytes)
    )
      throw new ApiError('quota_exceeded', 'The drive quota would be exceeded.');
    return {
      sourceVersionId: row.id as string,
      sourceObjectKey: row.object_key as string,
      ciphertextSize: Number(row.ciphertext_size),
      wrappedKey: row.wrapped_key as string,
      tags: row.tags as string[],
      description: (row.description as string | null) ?? null,
      destinationFileId: existing.rows[0]?.id as string | undefined,
      machine,
    };
  };
  let copiedKey: string | undefined;
  let copyReferenced = false;
  try {
    const prepared = await withTransaction((client) => prepare(client, requestedVersion, true));
    if ('undeleted' in prepared) return response({ version: rowVersion(prepared.undeleted) });
    // The destination key ends in a fresh random version id, so the copy can run unlocked.
    const versionId = randomUUID();
    const objectKey = `objects/${auth.accountId}/${driveId}/${versionId}`;
    await copyObject(prepared.sourceObjectKey, objectKey);
    copiedKey = objectKey;
    const result = await withTransaction(async (client) => {
      // Pin the version the bytes were copied from, so the row matches the object even if a
      // concurrent write moved the file's current version in between.
      const checked = await prepare(client, prepared.sourceVersionId, false);
      if ('undeleted' in checked) return checked;
      copyReferenced = true;
      const fileId = checked.destinationFileId ?? randomUUID();
      if (!checked.destinationFileId)
        await client.query(
          'INSERT INTO files (id,drive_id,path,current_version_id) VALUES ($1,$2,$3,$4)',
          [fileId, driveId, destinationPath, versionId],
        );
      else
        await client.query(
          'UPDATE files SET current_version_id = $1, deleted_at = NULL WHERE id = $2',
          [versionId, fileId],
        );
      await client.query(
        `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id,machine_id,user_id,tags,description)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          versionId,
          fileId,
          driveId,
          objectKey,
          checked.ciphertextSize,
          checked.wrappedKey,
          auth.agentId,
          checked.machine,
          userId,
          checked.tags,
          checked.description,
        ],
      );
      await client.query(
        `INSERT INTO file_events
          (drive_id, file_id, operation, path, version_id, agent_id, machine_id, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          driveId,
          fileId,
          restore ? 'restore' : 'copy',
          destinationPath,
          versionId,
          auth.agentId,
          checked.machine,
          userId,
        ],
      );
      const output = await client.query(
        'SELECT v.*, f.path FROM versions v JOIN files f ON f.id = v.file_id WHERE v.id = $1',
        [versionId],
      );
      return output.rows[0] as Row;
    });
    if ('undeleted' in result) {
      // A concurrent request made this version current while the copy ran; the copy is an orphan.
      await deleteObject(objectKey).catch(() => undefined);
      return response({ version: rowVersion(result.undeleted) });
    }
    return response({ version: rowVersion(result) }, 201);
  } catch (error) {
    if (copiedKey && !(error instanceof TransactionCommitUnknownError && copyReferenced))
      await deleteObject(copiedKey).catch(() => undefined);
    throw error;
  }
}

type RequestMode =
  | { kind: 'bearer' }
  | { kind: 'console'; userId: string | null; reverified: boolean };

export function consoleRouteAllowed(method: string, parts: string[]) {
  if (parts[0] === 'device') {
    if (parts.length === 2) return method === 'GET';
    return (
      parts.length === 3 && method === 'POST' && (parts[2] === 'approve' || parts[2] === 'deny')
    );
  }
  if (parts[0] === 'oauth' && parts.length === 2)
    return (
      (parts[1] === 'request' && method === 'GET') || (parts[1] === 'approve' && method === 'POST')
    );
  if (method === 'GET' && parts.length === 1 && ['deletions', 'audit'].includes(parts[0]!))
    return true;
  if (parts[0] === 'account-key') {
    if (parts.length === 1) return ['GET', 'POST', 'PATCH', 'DELETE'].includes(method);
    if (parts.length === 2 && parts[1] === 'slots') return method === 'GET';
    return parts.length === 2 && parts[1] === 'passkey' && method === 'POST';
  }
  if (method === 'DELETE' && parts.length === 1 && parts[0] === 'account') return true;
  if (method === 'DELETE' && parts.length === 2 && parts[0] === 'drives') return true;
  if (method === 'GET' && parts.length === 1 && parts[0] === 'billing') return true;
  if (method === 'GET' && parts.length === 2 && parts[0] === 'billing' && parts[1] === 'statements')
    return true;
  if (method === 'PATCH' && parts.length === 2 && parts[0] === 'billing' && parts[1] === 'settings')
    return true;
  if (
    method === 'POST' &&
    parts.length === 2 &&
    parts[0] === 'billing' &&
    ['checkout', 'portal'].includes(parts[1]!)
  )
    return true;
  if (
    method === 'GET' &&
    parts.length === 1 &&
    ['session', 'usage', 'whoami', 'drives', 'agents', 'keys'].includes(parts[0]!)
  )
    return true;
  if (method === 'GET' && parts.length === 2 && parts[0] === 'usage' && parts[1] === 'folders')
    return true;
  if (method === 'POST' && parts.length === 1 && ['drives', 'agents', 'keys'].includes(parts[0]!))
    return true;
  if (method === 'DELETE' && parts.length === 2 && parts[0] === 'keys') return true;
  if (method === 'POST' && parts.length === 3 && parts[0] === 'agents' && parts[2] === 'revoke')
    return true;
  if (
    method === 'POST' &&
    parts.length === 4 &&
    parts[0] === 'drives' &&
    parts[2] === 'trace-inbox' &&
    parts[3] === 'challenge'
  )
    return true;
  if (method === 'DELETE' && parts.length === 4 && parts[0] === 'drives' && parts[2] === 'shares')
    return true;
  if (parts.length !== 3 || parts[0] !== 'drives') return false;
  if (method === 'POST' && parts[2] === 'key-backup') return true;
  if ((method === 'POST' || method === 'DELETE') && parts[2] === 'account-key') return true;
  if ((method === 'GET' || method === 'POST') && parts[2] === 'shares') return true;
  if ((method === 'GET' || method === 'POST') && parts[2] === 'trace-inbox') return true;
  if (['GET', 'POST', 'DELETE'].includes(method) && parts[2] === 'webhook-token') return true;
  if (
    method === 'GET' &&
    ['get', 'list', 'versions', 'recent', 'search', 'trash'].includes(parts[2]!)
  )
    return true;
  return method === 'POST' && ['delete', 'restore', 'move', 'rename', 'copy'].includes(parts[2]!);
}

function requireConsoleOrigin(request: Request, url: URL) {
  if (request.method === 'GET') return;
  if (request.headers.get('origin') !== url.origin) {
    throw new ApiError('permission_denied', 'A same-origin request is required.');
  }
}

async function handleRequest(request: Request, mode: RequestMode) {
  const url = new URL(request.url);
  const rawPath = url.pathname;
  const base = mode.kind === 'console' ? '/api/console/' : '/api/v1/';
  const validBase = rawPath.startsWith(base) && !rawPath.includes('//') && !rawPath.endsWith('/');
  const relative = validBase ? rawPath.slice(base.length).split('/') : [];
  const context: RequestContext = {
    action: actionFor(request.method, relative, mode.kind === 'bearer'),
    status: 500,
  };
  let output: Response;
  try {
    if (!secureTransportAllowed(url.protocol, process.env.NODE_ENV)) {
      throw new ApiError('permission_denied', 'HTTPS is required for API requests.');
    }
    if (mode.kind === 'console') {
      if (!mode.userId) throw new ApiError('unauthorized', 'A console session is required.');
      const accountBrowse =
        request.method === 'GET' &&
        relative.length === 1 &&
        ['session', 'drives'].includes(relative[0]!);
      const driveListBrowse =
        request.method === 'GET' &&
        relative.length === 3 &&
        relative[0] === 'drives' &&
        relative[2] === 'list' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
          relative[1] ?? '',
        );
      const driveSelection: ConsoleDriveSelection | undefined = accountBrowse
        ? 'none'
        : driveListBrowse
          ? { driveId: relative[1]! }
          : undefined;
      context.auth = await authenticateConsole(mode.userId, driveSelection);
      requireConsoleOrigin(request, url);
    }
    if (!validBase || url.search.length > MAX_QUERY_LENGTH) {
      throw new ApiError(
        url.search.length > MAX_QUERY_LENGTH ? 'validation_error' : 'not_found',
        url.search.length > MAX_QUERY_LENGTH
          ? 'The query string is too long.'
          : 'Endpoint not found.',
      );
    }
    if (mode.kind === 'bearer') context.auth = await authenticate(request);
    else {
      if (!consoleRouteAllowed(request.method, relative))
        throw new ApiError('not_found', 'Endpoint not found.');
    }
    const auth = context.auth;
    if (!auth) throw new ApiError('internal_error', 'The request actor is unavailable.');
    if (mode.kind === 'console') {
      const deleting = await getPool().query('SELECT deleting_at FROM accounts WHERE id = $1', [
        auth.accountId,
      ]);
      if (
        deleting.rows[0]?.deleting_at &&
        !(request.method === 'GET' && ['deletions', 'audit'].includes(relative[0]!)) &&
        !(request.method === 'DELETE' && relative[0] === 'account')
      ) {
        throw new ApiError('conflict', 'The account is being deleted.');
      }
    }
    if (mode.kind === 'console') await enforceConsoleRateLimit(auth.accountId);
    else await enforceKeyRateLimit(auth.keyId);
    if (quotaControlledActions.has(context.action) && context.action !== 'drive.rename')
      await reserveOperation(context);
    const consoleOutput =
      mode.kind === 'console'
        ? ((await consoleDeviceEndpoint(request, auth.accountId, relative)) ??
          (await consoleOAuthEndpoint(request, auth.accountId, relative, url)) ??
          (await accountKeyEndpoint(request, auth, relative, url, mode.reverified)) ??
          (await consoleEndpoint(request, auth, relative, url, mode.reverified)))
        : undefined;
    const control =
      consoleOutput ?? (await controlPlane(request, auth, relative, mode.kind === 'console'));
    if (control) output = control;
    else if (relative[0] === 'drives' && relative[2] === 'shares' && relative.length === 3) {
      uuid(relative[1], 'drive id');
      output = await shareEndpoint(request, auth, relative[1]!, relative[2]!, url);
    } else if (
      mode.kind === 'bearer' &&
      relative[0] === 'drives' &&
      relative[2] === 'requests' &&
      relative.length === 3
    ) {
      uuid(relative[1], 'drive id');
      output = await fileRequestEndpoint(request, auth, relative[1]!, url);
    } else if (
      mode.kind === 'bearer' &&
      relative[0] === 'drives' &&
      relative[2] === 'requests' &&
      relative.length === 4 &&
      request.method === 'DELETE'
    ) {
      uuid(relative[1], 'drive id');
      if (!REQUEST_ID_PATTERN.test(relative[3]!))
        throw new ApiError('validation_error', 'request id is invalid.');
      output = await revokeFileRequest(auth, relative[1]!, relative[3]!);
    } else if (
      relative[0] === 'drives' &&
      relative.length === 4 &&
      relative[2] === 'trace-inbox' &&
      relative[3] === 'challenge'
    ) {
      if (mode.kind !== 'console') throw new ApiError('not_found', 'Endpoint not found.');
      uuid(relative[1], 'drive id');
      output = await traceInboxChallengeEndpoint(
        request,
        auth,
        relative[1]!,
        mode.kind === 'console' && mode.reverified,
      );
    } else if (
      relative[0] === 'drives' &&
      relative[2] === 'shares' &&
      relative.length === 4 &&
      request.method === 'DELETE'
    ) {
      uuid(relative[1], 'drive id');
      if (!/^[A-Za-z0-9_-]{22}$/u.test(relative[3]!))
        throw new ApiError('validation_error', 'share id is invalid.');
      output = await revokeShare(request, auth, relative[1]!, relative[3]!);
    } else if (
      relative[0] === 'drives' &&
      relative.length === 3 &&
      (relative[2] === 'trace-inbox' || relative[2] === 'webhook-token')
    ) {
      uuid(relative[1], 'drive id');
      output = await traceEndpoint(
        request,
        auth,
        relative[1]!,
        relative[2],
        url,
        mode.kind === 'console',
        mode.kind === 'console' && mode.reverified,
      );
    } else if (relative[0] === 'drives' && relative.length === 3) {
      uuid(relative[1], 'drive id');
      output = await fileEndpoint(request, auth, relative[1]!, relative[2]!, url, context);
    } else {
      throw new ApiError('not_found', 'Endpoint not found.');
    }
    context.status = output.status;
  } catch (error) {
    const mapped = error instanceof ApiError ? error : errorFromDatabase(error);
    output = responseForError(mapped);
    context.status = errorStatus(mapped);
    context.errorCode = mapped.code;
  }
  try {
    // Unauthenticated failures that never reserved a metering row must not write
    // one audit_events row per request; they get a safe structured log instead.
    // A reserved pending row (context.auditId) is always finalized, and every
    // authenticated outcome — including rate-limit rejections — keeps its row.
    if (context.auth || context.auditId) await audit(context);
    else logUnaudited(context);
  } catch {
    return responseForError(
      new ApiError('internal_error', 'The audit record could not be written.'),
    );
  }
  return output;
}

export function handleApiRequest(request: Request) {
  return handleRequest(request, { kind: 'bearer' });
}

// `reverified` is true only when Clerk reports a recent strict reverification for this session
// (see consoleReverified in src/console/auth.ts). Callers must pass it; it defaults to false.
export function handleConsoleApiRequest(
  request: Request,
  userId: string | null,
  reverified = false,
) {
  return handleRequest(request, { kind: 'console', userId, reverified });
}

const shareIdPattern = /^[A-Za-z0-9_-]{22}$/u;

export async function handlePublicShareRequest(shareId: string, metadataOnly = false) {
  const context: RequestContext = { action: 'share.access', status: 500 };
  let auditEligible = false;
  let output: Response;
  try {
    if (!shareIdPattern.test(shareId))
      throw new ApiError('not_found', 'This share link does not exist.');
    const result = await getPool().query(
      `SELECT s.id, s.account_id, s.expires_at, s.revoked_at,
              f.path, f.deleted_at, v.object_key, v.ciphertext_size, now() AS db_now
         FROM shares s
         JOIN files f ON f.id = s.file_id
         JOIN versions v ON v.id = s.version_id AND v.file_id = f.id
         JOIN drives d ON d.id = s.drive_id AND d.deleting_at IS NULL
         JOIN accounts a ON a.id = s.account_id AND a.deleting_at IS NULL
        WHERE s.id = $1`,
      [shareId],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) throw new ApiError('not_found', 'This share link does not exist.');
    context.accountId = row.account_id as string;
    if (row.revoked_at) throw new ApiError('share_revoked', 'This share link has been revoked.');
    if (new Date(row.expires_at).getTime() <= new Date(row.db_now).getTime())
      throw new ApiError('share_expired', 'This share link has expired.');
    if (row.deleted_at)
      throw new ApiError('share_unavailable', 'This file is no longer available.');
    // Record attempts against an active share, including operation-budget failures. Unknown,
    // revoked, expired, unavailable and rate-limited links must not create unbounded
    // per-request audit rows.
    auditEligible = true;
    await reserveOperation(context);
    if (metadataOnly) {
      output = response({
        name: String(row.path).slice(String(row.path).lastIndexOf('/') + 1),
        ciphertextSize: Number(row.ciphertext_size),
        expiresAt: row.expires_at,
      });
    } else {
      const remainingSeconds = Math.floor(
        (new Date(row.expires_at).getTime() - new Date(row.db_now).getTime()) / 1000,
      );
      if (remainingSeconds < 1)
        throw new ApiError('share_expired', 'This share link is too close to expiry to download.');
      const downloadUrl = await authorizeDownload(
        String(row.account_id),
        BigInt(row.ciphertext_size),
        () => presignedDownload(String(row.object_key), Math.min(60, remainingSeconds)),
      );
      output = response({
        name: String(row.path).slice(String(row.path).lastIndexOf('/') + 1),
        ciphertextSize: Number(row.ciphertext_size),
        expiresAt: row.expires_at,
        downloadUrl,
      });
    }
    context.status = output.status;
  } catch (error) {
    const mapped = error instanceof ApiError ? error : errorFromDatabase(error);
    if (mapped.code === 'rate_limited' && !context.auditId) auditEligible = false;
    output = responseForError(mapped);
    context.status = mapped.status;
    context.errorCode = mapped.code;
  }
  if (auditEligible) {
    try {
      await audit(context);
    } catch {
      return responseForError(
        new ApiError('internal_error', 'The audit record could not be written.'),
      );
    }
  }
  return output;
}

// ---- Public file request endpoints: /api/requests/:id[/uploads[/:uploadId]] ----

const REQUEST_UPLOAD_TTL_SECONDS = 600;
const REQUEST_COMMIT_LEASE_SECONDS = 120;
const REQUEST_METADATA_PER_MINUTE = 120;
const FILE_REQUEST_AGENT = 'file-request';
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const VERSION_ID_AT_END = /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

/** Loads a request that accepts uploads, or throws the error the sender sees. */
async function activeFileRequest(
  client: PoolClient | ReturnType<typeof getPool>,
  id: string,
  options: { lock?: boolean; capacity?: boolean } = {},
) {
  const result = await client.query(
    `SELECT r.*, now() AS db_now,
            i.key_id AS current_key_id, i.public_key AS current_public_key,
            i.wrapped_private_key AS current_wrapped_key
       FROM file_requests r
       JOIN drives d ON d.id = r.drive_id AND d.deleting_at IS NULL
       JOIN accounts a ON a.id = r.account_id AND a.deleting_at IS NULL
       LEFT JOIN drive_trace_inboxes i ON i.drive_id = r.drive_id
      WHERE r.id = $1${options.lock ? ' FOR UPDATE OF r' : ''}`,
    [id],
  );
  const row = result.rows[0] as Row | undefined;
  if (!row) throw new ApiError('not_found', 'This file request link does not exist.');
  const status = fileRequestStatus(row);
  if (status === 'revoked')
    throw new ApiError('request_revoked', 'This file request link has been turned off.');
  if (status === 'expired')
    throw new ApiError('request_expired', 'This file request link has expired.');
  // The link works only while the drive's inbox is the exact record the owner verified.
  if (status === 'unavailable')
    throw new ApiError('request_revoked', 'This file request link no longer works.');
  if (status === 'full' && options.capacity !== false)
    throw new ApiError('request_limit', 'This link has received all the files it accepts.');
  return row;
}

/** The owner's plan, usage and quota are not the sender's business. */
function publicFileRequestError(error: ApiError) {
  if (error.code === 'payment_required' || error.code === 'quota_exceeded')
    return new ApiError(error.code, "This link can't accept files right now.");
  return error;
}

/** Per-link limit on metadata reads, which cost the owner no operation and leave no audit row. */
async function enforceRequestMetadataLimit(id: string) {
  const result = await getPool().query<{ requests: number; retry_after: number }>(
    `INSERT INTO partner_rate_limits (partner, window_start, requests)
       VALUES ($1, date_trunc('minute',now()), 1)
     ON CONFLICT (partner) DO UPDATE SET
       window_start = GREATEST(partner_rate_limits.window_start, date_trunc('minute',now())),
       requests = CASE WHEN partner_rate_limits.window_start >= date_trunc('minute',now())
         THEN LEAST(partner_rate_limits.requests + 1,10001) ELSE 1 END
     RETURNING requests, GREATEST(1,CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int AS retry_after`,
    [`request:${id}`],
  );
  if (result.rows[0]!.requests > REQUEST_METADATA_PER_MINUTE)
    throw new ApiError('rate_limited', 'This link is busy. Wait a minute and try again.', 429, {
      retryAfter: result.rows[0]!.retry_after,
    });
}

/**
 * Same audit and rate-limit rules as share links for the requests that can store data: only
 * valid, active links are audited, and each such request reserves one owner operation. A
 * metadata read (`billable: false`) uses a per-link limit instead and writes no audit row.
 */
async function publicFileRequest(
  id: string,
  options: { billable: boolean; capacity?: boolean },
  work: (row: Row) => Promise<Response>,
) {
  const context: RequestContext = { action: 'request.access', status: 500 };
  let auditEligible = false;
  let output: Response;
  try {
    if (!REQUEST_ID_PATTERN.test(id))
      throw new ApiError('not_found', 'This file request link does not exist.');
    const row = await activeFileRequest(getPool(), id, { capacity: options.capacity ?? true });
    context.accountId = row.account_id as string;
    if (options.billable) {
      auditEligible = true;
      await reserveOperation(context);
    } else await enforceRequestMetadataLimit(id);
    output = await work(row);
    context.status = output.status;
  } catch (error) {
    const mapped = publicFileRequestError(
      error instanceof ApiError ? error : errorFromDatabase(error),
    );
    if (mapped.code === 'rate_limited' && !context.auditId) auditEligible = false;
    output = responseForError(mapped);
    context.status = mapped.status;
    context.errorCode = mapped.code;
  }
  if (auditEligible) {
    try {
      await audit(context);
    } catch {
      return responseForError(
        new ApiError('internal_error', 'The audit record could not be written.'),
      );
    }
  }
  return output;
}

export function handlePublicFileRequest(id: string) {
  return publicFileRequest(id, { billable: false }, async (row) =>
    response({
      driveId: row.drive_id,
      keyId: row.inbox_key_id,
      publicKey: row.current_public_key,
      expiresAt: row.expires_at,
      maxFileBytes: Number(row.max_file_bytes),
      filesRemaining: row.max_files - row.files_received,
      bytesRemaining: Number(row.max_total_bytes) - Number(row.bytes_received),
    }),
  );
}

/** A canonical envelope v2 (183 characters, version 2, uncompressed ephemeral point). */
function requestEnvelope(value: unknown) {
  const invalid = () => new ApiError('validation_error', 'wrappedKey must be an inbox envelope.');
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{183}$/u.test(value)) throw invalid();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 137 || bytes.toString('base64url') !== value) throw invalid();
  if (bytes[0] !== 2 || bytes[1] !== 4) throw invalid();
  return value;
}

/**
 * The final path, chosen at commit under the drive lock: the preferred `<folder>/<name>`, or
 * `<folder>/<stem>-<6 hex><ext>` when anything already uses it. Never returned to the sender.
 */
async function freeRequestPath(client: PoolClient, driveId: string, preferred: string) {
  const taken = await client.query(
    `SELECT 1 FROM files WHERE drive_id = $1 AND (path = $2 OR path LIKE $3 ESCAPE '\\')
     UNION ALL SELECT 1 FROM drive_directories
      WHERE drive_id = $1 AND (path = $2 OR path LIKE $3 ESCAPE '\\')
     LIMIT 1`,
    [driveId, preferred, `${escapeLikeLiteral(preferred)}/%`],
  );
  if (!taken.rowCount) return preferred;
  const slash = preferred.lastIndexOf('/');
  const name = preferred.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  return `${preferred.slice(0, slash)}/${stem}-${randomBytes(3).toString('hex')}${ext}`;
}

export function handlePublicFileRequestUpload(id: string, request: Request) {
  return publicFileRequest(id, { billable: true }, async (row) => {
    const body = await jsonBody(request);
    onlyFields(body, ['name', 'ciphertextSize', 'wrappedKey']);
    if (typeof body.name !== 'string' || body.name.length === 0 || body.name.length > 1024)
      throw new ApiError('validation_error', 'name must be a file name.');
    const preferred = canonicalPath(`${row.folder}/${sanitizeRequestFileName(body.name)}`, 'name');
    const ciphertextSize = boundedSize(body.ciphertextSize, 'ciphertextSize');
    let plainBytes: number;
    try {
      plainBytes = plaintextSize(ciphertextSize);
    } catch {
      throw new ApiError('validation_error', 'ciphertextSize is not a valid encrypted size.');
    }
    if (plainBytes > Number(row.max_file_bytes))
      throw new ApiError(
        'request_limit',
        `This file is larger than the ${formatMetered(Number(row.max_file_bytes))} this link accepts.`,
      );
    const wrappedKey = requestEnvelope(body.wrappedKey);
    const uploadId = randomUUID();
    const stagingKey = `staging/${row.account_id}/${row.drive_id}/${uploadId}`;
    const created = await withTransaction(async (client) => {
      await lockBillingAccount(client, row.account_id);
      const locked = await activeFileRequest(client, id, { lock: true });
      const drive = await client.query(
        'SELECT quota_bytes FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
        [locked.drive_id, locked.account_id],
      );
      if (!drive.rows[0]) throw new ApiError('not_found', 'This file request link does not exist.');
      // Slots keep their reservation until cleanup removes them, expired or not.
      const pending = await client.query<{ files: number; bytes: string }>(
        `SELECT count(*)::int AS files, COALESCE(sum(ciphertext_size),0)::text AS bytes
           FROM file_request_uploads
          WHERE request_id = $1 AND committed_version_id IS NULL`,
        [id],
      );
      const { files, bytes } = pending.rows[0]!;
      if (
        locked.files_received + files + 1 > locked.max_files ||
        Number(locked.bytes_received) + Number(bytes) + ciphertextSize >
          Number(locked.max_total_bytes)
      )
        throw new ApiError(
          'request_limit',
          files > 0
            ? 'This link is full while other uploads finish. Try again in a few minutes.'
            : 'This file would go over what this link accepts.',
        );
      await enforceWriteBudget(client, locked.account_id, {
        bytes: BigInt(ciphertextSize),
        reserveOnly: true,
      });
      await checkDriveQuotaWithReservations(
        client,
        locked.drive_id,
        ciphertextSize,
        BigInt(drive.rows[0].quota_bytes),
      );
      const inserted = await client.query(
        `INSERT INTO file_request_uploads
           (id, request_id, path, staging_key, ciphertext_size, wrapped_key, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 * interval '1 second'))
         RETURNING expires_at`,
        [
          uploadId,
          id,
          preferred,
          stagingKey,
          ciphertextSize,
          wrappedKey,
          REQUEST_UPLOAD_TTL_SECONDS,
        ],
      );
      return inserted.rows[0] as Row;
    });
    try {
      // The URL expires with the slot. Until then it can only (re)write this one staging key at
      // exactly ciphertextSize bytes, which the slot already reserves.
      const uploadUrl = await presignedUpload(stagingKey, ciphertextSize);
      return response({ uploadId, uploadUrl, expiresAt: created.expires_at }, 201);
    } catch (error) {
      await getPool().query('DELETE FROM file_request_uploads WHERE id = $1', [uploadId]);
      throw error;
    }
  });
}

export function handlePublicFileRequestCommit(id: string, uploadId: string) {
  // A retry of a commit that already succeeded must still answer, even if it filled the link.
  return publicFileRequest(id, { billable: true, capacity: false }, async (row) => {
    const missing = () =>
      new ApiError('not_found', 'This upload was not found. Send the file again.');
    const late = () => new ApiError('conflict', 'This upload took too long. Send the file again.');
    if (!UPLOAD_ID.test(uploadId)) throw missing();
    const done = () => response({ ok: true });
    // Claim the slot before any copy, so concurrent commits never copy the object twice. The
    // destination key is recorded first, so an interrupted copy is found and removed by cleanup,
    // and a retry after the lease lapses reuses the same key.
    const candidateKey = `objects/${row.account_id}/${row.drive_id}/${randomUUID()}`;
    const claimed = await getPool().query(
      `UPDATE file_request_uploads
          SET commit_lease_until = clock_timestamp() + ($3 * interval '1 second'),
              commit_object_key = COALESCE(commit_object_key, $4)
        WHERE id = $1 AND request_id = $2 AND committed_version_id IS NULL
          AND expires_at > now() AND cleanup_lease_until IS NULL
          AND (commit_lease_until IS NULL OR commit_lease_until < clock_timestamp())
        RETURNING staging_key, ciphertext_size, commit_object_key`,
      [uploadId, id, REQUEST_COMMIT_LEASE_SECONDS, candidateKey],
    );
    const upload = claimed.rows[0] as Row | undefined;
    if (!upload) {
      const found = await getPool().query(
        'SELECT committed_version_id, expires_at FROM file_request_uploads WHERE id = $1 AND request_id = $2',
        [uploadId, id],
      );
      const current = found.rows[0] as Row | undefined;
      if (!current) throw missing();
      if (current.committed_version_id) return done();
      if (new Date(current.expires_at).getTime() <= Date.now()) throw late();
      throw new ApiError('conflict', 'This file is still being saved. Check again in a moment.');
    }
    const finalKey = String(upload.commit_object_key);
    const versionId = VERSION_ID_AT_END.exec(finalKey)?.[1];
    if (!finalKey.startsWith(`objects/${row.account_id}/${row.drive_id}/`) || !versionId)
      throw new Error('Unexpected commit object key.');
    const release = () =>
      getPool()
        .query(
          `UPDATE file_request_uploads SET commit_lease_until = NULL
            WHERE id = $1 AND committed_version_id IS NULL`,
          [uploadId],
        )
        .catch(() => undefined);
    try {
      const staging = await objectInfo(upload.staging_key).catch(() => null);
      if (!staging || staging.size !== Number(upload.ciphertext_size) || !staging.etag)
        throw new ApiError('conflict', 'The file did not finish uploading. Send it again.');
      await copyObject(upload.staging_key, finalKey, staging.etag);
      const result = await withTransaction(async (client) => {
        await lockBillingAccount(client, row.account_id);
        const locked = await activeFileRequest(client, id, { lock: true, capacity: false });
        const drive = await client.query(
          'SELECT quota_bytes FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
          [locked.drive_id, locked.account_id],
        );
        if (!drive.rows[0])
          throw new ApiError('not_found', 'This file request link does not exist.');
        const lockedUpload = (
          await client.query(
            'SELECT * FROM file_request_uploads WHERE id = $1 AND request_id = $2 FOR UPDATE',
            [uploadId, id],
          )
        ).rows[0] as Row | undefined;
        if (!lockedUpload) throw missing();
        if (lockedUpload.committed_version_id) return 'already';
        if (lockedUpload.commit_object_key !== finalKey) throw late();
        if (new Date(lockedUpload.expires_at).getTime() < Date.now()) throw late();
        const size = Number(lockedUpload.ciphertext_size);
        if (
          locked.files_received + 1 > locked.max_files ||
          Number(locked.bytes_received) + size > Number(locked.max_total_bytes)
        )
          throw new ApiError('request_limit', 'This file would go over what this link accepts.');
        await enforceWriteBudget(client, locked.account_id, {
          bytes: BigInt(size),
          excludeRequestUploadId: uploadId,
        });
        const path = await freeRequestPath(client, locked.drive_id, lockedUpload.path);
        // Create-only: never overwrites or restores an owner file, or nests under one.
        const mode: PutMode = { allowTrashedCreate: true, baseVersionId: null };
        const file = await putConflict(client, locked.drive_id, path, mode);
        await checkDriveQuota(client, locked.drive_id, size, Number(drive.rows[0].quota_bytes));
        const agent = await client.query(
          `INSERT INTO agents (account_id, name) VALUES ($1, $2)
           ON CONFLICT (account_id, name) DO UPDATE SET name = EXCLUDED.name
           RETURNING id`,
          [locked.account_id, FILE_REQUEST_AGENT],
        );
        await commitPut(client, {
          accountId: locked.account_id,
          driveId: locked.drive_id,
          path,
          objectKey: finalKey,
          ciphertextSize: size,
          wrappedKey: lockedUpload.wrapped_key,
          agentId: agent.rows[0].id,
          machineId: null,
          userId: null,
          tags: [FILE_REQUEST_AGENT],
          description: null,
          mode,
          versionId,
          prechecked: { file },
        });
        await client.query(
          `UPDATE file_requests
              SET files_received = files_received + 1, bytes_received = bytes_received + $2
            WHERE id = $1`,
          [id, size],
        );
        await client.query(
          `UPDATE file_request_uploads
              SET committed_version_id = $1, path = $2, commit_lease_until = NULL
            WHERE id = $3`,
          [versionId, path, uploadId],
        );
        return 'committed';
      });
      // The presigned URL may still recreate the staging object; the cleanup worker removes it
      // again when the slot expires.
      await deleteObject(upload.staging_key).catch(() => undefined);
      return result === 'already' ? done() : response({ ok: true }, 201);
    } catch (error) {
      // The copy at finalKey stays recorded on the row: a retry reuses it, and cleanup deletes it
      // after the slot expires unless a version references it.
      if (!(error instanceof TransactionCommitUnknownError)) await release();
      if (error instanceof ApiError && error.details.state)
        throw new ApiError(
          'conflict',
          'A file with this name arrived at the same time. Send it again.',
        );
      throw error;
    }
  });
}
