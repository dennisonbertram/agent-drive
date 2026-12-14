import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleApiRequest } from './handler';
import { abortMultipartUploads, presignedDownload } from './storage';
import { cleanupExpiredUploads } from './upload-cleanup';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const root = 'http://agent-drive.test/api/v1';
const accountIds: string[] = [];
let accountId = '';
let driveId = '';
let token = '';
let otherDriveId = '';
let otherWriterToken = '';

const MiB = 1024 * 1024;
const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const key = () => `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function post(
  operation: string,
  body: unknown,
  as: { token?: string; driveId?: string } = {},
) {
  return handleApiRequest(
    new Request(`${root}/drives/${as.driveId ?? driveId}/${operation}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${as.token ?? token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}

// The integration fixture intentionally inspects JSON responses without modeling every route payload.
async function json(response: Response) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await response.json()) as Record<string, any>;
}

async function intent(path: string, ciphertextSize: number) {
  const response = await post('put', { path, ciphertextSize, wrappedKey: 'wrapped' });
  expect(response.status).toBe(201);
  return (await json(response)).intentId as string;
}

async function putPart(intentId: string, partNumber: number, uploadId?: string) {
  const response = await post('put-part', {
    intentId,
    partNumber,
    ...(uploadId ? { uploadId } : {}),
  });
  return { status: response.status, body: await json(response) };
}

async function sendPart(uploadUrl: string, bytes: Uint8Array) {
  const response = await fetch(uploadUrl, {
    method: 'PUT',
    body: bytes as Uint8Array<ArrayBuffer>,
  });
  expect(response.status).toBe(200);
  return response.headers.get('etag')!;
}

async function expiresAt(intentId: string) {
  const row = await pool.query<{ expires_at: Date; created_at: Date }>(
    'SELECT expires_at, created_at FROM upload_intents WHERE id = $1',
    [intentId],
  );
  return row.rows[0]!;
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  accountId = (
    await pool.query('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
      `multipart-${randomUUID()}`,
    ])
  ).rows[0].id as string;
  accountIds.push(accountId);
  const agentId = (
    await pool.query('INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id', [
      accountId,
      'multipart-agent',
    ])
  ).rows[0].id as string;
  driveId = (
    await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
      accountId,
      'multipart-drive',
    ])
  ).rows[0].id as string;
  otherDriveId = (
    await pool.query('INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id', [
      accountId,
      'multipart-other-drive',
    ])
  ).rows[0].id as string;
  token = key();
  otherWriterToken = key();
  for (const [label, value] of [
    ['multipart', token],
    ['multipart-second-writer', otherWriterToken],
  ] as const)
    await pool.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,$3,$4,$5::uuid[],$6::text[])`,
      [accountId, agentId, label, tokenHash(value), [driveId, otherDriveId], ['read', 'write']],
    );
});

afterAll(async () => {
  await pool.query('DELETE FROM audit_events WHERE account_id = ANY($1::uuid[])', [accountIds]);
  await pool.query(
    'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = ANY($1::uuid[]))',
    [accountIds],
  );
  await pool.query('DELETE FROM drives WHERE account_id = ANY($1::uuid[])', [accountIds]);
  await pool.query('DELETE FROM agents WHERE account_id = ANY($1::uuid[])', [accountIds]);
  await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  await pool.end();
});

describe('multipart uploads', () => {
  it('uploads parts, retries one with the same bytes, assembles them and commits', async () => {
    const first = randomBytes(8 * MiB);
    const last = randomBytes(1234);
    const intentId = await intent('/multipart/big.bin', first.byteLength + last.byteLength);

    // Each part request pushes the expiry 10 minutes out.
    await pool.query(
      "UPDATE upload_intents SET expires_at = now() + interval '1 minute' WHERE id = $1",
      [intentId],
    );
    const one = await putPart(intentId, 1);
    expect(one.status).toBe(200);
    expect(one.body.uploadId).toEqual(expect.any(String));
    const refreshed = await expiresAt(intentId);
    expect(refreshed.expires_at.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);

    await sendPart(one.body.uploadUrl, first);
    // A part retried after a dropped connection: fresh URL, same upload, same bytes.
    const retry = await putPart(intentId, 1, one.body.uploadId);
    expect(retry.body.uploadId).toBe(one.body.uploadId);
    const etag1 = await sendPart(retry.body.uploadUrl, first);
    const two = await putPart(intentId, 2, one.body.uploadId);
    const etag2 = await sendPart(two.body.uploadUrl, last);

    const parts = [
      { partNumber: 1, etag: etag1 },
      { partNumber: 2, etag: etag2 },
    ];
    const complete = await post('put-complete', { intentId, uploadId: one.body.uploadId, parts });
    expect(complete.status).toBe(200);
    // A retry after a lost acknowledgement is accepted.
    const again = await post('put-complete', { intentId, uploadId: one.body.uploadId, parts });
    expect(again.status).toBe(200);

    const commit = await post('commit', { intentId });
    expect(commit.status).toBe(201);
    const version = (await json(commit)).version as { id: string };
    const objectKey = (
      await pool.query('SELECT object_key FROM versions WHERE id = $1', [version.id])
    ).rows[0].object_key as string;
    const stored = new Uint8Array(
      await (await fetch(await presignedDownload(objectKey))).arrayBuffer(),
    );
    expect(sha(stored)).toBe(sha(Buffer.concat([first, last])));

    // A committed intent takes no more parts.
    expect((await putPart(intentId, 3, one.body.uploadId)).status).toBe(409);
  });

  it('never extends an intent past 12 hours after it was created', async () => {
    const intentId = await intent('/multipart/old.bin', 10);
    await pool.query(
      `UPDATE upload_intents
          SET created_at = now() - interval '12 hours' + interval '2 minutes',
              expires_at = now() + interval '1 minute'
        WHERE id = $1`,
      [intentId],
    );
    expect((await putPart(intentId, 1)).status).toBe(200);
    const row = await expiresAt(intentId);
    expect(row.expires_at.getTime()).toBeLessThanOrEqual(
      row.created_at.getTime() + 12 * 60 * 60_000,
    );
  });

  it('refuses parts for an expired intent and rejects malformed requests', async () => {
    const intentId = await intent('/multipart/expired.bin', 10);
    expect((await putPart(intentId, 0)).status).toBe(400);
    expect((await putPart(intentId, 10_001)).status).toBe(400);
    expect(
      (await post('put-part', { intentId, partNumber: 1, uploadId: 'has space' })).status,
    ).toBe(400);
    expect(
      (
        await post('put-complete', {
          intentId,
          uploadId: 'u',
          parts: [
            { partNumber: 2, etag: 'a' },
            { partNumber: 1, etag: 'b' },
          ],
        })
      ).status,
    ).toBe(400);
    await pool.query(
      "UPDATE upload_intents SET expires_at = now() - interval '1 second' WHERE id = $1",
      [intentId],
    );
    expect((await putPart(intentId, 1)).status).toBe(409);
  });

  it('answers a conflict when the parts cannot be assembled', async () => {
    const intentId = await intent('/multipart/bad-etag.bin', 10);
    const one = await putPart(intentId, 1);
    await sendPart(one.body.uploadUrl, randomBytes(10));
    const complete = await post('put-complete', {
      intentId,
      uploadId: one.body.uploadId,
      parts: [{ partNumber: 1, etag: '"00000000000000000000000000000000"' }],
    });
    expect(complete.status).toBe(409);
  });

  it('cleanup aborts the unfinished multipart upload of an expired intent', async () => {
    const intentId = await intent('/multipart/abandoned.bin', 6 * MiB);
    const one = await putPart(intentId, 1);
    await sendPart(one.body.uploadUrl, randomBytes(6 * MiB));
    const stagingKey = (
      await pool.query('SELECT staging_key FROM upload_intents WHERE id = $1', [intentId])
    ).rows[0].staging_key as string;
    await pool.query(
      "UPDATE upload_intents SET expires_at = now() - interval '5 minutes' WHERE id = $1",
      [intentId],
    );
    expect(await cleanupExpiredUploads(100, accountId)).toBeGreaterThanOrEqual(1);
    // Nothing is left to abort on that key.
    expect(await abortMultipartUploads(stagingKey)).toBe(0);
    expect(
      (await pool.query('SELECT 1 FROM upload_intents WHERE id = $1', [intentId])).rowCount,
    ).toBe(0);
  });

  it('starts one upload per intent: a repeated start returns the same upload', async () => {
    const intentId = await intent('/multipart/idempotent.bin', 10);
    const first = await putPart(intentId, 1);
    const again = await putPart(intentId, 1);
    expect(again.status).toBe(200);
    expect(again.body.uploadId).toBe(first.body.uploadId);
    expect(first.body.contentLength).toBe(10);
  });

  it('signs each part length: storage refuses more bytes than the intent reserved', async () => {
    const intentId = await intent('/multipart/bounded.bin', 10);
    const one = await putPart(intentId, 1);
    const oversized = await fetch(one.body.uploadUrl, {
      method: 'PUT',
      body: randomBytes(11) as Uint8Array<ArrayBuffer>,
    });
    expect(oversized.ok).toBe(false);
    expect((await putPart(intentId, 2, one.body.uploadId)).status).toBe(400);
    const complete = await post('put-complete', {
      intentId,
      uploadId: one.body.uploadId,
      parts: [
        { partNumber: 1, etag: 'a' },
        { partNumber: 2, etag: 'b' },
      ],
    });
    expect(complete.status).toBe(400);
  });

  it("refuses another writer, another drive, and another intent's upload id", async () => {
    const intentId = await intent('/multipart/boundary.bin', 10);
    const own = await putPart(intentId, 1);
    // A second key with write access to the same drive cannot touch this intent.
    const secondWriter = await post(
      'put-part',
      { intentId, partNumber: 1 },
      { token: otherWriterToken },
    );
    expect(secondWriter.status).toBe(404);
    const secondComplete = await post(
      'put-complete',
      { intentId, uploadId: own.body.uploadId, parts: [{ partNumber: 1, etag: 'x' }] },
      { token: otherWriterToken },
    );
    expect(secondComplete.status).toBe(404);
    // The same key, through another drive it can write, cannot reach this drive's intent.
    const otherDrive = await post(
      'put-part',
      { intentId, partNumber: 1 },
      { driveId: otherDriveId },
    );
    expect(otherDrive.status).toBe(404);
    // An upload id that belongs to another intent's staging key is rejected.
    const otherIntent = await intent('/multipart/boundary-other.bin', 10);
    const foreign = await putPart(otherIntent, 1);
    expect(foreign.body.uploadId).not.toBe(own.body.uploadId);
    expect((await putPart(intentId, 1, foreign.body.uploadId)).status).toBe(409);
    const foreignComplete = await post('put-complete', {
      intentId,
      uploadId: foreign.body.uploadId,
      parts: [{ partNumber: 1, etag: 'x' }],
    });
    expect(foreignComplete.status).toBe(409);
  });
});
