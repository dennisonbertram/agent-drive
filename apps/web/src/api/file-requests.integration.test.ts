import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  handleApiRequest,
  handlePublicFileRequest,
  handlePublicFileRequestCommit,
  handlePublicFileRequestUpload,
} from './handler';
import {
  decryptWithFileKey,
  generateDriveKey,
  unwrapFileKey,
} from '../../../../packages/agent-drive/src/crypto.js';
import { createTraceInbox } from '../../../../packages/agent-drive/src/trace-inbox.js';
import { sealRequestFile } from '../share/request';
import { presignedDownload } from './storage';

// Synthetic accounts only. Needs the local Postgres + MinIO services (pnpm services:up).
const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const root = 'http://agent-drive.test';
const accountIds: string[] = [];
const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (response: Response) => (await response.clone().json()) as Record<string, any>;

const bearerCall = (token: string, path: string, method = 'GET', body?: unknown) =>
  handleApiRequest(
    new Request(`${root}/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

async function fixture() {
  const account = await pool.query('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
    `requests-${randomUUID()}`,
  ]);
  const accountId = account.rows[0].id as string;
  accountIds.push(accountId);
  const agent = await pool.query(
    "INSERT INTO agents (account_id, name) VALUES ($1, 'owner') RETURNING id",
    [accountId],
  );
  const drive = await pool.query(
    'INSERT INTO drives (account_id, name) VALUES ($1, $2) RETURNING id',
    [accountId, `drive-${randomUUID()}`],
  );
  const driveId = drive.rows[0].id as string;
  const driveKey = generateDriveKey();
  const makeKey = async (scopes: string[], writePaths: string[] = []) => {
    const token = `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    await pool.query(
      `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes, write_paths)
       VALUES ($1, $2, 'requests', $3, $4::uuid[], $5::text[], $6::text[])`,
      [accountId, agent.rows[0].id, tokenHash(token), [driveId], scopes, writePaths],
    );
    return token;
  };
  const owner = await makeKey(['read', 'write', 'share']);
  const inbox = await createTraceInbox(driveId, driveKey);
  return { accountId, driveId, driveKey, makeKey, owner, inbox };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function createRequest(f: Fixture, extra: Record<string, unknown> = {}) {
  const created = await bearerCall(f.owner, `drives/${f.driveId}/requests`, 'POST', {
    path: '/inbox/client',
    inbox: f.inbox,
    ...extra,
  });
  expect(created.status).toBe(201);
  return (await json(created)).id as string;
}

async function send(f: Fixture, id: string, name: string, bytes: Uint8Array) {
  const sealed = await sealRequestFile(new Blob([bytes as Uint8Array<ArrayBuffer>]), {
    driveId: f.driveId,
    keyId: f.inbox.keyId,
    publicKey: f.inbox.publicKey,
  });
  const slot = await handlePublicFileRequestUpload(
    id,
    new Request(`${root}/api/requests/${id}/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name,
        ciphertextSize: sealed.ciphertextSize,
        wrappedKey: sealed.wrappedKey,
      }),
    }),
  );
  if (slot.status !== 201) return { slot, commit: undefined };
  const { uploadId, uploadUrl } = await json(slot);
  const put = await fetch(uploadUrl, { method: 'PUT', body: sealed.ciphertext });
  expect(put.ok).toBe(true);
  return { slot, commit: await handlePublicFileRequestCommit(id, uploadId) };
}

beforeAll(async () => {
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});

afterAll(async () => {
  if (accountIds.length) {
    await pool.query('DELETE FROM audit_events WHERE account_id = ANY($1::uuid[])', [accountIds]);
    await pool.query('DELETE FROM drives WHERE account_id = ANY($1::uuid[])', [accountIds]);
    await pool.query('DELETE FROM billing_accounts WHERE account_id = ANY($1::uuid[])', [
      accountIds,
    ]);
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  }
  await pool.end();
});

describe('file request links', () => {
  it('lets a read+write+share key create the drive inbox once, and nobody replace it', async () => {
    const f = await fixture();
    const readOnly = await f.makeKey(['read', 'share']);
    const denied = await bearerCall(readOnly, `drives/${f.driveId}/trace-inbox`, 'POST', f.inbox);
    expect(denied.status).toBe(403);
    const created = await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`, 'POST', f.inbox);
    expect(created.status).toBe(201);
    const other = await createTraceInbox(f.driveId, f.driveKey);
    const replaced = await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`, 'POST', other);
    expect(replaced.status).toBe(409);
    const read = await json(await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`));
    expect(read.inbox.keyId).toBe(f.inbox.keyId);
  });

  it('binds a link to the verified inbox and refuses unsafe folders', async () => {
    const f = await fixture();
    const noInbox = await bearerCall(f.owner, `drives/${f.driveId}/requests`, 'POST', {
      inbox: f.inbox,
    });
    expect(noInbox.status).toBe(409);
    await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`, 'POST', f.inbox);
    const stale = await bearerCall(f.owner, `drives/${f.driveId}/requests`, 'POST', {
      inbox: await createTraceInbox(f.driveId, f.driveKey),
    });
    expect(stale.status).toBe(409);
    for (const path of ['/jobs/x', '/a/.agent-drive/b'])
      expect(
        (
          await bearerCall(f.owner, `drives/${f.driveId}/requests`, 'POST', {
            path,
            inbox: f.inbox,
          })
        ).status,
      ).toBe(400);
    const confined = await f.makeKey(['read', 'write', 'share'], ['/uploads']);
    const outside = await bearerCall(confined, `drives/${f.driveId}/requests`, 'POST', {
      path: '/inbox',
      inbox: f.inbox,
    });
    expect(outside.status).toBe(403);
    const created = await json(
      await bearerCall(f.owner, `drives/${f.driveId}/requests`, 'POST', { inbox: f.inbox }),
    );
    expect(created).toMatchObject({ path: '/inbox', maxFiles: 20, filesReceived: 0 });
    const metadata = await json(await handlePublicFileRequest(created.id));
    expect(metadata).toMatchObject({
      driveId: f.driveId,
      keyId: f.inbox.keyId,
      publicKey: f.inbox.publicKey,
      filesRemaining: 20,
    });
    expect(metadata).not.toHaveProperty('path');
  });

  it('stores sealed uploads the drive key opens, without overwriting owner files', async () => {
    const f = await fixture();
    await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`, 'POST', f.inbox);
    const id = await createRequest(f);
    const first = await send(f, id, '../report.pdf', new TextEncoder().encode('first'));
    expect(first.commit?.status).toBe(201);
    expect(await json(first.commit!)).toEqual({ name: 'report.pdf' });
    const second = await send(f, id, 'report.pdf', new TextEncoder().encode('second'));
    expect(second.commit?.status).toBe(201);
    const secondName = (await json(second.commit!)).name as string;
    expect(secondName).toMatch(/^report-[0-9a-f]{6}\.pdf$/u);

    const listed = await pool.query(
      `SELECT f.path, v.wrapped_key, v.object_key, v.tags, g.name AS agent
         FROM files f JOIN versions v ON v.id = f.current_version_id JOIN agents g ON g.id = v.agent_id
        WHERE f.drive_id = $1 ORDER BY f.path`,
      [f.driveId],
    );
    expect(listed.rows.map((row) => row.path)).toEqual([
      '/inbox/client/report.pdf',
      `/inbox/client/${secondName}`,
    ]);
    const row = listed.rows[0];
    expect(row).toMatchObject({ tags: ['file-request'], agent: 'file-request' });
    const ciphertext = new Uint8Array(
      await (await fetch(await presignedDownload(row.object_key))).arrayBuffer(),
    );
    const fileKey = await unwrapFileKey(row.wrapped_key, f.driveKey, {
      driveId: f.driveId,
      ...f.inbox,
    });
    expect(new TextDecoder().decode(await decryptWithFileKey(ciphertext, fileKey))).toBe('first');

    const listedRequests = await json(await bearerCall(f.owner, `drives/${f.driveId}/requests`));
    expect(listedRequests.items[0]).toMatchObject({ id, filesReceived: 2, status: 'active' });
  });

  it('enforces per-link limits and rejects malformed envelopes', async () => {
    const f = await fixture();
    await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`, 'POST', f.inbox);
    const id = await createRequest(f, { maxFiles: 1, maxFileBytes: 4 });
    const tooBig = await send(f, id, 'big.bin', new Uint8Array(5));
    expect(tooBig.slot.status).toBe(409);
    expect((await json(tooBig.slot)).error.code).toBe('request_limit');
    const bad = await handlePublicFileRequestUpload(
      id,
      new Request(`${root}/api/requests/${id}/uploads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'a', ciphertextSize: 42, wrappedKey: 'A'.repeat(82) }),
      }),
    );
    expect(bad.status).toBe(400);
    expect((await send(f, id, 'ok.txt', new Uint8Array(3))).commit?.status).toBe(201);
    const full = await handlePublicFileRequest(id);
    expect(full.status).toBe(409);
    expect((await json(full)).error.code).toBe('request_limit');
  });

  it('stops revoked, expired and re-keyed links without auditing them', async () => {
    const f = await fixture();
    await bearerCall(f.owner, `drives/${f.driveId}/trace-inbox`, 'POST', f.inbox);
    const revoked = await createRequest(f);
    const revoke = await bearerCall(f.owner, `drives/${f.driveId}/requests/${revoked}`, 'DELETE');
    expect(revoke.status).toBe(200);
    const expired = await createRequest(f);
    await pool.query(
      `UPDATE file_requests SET created_at = now() - interval '2 seconds',
              expires_at = now() - interval '1 second' WHERE id = $1`,
      [expired],
    );
    const before = await pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE account_id = $1 AND action = 'request.access'",
      [f.accountId],
    );
    expect((await json(await handlePublicFileRequest(revoked))).error.code).toBe('request_revoked');
    expect((await json(await handlePublicFileRequest(expired))).error.code).toBe('request_expired');
    expect((await handlePublicFileRequest('x'.repeat(22))).status).toBe(404);
    const after = await pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE account_id = $1 AND action = 'request.access'",
      [f.accountId],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);

    const active = await createRequest(f);
    expect((await handlePublicFileRequest(active)).status).toBe(200);
    const other = await createTraceInbox(f.driveId, f.driveKey);
    await pool.query(
      'UPDATE drive_trace_inboxes SET public_key = $2, wrapped_private_key = $3 WHERE drive_id = $1',
      [f.driveId, other.publicKey, other.wrappedPrivateKey],
    );
    expect((await json(await handlePublicFileRequest(active))).error.code).toBe('request_revoked');
  });
});
