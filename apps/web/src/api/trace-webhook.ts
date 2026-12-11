import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { encodeBase64Url } from '../../../../packages/agent-drive/src/crypto.ts';
import { encryptedSize, seal } from '../../../../packages/agent-drive/src/crypto-format.ts';
import { sealFileKeyToInbox } from '../../../../packages/agent-drive/src/trace-inbox.ts';
import { tracePath, traceTags } from '../../../../packages/agent-drive/src/trace-path.ts';
import { enforceOperationBudget, enforceWriteBudget, lockBillingAccount } from '../billing/ledger';
import { getPool, TransactionCommitUnknownError, withTransaction } from '../db/client';
import { ApiError } from './errors';
import { deleteObject, putObject } from './storage';
import { secureTransportAllowed } from './validation';
import { checkDriveQuota, commitPut, putConflict } from './versions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const AGENT = 'openrouter';

const json = (body: Record<string, unknown>, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

type Attr = { key?: unknown; value?: { stringValue?: unknown } };
type Span = { startTimeUnixNano?: unknown; attributes?: Attr[] };

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

function spansOf(body: unknown): Span[] {
  const out: Span[] = [];
  for (const rs of list(obj(body).resourceSpans))
    for (const ss of list(obj(rs).scopeSpans))
      for (const span of list(obj(ss).spans)) if (span && typeof span === 'object') out.push(span);
  return out;
}

function modelOf(span: Span | undefined) {
  const attrs = list(span?.attributes) as Attr[];
  const value = attrs.find((a) => a?.key === 'gen_ai.request.model')?.value?.stringValue;
  return typeof value === 'string' && value ? value : 'unknown';
}

function earliestStart(spans: Span[]) {
  let best: bigint | null = null;
  for (const span of spans) {
    const raw = span.startTimeUnixNano;
    if (typeof raw !== 'string' || !/^[0-9]+$/u.test(raw)) continue;
    const n = BigInt(raw);
    if (n > 0n && (best === null || n < best)) best = n;
  }
  if (best === null) return null;
  const date = new Date(Number(best / 1_000_000n));
  return Number.isNaN(date.getTime()) ? null : date;
}

async function auditWebhook(client: PoolClient, accountId: string, agentId: string) {
  await client.query(
    `INSERT INTO audit_events
      (api_key_id, account_id, agent_id, user_id, action, outcome, error_code, http_status)
     VALUES (NULL, $1, $2, NULL, 'webhook.trace.ingest', 'success', NULL, 201)`,
    [accountId, agentId],
  );
}

/** sha256 of the exact stored inbox record fields; binds a webhook token to one immutable record. */
export function inboxRecordDigest(keyId: string, publicKey: string, wrappedPrivateKey: string) {
  return createHash('sha256').update(`${keyId}:${publicKey}:${wrappedPrivateKey}`).digest('hex');
}

async function authenticate(driveId: string, headers: Headers) {
  const header = headers.get('authorization');
  if (!header?.startsWith('Bearer ') || header.length <= 7)
    throw new ApiError('unauthorized', 'A bearer token is required.');
  const hash = createHash('sha256').update(header.slice(7)).digest('hex');
  const result = await getPool().query(
    `SELECT t.token_hash, t.agent_id, t.account_id, t.drive_id,
            t.inbox_key_id, t.inbox_record_hash,
            i.key_id AS bound_key_id, i.public_key AS bound_public_key,
            i.wrapped_private_key AS bound_wrapped_key
       FROM drive_webhook_tokens t
       JOIN drives d ON d.id = t.drive_id
       JOIN accounts a ON a.id = d.account_id
       LEFT JOIN drive_trace_inboxes i ON i.drive_id = t.drive_id
      WHERE t.drive_id = $1 AND t.token_hash = $2 AND t.revoked_at IS NULL
        AND d.deleting_at IS NULL AND a.deleting_at IS NULL`,
    [driveId, hash],
  );
  const row = result.rows[0] as
    | {
        token_hash: string;
        agent_id: string;
        account_id: string;
        drive_id: string;
        inbox_key_id: string | null;
        inbox_record_hash: string | null;
        bound_key_id: string | null;
        bound_public_key: string | null;
        bound_wrapped_key: string | null;
      }
    | undefined;
  const stored = row ? Buffer.from(row.token_hash, 'hex') : null;
  const given = Buffer.from(hash, 'hex');
  if (!row || !stored || stored.length !== given.length || !timingSafeEqual(stored, given))
    throw new ApiError('unauthorized', 'The webhook token is not valid.');
  // A bound token is valid only while the exact inbox record it was issued for is still the
  // drive's record. Tokens issued before the binding existed (NULL) keep drive-scoped behavior.
  if (row.inbox_key_id !== null || row.inbox_record_hash !== null) {
    const intact =
      row.inbox_key_id !== null &&
      row.inbox_record_hash !== null &&
      row.bound_key_id !== null &&
      row.bound_public_key !== null &&
      row.bound_wrapped_key !== null &&
      row.bound_key_id === row.inbox_key_id &&
      inboxRecordDigest(row.bound_key_id, row.bound_public_key, row.bound_wrapped_key) ===
        row.inbox_record_hash;
    if (!intact)
      throw new ApiError(
        'conflict',
        'The trace inbox changed. Create a new webhook token in the console.',
      );
  }
  return row;
}

export type WebhookAuth = Awaited<ReturnType<typeof authenticate>>;

/**
 * Per-token+drive burst guard, enforced after authorization and before the
 * request body is read or buffered. The partner_rate_limits key is a hash of the
 * token's stored hash and canonical drive id — never the raw credential. The
 * window is fixed at one minute anchored at the first request (no minute-
 * boundary burst). Expired buckets for dead keys are reclaimed by the bounded
 * cron cleanup (cleanupPartnerRateLimits), never by a table scan on this hot
 * path; an expired bucket for a returning key is reset by the upsert below.
 */
export async function enforceOpenRouterBurstLimit(input: { driveId: string; auth: WebhookAuth }) {
  const raw = process.env.OPENROUTER_WEBHOOK_REQUESTS_PER_MINUTE ?? '120';
  if (!/^\d{1,5}$/u.test(raw) || Number(raw) < 1 || Number(raw) > 10000)
    throw new ApiError('internal_error', 'The webhook rate limit is not configured correctly.');
  const partner = `webhook:${createHash('sha256')
    .update(`${input.auth.token_hash}:${input.auth.drive_id}`)
    .digest('hex')}`;
  const { rows } = await getPool().query<{ requests: number; retry_after: number }>(
    `INSERT INTO partner_rate_limits (partner, window_start, requests)
       VALUES ($1, now(), 1)
     ON CONFLICT (partner) DO UPDATE SET
       window_start = CASE
         WHEN partner_rate_limits.window_start <= now() - interval '1 minute' THEN now()
         ELSE partner_rate_limits.window_start END,
       requests = CASE
         WHEN partner_rate_limits.window_start <= now() - interval '1 minute' THEN 1
         ELSE LEAST(partner_rate_limits.requests + 1,10001) END
     RETURNING requests,
       GREATEST(1,CEIL(EXTRACT(EPOCH FROM (window_start + interval '1 minute' - now()))))::int AS retry_after`,
    [partner],
  );
  if (rows[0]!.requests > Number(raw))
    throw new ApiError(
      'rate_limited',
      'This webhook has reached its request limit. Retry shortly.',
      429,
      { retryAfter: rows[0]!.retry_after },
    );
}

/** HTTPS, drive id and token checks. The route runs this before it reads the body. */
export async function authorizeOpenRouterWebhook(input: {
  url: URL;
  headers: Headers;
  driveId: string;
}): Promise<WebhookAuth> {
  if (!secureTransportAllowed(input.url.protocol, process.env.NODE_ENV))
    throw new ApiError('permission_denied', 'HTTPS is required.');
  if (!UUID.test(input.driveId))
    throw new ApiError('validation_error', 'The drive id is not valid.');
  return authenticate(input.driveId, input.headers);
}

/** Stores one OpenRouter OTLP trace, encrypted to the drive's trace-inbox key. */
export async function ingestOpenRouterTrace(input: {
  url: URL;
  headers: Headers;
  bytes: Uint8Array;
  driveId: string;
  auth?: WebhookAuth;
}): Promise<Response> {
  const { bytes } = input;
  const token = input.auth ?? (await authorizeOpenRouterWebhook(input));
  const driveId = token.drive_id; // canonical lowercase id from the database
  if (input.headers.has('x-test-connection')) return json({ ok: true });

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return json({ ok: true, stored: 0 });
  }
  const spans = spansOf(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !spans.length)
    return json({ ok: true, stored: 0 });

  const model = modelOf(spans[0]);
  const path = tracePath({
    agent: AGENT,
    model,
    at: earliestStart(spans),
    suffix: createHash('sha256').update(bytes).digest('hex').slice(0, 32),
  });
  const tags = traceTags(AGENT, model);
  const jsonBytes = new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      agent: AGENT,
      provider: 'openrouter',
      receivedAt: new Date().toISOString(),
      otlp: parsed,
    }),
  );
  const ciphertextSize = encryptedSize(jsonBytes.length);

  // Pre-read drive/inbox/quota and encrypt/upload outside the account lock so S3 network I/O never
  // stalls concurrent account operations, while still rejecting duplicates, missing drives, and
  // over-quota deliveries before touching object storage. All invariants are re-verified under
  // locks inside the commit transaction below.
  const preDrive = await getPool().query(
    'SELECT id FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL',
    [driveId, token.account_id],
  );
  if (!preDrive.rowCount) throw new ApiError('not_found', 'Drive not found.');
  const existing = await getPool().query<{ deleted_at: string | null }>(
    'SELECT deleted_at FROM files WHERE drive_id = $1 AND path = $2',
    [driveId, path],
  );
  if (existing.rows[0] && existing.rows[0].deleted_at === null) {
    return json({ ok: true, stored: 0, duplicate: true });
  }
  const preInbox = await getPool().query<{
    key_id: string;
    public_key: string;
    wrapped_private_key: string;
  }>(
    'SELECT key_id, public_key, wrapped_private_key FROM drive_trace_inboxes WHERE drive_id = $1',
    [driveId],
  );
  if (!preInbox.rowCount) throw new ApiError('conflict', 'The drive has no trace inbox.');
  const preRecord = preInbox.rows[0]!;
  if (token.inbox_key_id !== null || token.inbox_record_hash !== null) {
    if (
      token.inbox_key_id === null ||
      token.inbox_record_hash === null ||
      token.inbox_key_id !== preRecord.key_id ||
      token.inbox_record_hash !==
        inboxRecordDigest(preRecord.key_id, preRecord.public_key, preRecord.wrapped_private_key)
    )
      throw new ApiError(
        'conflict',
        'The trace inbox changed. Create a new webhook token in the console.',
      );
  }
  await checkDriveQuota(getPool(), driveId, ciphertextSize);

  const fileKey = randomBytes(32);
  let ciphertext: Uint8Array;
  let wrappedKey: string;
  try {
    ciphertext = await seal(jsonBytes, fileKey, randomBytes(8));
    wrappedKey = await sealFileKeyToInbox(encodeBase64Url(fileKey), {
      driveId,
      keyId: preRecord.key_id,
      publicKey: preRecord.public_key,
    });
  } finally {
    fileKey.fill(0);
  }
  if (ciphertext.length !== ciphertextSize) throw new Error('Unexpected ciphertext size.');

  const versionId = randomUUID();
  const stagedObjectKey = `objects/${token.account_id}/${driveId}/${versionId}`;
  let objectKey: string | null = null;
  try {
    objectKey = stagedObjectKey;
    await putObject(stagedObjectKey, ciphertext);
    return await withTransaction(async (client) => {
      await lockBillingAccount(client, token.account_id);
      const drive = await client.query(
        'SELECT id FROM drives WHERE id = $1 AND account_id = $2 AND deleting_at IS NULL FOR UPDATE',
        [driveId, token.account_id],
      );
      if (!drive.rowCount) throw new ApiError('not_found', 'Drive not found.');
      const activeToken = await client.query(
        'SELECT 1 FROM drive_webhook_tokens WHERE drive_id = $1 AND token_hash = $2 AND revoked_at IS NULL',
        [driveId, token.token_hash],
      );
      if (!activeToken.rowCount)
        throw new ApiError('unauthorized', 'The webhook token is not valid.');
      const conflictFile = await putConflict(client, driveId, path, 'create');
      const inbox = await client.query(
        'SELECT key_id, public_key, wrapped_private_key FROM drive_trace_inboxes WHERE drive_id = $1 FOR SHARE',
        [driveId],
      );
      if (!inbox.rowCount) throw new ApiError('conflict', 'The drive has no trace inbox.');
      const record = inbox.rows[0] as {
        key_id: string;
        public_key: string;
        wrapped_private_key: string;
      };
      if (
        record.key_id !== preRecord.key_id ||
        record.public_key !== preRecord.public_key ||
        record.wrapped_private_key !== preRecord.wrapped_private_key
      ) {
        throw new ApiError(
          'conflict',
          'The trace inbox changed while storing the trace. Retry the delivery.',
        );
      }
      if (token.inbox_key_id !== null || token.inbox_record_hash !== null) {
        if (
          token.inbox_key_id === null ||
          token.inbox_record_hash === null ||
          token.inbox_key_id !== record.key_id ||
          token.inbox_record_hash !==
            inboxRecordDigest(record.key_id, record.public_key, record.wrapped_private_key)
        )
          throw new ApiError(
            'conflict',
            'The trace inbox changed. Create a new webhook token in the console.',
          );
      }
      await enforceOperationBudget(client, token.account_id);
      await enforceWriteBudget(client, token.account_id, { bytes: BigInt(ciphertextSize) });
      await checkDriveQuota(client, driveId, ciphertextSize);

      await commitPut(client, {
        accountId: token.account_id,
        driveId,
        path,
        objectKey: stagedObjectKey,
        ciphertextSize,
        wrappedKey,
        agentId: token.agent_id,
        machineId: null,
        userId: null,
        tags,
        description: null,
        mode: 'create',
        versionId,
        // putConflict and checkDriveQuota already ran under this transaction's locks above.
        prechecked: { file: conflictFile },
      });
      await auditWebhook(client, token.account_id, token.agent_id);
      return json({ ok: true, stored: 1, path }, 201);
    });
  } catch (error) {
    if (objectKey && !(error instanceof TransactionCommitUnknownError))
      await removeOrphan(objectKey);
    if (error instanceof ApiError && error.details.state === 'exists')
      return json({ ok: true, stored: 0, duplicate: true });
    console.error(
      'trace webhook failed',
      error instanceof ApiError ? error.code : 'internal_error',
    );
    throw error;
  }
}

/** Deletes an uploaded object unless a version row points at it (the commit may have succeeded). */
async function removeOrphan(objectKey: string) {
  try {
    const committed = await getPool().query('SELECT 1 FROM versions WHERE object_key = $1', [
      objectKey,
    ]);
    if (committed.rowCount) return;
    await deleteObject(objectKey);
  } catch {
    console.error(JSON.stringify({ event: 'trace_webhook_orphan_cleanup_failed', objectKey }));
  }
}
