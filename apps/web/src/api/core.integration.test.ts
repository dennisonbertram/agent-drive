import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GIB, PLANS } from '../billing/policy';
import { billingSummary } from '../billing/ledger';
import { getPool, TransactionCommitUnknownError, withTransaction } from '../db/client';
import { copyObject, deleteObject, objectInfo } from './storage';
import { handleApiRequest, handlePublicShareRequest } from './handler';
import { encodeCursor, MAX_QUERY_LENGTH } from './validation';
import { cleanupExpiredUploads } from './upload-cleanup';
import type { RecentFileEvent } from './contract';
import {
  decryptWithFileKey,
  encryptFile,
  generateDriveKey,
  unwrapFileKey,
} from '../../../../packages/agent-drive/src/crypto.js';

vi.mock('../db/client', async (original) => {
  const actual = await original<typeof import('../db/client')>();
  return { ...actual, withTransaction: vi.fn(actual.withTransaction) };
});

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const root = 'http://agent-drive.test/api/v1';
const accountIds: string[] = [];
let driveId = '';
let otherDriveId = '';
let quotaDriveId = '';
let manageToken = '';
let writeToken = '';
let writeOnlyToken = '';
let deleteOnlyToken = '';
let readToken = '';
let shareToken = '';
let writeAgentId = '';
let otherAgentId = '';
let otherToken = '';
let revokedKeyId = '';
let revokedToken = '';
let writeKeyId = '';
let copyToken = '';
let copyAgentId = '';

const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const key = () => `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;

async function request(
  path: string,
  token: string,
  method = 'GET',
  body?: unknown,
  headers?: HeadersInit,
) {
  return handleApiRequest(
    new Request(
      `${root}${path}`,
      (() => {
        const init: RequestInit = {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
        };
        if (body !== undefined) init.body = JSON.stringify(body);
        return init;
      })(),
    ),
  );
}

// The integration fixture intentionally inspects JSON responses without modeling every route payload.
async function json(response: Response) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await response.json()) as Record<string, any>;
}

async function fixture(
  accountName: string,
  agentName: string,
  driveName: string,
  scopes: string[],
  driveIds: string[] = [],
) {
  const account = await pool.query('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
    `${accountName}-${randomUUID()}`,
  ]);
  const accountId = account.rows[0].id as string;
  accountIds.push(accountId);
  const agent = await pool.query(
    'INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id',
    [accountId, agentName],
  );
  const agentId = agent.rows[0].id as string;
  const drive = await pool.query(
    'INSERT INTO drives (account_id,name) VALUES ($1,$2) RETURNING id',
    [accountId, driveName],
  );
  const id = drive.rows[0].id as string;
  const token = key();
  const ids = driveIds.length ? driveIds : [id];
  const keyRow = await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,$3,$4,$5::uuid[],$6::text[]) RETURNING id`,
    [accountId, agentId, 'integration', tokenHash(token), ids, scopes],
  );
  return { accountId, agentId, driveId: id, token, keyId: keyRow.rows[0].id as string };
}

async function operationBudgetFixture(label: string) {
  const reader = await fixture(label, `${label}-agent`, `${label}-drive`, ['read']);
  const path = `/${label}-${randomUUID()}.bin`;
  const fileId = (
    await pool.query<{ id: string }>(
      'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
      [reader.driveId, path],
    )
  ).rows[0]!.id;
  const versionId = (
    await pool.query<{ id: string }>(
      `INSERT INTO versions
         (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
       VALUES ($1,$2,$3,1,'opaque-wrapped-key',$4) RETURNING id`,
      [fileId, reader.driveId, `objects/${label}/${randomUUID()}`, reader.agentId],
    )
  ).rows[0]!.id;
  await pool.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [fileId, versionId]);
  await pool.query(
    `INSERT INTO billing_accounts (account_id,plan,spend_cap_cents)
     VALUES ($1,'free',0)
     ON CONFLICT (account_id) DO UPDATE SET plan='free', spend_cap_cents=0`,
    [reader.accountId],
  );
  return { ...reader, fileId, versionId, path };
}

async function uploadCommit(
  token: string,
  id: string,
  path: string,
  bytes: Buffer,
  extra: Record<string, unknown> = {},
) {
  const intentResponse = await request(
    `/drives/${id}/put`,
    token,
    'POST',
    {
      path,
      ciphertextSize: bytes.length,
      wrappedKey: 'opaque-wrapped-key',
      machineName: 'ignored',
      tags: ['phase1'],
      userId: 'user-1',
      ...extra,
    },
    { 'x-agent-drive-machine': 'integration-machine' },
  );
  expect(intentResponse.status).toBe(201);
  const intent = await json(intentResponse);
  const upload = await fetch(intent.uploadUrl, {
    method: 'PUT',
    body: new Uint8Array(bytes) as BodyInit,
  });
  expect(upload.ok).toBe(true);
  const commitResponse = await request(`/drives/${id}/commit`, token, 'POST', {
    intentId: intent.intentId,
  });
  return {
    response: commitResponse,
    body: await json(commitResponse),
    intentId: intent.intentId as string,
    uploadUrl: intent.uploadUrl as string,
  };
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
  const first = await fixture('phase1-a', 'writer', 'drive', ['read', 'write', 'delete']);
  driveId = first.driveId;
  writeToken = first.token;
  writeKeyId = first.keyId;
  writeAgentId = first.agentId;
  copyAgentId = (
    await pool.query('INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id', [
      first.accountId,
      'copy-attribution-agent',
    ])
  ).rows[0].id as string;
  copyToken = key();
  await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'copy-attribution',$3,$4::uuid[],ARRAY['read','write']::text[])`,
    [first.accountId, copyAgentId, tokenHash(copyToken), [driveId]],
  );
  shareToken = key();
  await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'share integration',$3,$4::uuid[],ARRAY['read','share','delete']::text[])`,
    [first.accountId, first.agentId, tokenHash(shareToken), [driveId]],
  );
  writeOnlyToken = key();
  deleteOnlyToken = key();
  await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'write-only',$3,$4::uuid[],ARRAY['write']::text[]),
            ($1,$2,'delete-only',$5,$4::uuid[],ARRAY['delete']::text[])`,
    [
      first.accountId,
      first.agentId,
      tokenHash(writeOnlyToken),
      [driveId],
      tokenHash(deleteOnlyToken),
    ],
  );
  readToken = key();
  await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'read-only integration',$3,$4::uuid[],ARRAY['read']::text[])`,
    [first.accountId, first.agentId, tokenHash(readToken), [driveId]],
  );
  const quotaDrive = await pool.query(
    'INSERT INTO drives (account_id,name,quota_bytes) VALUES ($1,$2,4) RETURNING id',
    [first.accountId, `quota-${randomUUID()}`],
  );
  quotaDriveId = quotaDrive.rows[0].id as string;
  await pool.query(
    'UPDATE api_keys SET drive_ids = array_append(drive_ids, $1::uuid) WHERE token_hash = $2',
    [quotaDriveId, tokenHash(writeToken)],
  );
  const manager = await fixture('phase1-manager', 'manager', 'manage', ['manage']);
  manageToken = manager.token;
  const other = await fixture('phase1-b', 'other', 'other-drive', ['read', 'write', 'delete']);
  otherDriveId = other.driveId;
  otherAgentId = other.agentId;
  otherToken = other.token;
  const revoked = await fixture('phase1-revoked', 'revoked', 'revoked-drive', ['read'], [driveId]);
  revokedKeyId = revoked.keyId;
  revokedToken = revoked.token;
  await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [revokedKeyId]);
});

afterAll(async () => {
  for (const id of accountIds) {
    const artifacts = await pool.query(
      `SELECT object_key AS key FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)
       UNION SELECT staging_key AS key FROM upload_intents WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)`,
      [id],
    );
    for (const artifact of artifacts.rows) await deleteObject(artifact.key).catch(() => undefined);
    await pool.query('DELETE FROM audit_events WHERE account_id = $1', [id]);
    await pool.query(
      'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [id],
    );
    await pool.query(
      'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [id],
    );
    await pool.query('DELETE FROM accounts WHERE id = $1', [id]);
  }
  await pool.end();
});

describe('Phase 1 core API', () => {
  it('retains committed upload and copy bytes when the commit acknowledgement is lost', async () => {
    const actual = await vi.importActual<typeof import('../db/client')>('../db/client');
    const path = `/unknown-commit-${randomUUID()}.bin`;
    const destination = `/unknown-copy-${randomUUID()}.bin`;
    const bytes = Buffer.from('retained ciphertext');
    vi.mocked(withTransaction).mockImplementation(async (callback) => {
      const result = await actual.withTransaction(callback);
      const value = result as { version?: { object_key?: unknown }; object_key?: unknown } | null;
      if (value?.version?.object_key || value?.object_key)
        throw new TransactionCommitUnknownError(new Error('lost commit acknowledgement'));
      return result;
    });
    try {
      const uploaded = await uploadCommit(writeToken, driveId, path, bytes);
      expect(uploaded.response.status).toBe(500);
      vi.mocked(withTransaction).mockImplementation(actual.withTransaction);
      const retried = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
        intentId: uploaded.intentId,
      });
      expect(retried.status).toBe(200);
      const versionId = (await json(retried)).version.id;
      vi.mocked(withTransaction).mockImplementation(async (callback) => {
        const result = await actual.withTransaction(callback);
        if ((result as { object_key?: unknown } | null)?.object_key)
          throw new TransactionCommitUnknownError(new Error('lost commit acknowledgement'));
        return result;
      });
      const copied = await request(`/drives/${driveId}/copy`, writeToken, 'POST', {
        path,
        destinationPath: destination,
        versionId,
      });
      expect(copied.status).toBe(500);
      vi.mocked(withTransaction).mockImplementation(actual.withTransaction);
      for (const savedPath of [path, destination]) {
        const download = await json(
          await request(`/drives/${driveId}/get?path=${encodeURIComponent(savedPath)}`, writeToken),
        );
        expect(await (await fetch(download.downloadUrl)).text()).toBe(bytes.toString());
      }
    } finally {
      vi.mocked(withTransaction).mockImplementation(actual.withTransaction);
    }
  });

  it('supports encrypted-object upload, versions, immutable bytes, restore, copy, move, search and recent', async () => {
    const firstBytes = Buffer.from('ciphertext-one');
    const first = await uploadCommit(writeToken, driveId, '/folder/file.bin', firstBytes, {
      tags: ['first'],
    });
    expect(first.response.status).toBe(201);
    const firstVersion = first.body.version.id as string;
    const firstEventCount = await pool.query(
      'SELECT count(*)::int AS count FROM file_events WHERE version_id = $1',
      [firstVersion],
    );
    const get = await request(`/drives/${driveId}/get?path=%2Ffolder%2Ffile.bin`, writeToken);
    const getBody = await json(get);
    expect(get.status).toBe(200);
    expect(await (await fetch(getBody.downloadUrl)).text()).toBe('ciphertext-one');
    const reusedUpload = await fetch(first.uploadUrl, {
      method: 'PUT',
      body: Buffer.from('tampered-bytes'),
    });
    expect(reusedUpload.ok).toBe(true);
    const repeatedCommit = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: first.intentId,
    });
    expect(repeatedCommit.status).toBe(200);
    expect((await json(repeatedCommit)).version.id).toBe(firstVersion);
    const retryEventCount = await pool.query(
      'SELECT count(*)::int AS count FROM file_events WHERE version_id = $1',
      [firstVersion],
    );
    expect(firstEventCount.rows[0].count).toBe(1);
    expect(retryEventCount.rows[0].count).toBe(1);
    const immutable = await json(
      await request(
        `/drives/${driveId}/get?path=%2Ffolder%2Ffile.bin&versionId=${firstVersion}`,
        writeToken,
      ),
    );
    expect(await (await fetch(immutable.downloadUrl)).text()).toBe('ciphertext-one');
    const overwrite = await uploadCommit(
      writeToken,
      driveId,
      '/folder/file.bin',
      Buffer.from('ciphertext-two'),
      { ifVersionId: firstVersion },
    );
    expect(overwrite.response.status).toBe(201);
    const old = await request(
      `/drives/${driveId}/get?path=%2Ffolder%2Ffile.bin&versionId=${firstVersion}`,
      writeToken,
    );
    expect(await (await fetch((await json(old)).downloadUrl)).text()).toBe('ciphertext-one');
    const copied = await request(`/drives/${driveId}/copy`, writeToken, 'POST', {
      path: '/folder/file.bin',
      destinationPath: '/copy.bin',
    });
    expect(copied.status).toBe(201);
    const recentBeforeMove = (await json(
      await request(`/drives/${driveId}/recent?limit=100`, writeToken),
    )) as { items: RecentFileEvent[] };
    expect(recentBeforeMove.items.some((event) => event.operation === 'put')).toBe(true);
    expect(recentBeforeMove.items.some((event) => event.operation === 'copy')).toBe(true);
    const recentSince = (await pool.query('SELECT clock_timestamp()::text AS since')).rows[0]
      .since as string;
    const moved = await request(
      `/drives/${driveId}/move`,
      writeToken,
      'POST',
      {
        path: '/copy.bin',
        destinationPath: '/moved.bin',
        userId: 'move-user',
      },
      { 'x-agent-drive-machine': 'move-machine' },
    );
    expect(moved.status).toBe(200);
    expect(
      (await json(await request(`/drives/${driveId}/search?q=moved`, writeToken))).items.length,
    ).toBeGreaterThan(0);
    const versions = await json(
      await request(`/drives/${driveId}/versions?path=%2Ffolder%2Ffile.bin&limit=1`, writeToken),
    );
    expect(versions.items).toHaveLength(1);
    expect(versions.nextCursor).toEqual(expect.any(String));
    const nextVersions = await json(
      await request(
        `/drives/${driveId}/versions?path=%2Ffolder%2Ffile.bin&limit=1&cursor=${encodeURIComponent(versions.nextCursor)}`,
        writeToken,
      ),
    );
    expect(nextVersions.items).toHaveLength(1);
    expect(
      (
        await request(
          `/drives/${driveId}/delete`,
          writeToken,
          'POST',
          { path: '/folder/file.bin', userId: 'delete-user' },
          { 'x-agent-drive-machine': 'delete-machine' },
        )
      ).status,
    ).toBe(200);
    const recentPage = (await json(
      await request(
        `/drives/${driveId}/recent?since=${encodeURIComponent(recentSince)}&limit=1`,
        writeToken,
      ),
    )) as { items: RecentFileEvent[]; nextCursor: string | null };
    expect(recentPage.items).toHaveLength(1);
    expect(recentPage.nextCursor).toEqual(expect.any(String));
    const recentCursor = recentPage.nextCursor;
    if (recentCursor === null) throw new Error('Expected a recent events cursor.');
    const nextRecentPage = (await json(
      await request(
        `/drives/${driveId}/recent?since=${encodeURIComponent(recentSince)}&limit=1&cursor=${encodeURIComponent(recentCursor)}`,
        writeToken,
      ),
    )) as { items: RecentFileEvent[]; nextCursor: string | null };
    expect(nextRecentPage.items).toHaveLength(1);
    expect(nextRecentPage.nextCursor).toBeNull();
    const recentEvents = [...recentPage.items, ...nextRecentPage.items];
    const moveEvent = recentEvents.find((event) => event.operation === 'move');
    const deleteEvent = recentEvents.find((event) => event.operation === 'delete');
    if (!moveEvent || !deleteEvent) throw new Error('Expected move and delete events.');
    expect(moveEvent).toMatchObject({
      path: '/moved.bin',
      previousPath: '/copy.bin',
      agentId: writeAgentId,
      userId: 'move-user',
    });
    expect(moveEvent.machineId).toEqual(expect.any(String));
    expect(moveEvent.versionId).toEqual(expect.any(String));
    expect(deleteEvent).toMatchObject({
      path: '/folder/file.bin',
      agentId: writeAgentId,
      userId: 'delete-user',
    });
    expect(deleteEvent.previousPath).toBeNull();
    expect(deleteEvent.machineId).toEqual(expect.any(String));
    expect(deleteEvent.versionId).toEqual(expect.any(String));
    expect(JSON.stringify(recentEvents)).not.toContain('opaque-wrapped-key');
    expect(JSON.stringify(recentEvents)).not.toContain('objects/');
    expect(
      (await request(`/drives/${driveId}/get?path=%2Ffolder%2Ffile.bin`, writeToken)).status,
    ).toBe(404);
    expect(
      (
        await request(`/drives/${driveId}/restore`, writeToken, 'POST', {
          path: '/folder/file.bin',
          versionId: firstVersion,
        })
      ).status,
    ).toBe(201);
    const restoredRecent = (await json(
      await request(`/drives/${driveId}/recent?limit=100`, writeToken),
    )) as { items: RecentFileEvent[] };
    expect(restoredRecent.items.some((event) => event.operation === 'restore')).toBe(true);
    await uploadCommit(writeToken, driveId, '/folder/second.bin', Buffer.from('second'));
    const listed = await json(
      await request(`/drives/${driveId}/list?prefix=%2Ffolder&limit=1`, writeToken),
    );
    expect(listed.items).toHaveLength(1);
    expect(listed.nextCursor).toEqual(expect.any(String));
    const next = await json(
      await request(
        `/drives/${driveId}/list?prefix=%2Ffolder&limit=1&cursor=${encodeURIComponent(listed.nextCursor)}`,
        writeToken,
      ),
    );
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
  });

  it('list delimiter returns immediate children with folder counts, size and newest time', async () => {
    const f = await fixture('folder-list', 'folder-agent', 'folder-drive', [
      'read',
      'write',
      'delete',
    ]);
    const other = (
      await pool.query('INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id', [
        f.accountId,
        'folder-other-agent',
      ])
    ).rows[0].id as string;
    const otherToken = key();
    await pool.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'folder-other',$3,$4::uuid[],ARRAY['read','write']::text[])`,
      [f.accountId, other, tokenHash(otherToken), [f.driveId]],
    );
    const sizes: Record<string, number> = {
      '/a.md': 1,
      '/reports': 2,
      '/reports/w45.md': 3,
      '/reports/2026/q4.md': 4,
      '/reports/2026/q3.md': 5,
      '/写真/图 1.png': 6,
      '/.agent-drive/check.txt': 7,
      '/reports/old.md': 8,
    };
    for (const [path, size] of Object.entries(sizes)) {
      const t = path === '/reports/2026/q3.md' ? otherToken : f.token;
      const r = await uploadCommit(t, f.driveId, path, Buffer.alloc(size, 1));
      expect(r.response.status).toBe(201);
    }
    expect(
      (
        await request(`/drives/${f.driveId}/delete`, f.token, 'POST', {
          path: '/reports/old.md',
        })
      ).status,
    ).toBe(200);
    // Distinct, known times: older paths first.
    const order = [
      '/.agent-drive/check.txt',
      '/写真/图 1.png',
      '/reports/2026/q3.md',
      '/reports/2026/q4.md',
      '/reports/w45.md',
      '/reports',
      '/a.md',
    ];
    for (const [i, path] of order.entries()) {
      await pool.query(
        `UPDATE versions SET created_at = $2::timestamptz
          WHERE id = (SELECT current_version_id FROM files WHERE drive_id=$1 AND path=$3)`,
        [f.driveId, `2026-01-0${i + 1}T00:00:00Z`, path],
      );
    }
    const list = async (query: string, token = f.token) =>
      json(await request(`/drives/${f.driveId}/list?${query}`, token));
    const label = (row: { kind: string; path: string }) => `${row.kind}:${row.path}`;

    const root = await list('delimiter=%2F');
    expect(root.items.map(label)).toEqual([
      'folder:/.agent-drive',
      'file:/a.md',
      'file:/reports',
      'folder:/reports',
      'folder:/写真',
    ]);
    const reports = root.items.find(
      (r: { kind: string; path: string }) => label(r) === 'folder:/reports',
    );
    expect(reports).toMatchObject({ items: 2 });
    expect(Number(reports.ciphertext_size)).toBe(3 + 4 + 5);
    expect(new Date(reports.created_at).toISOString()).toBe('2026-01-05T00:00:00.000Z');
    expect(Object.keys(reports).sort()).toEqual([
      'ciphertext_size',
      'created_at',
      'items',
      'kind',
      'path',
    ]);
    expect(root.nextCursor).toBeNull();

    const nested = await list('prefix=%2Freports&delimiter=%2F');
    expect(nested.items.map(label)).toEqual(['folder:/reports/2026', 'file:/reports/w45.md']);
    expect(nested.items[0]).toMatchObject({ items: 2 });
    expect(Number(nested.items[0].ciphertext_size)).toBe(9);
    expect(nested.items[1]).toMatchObject({ kind: 'file', version_id: expect.any(String) });

    for (const sort of ['path', 'modified']) {
      const all = (await list(`delimiter=%2F&sort=${sort}`)).items.map(label);
      const walked: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard += 1) {
        const pageBody = (await list(
          `delimiter=%2F&sort=${sort}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        )) as { items: { kind: string; path: string }[]; nextCursor: string | null };
        expect(pageBody.items).toHaveLength(1);
        walked.push(label(pageBody.items[0]!));
        cursor = pageBody.nextCursor;
        if (!cursor) break;
      }
      expect(walked).toEqual(all);
      expect(new Set(walked).size).toBe(5);
    }
    // newest first: /a.md (01-07), /reports file (01-06), /reports folder (01-05), /写真 (01-02), /.agent-drive (01-01)
    expect((await list('delimiter=%2F&sort=modified')).items.map(label)).toEqual([
      'file:/a.md',
      'file:/reports',
      'folder:/reports',
      'folder:/写真',
      'folder:/.agent-drive',
    ]);
    // A cursor from the path sort is rejected by the modified sort.
    const pathCursor = (await list('delimiter=%2F&limit=1')).nextCursor;
    const wrong = await request(
      `/drives/${f.driveId}/list?delimiter=%2F&sort=modified&cursor=${encodeURIComponent(pathCursor)}`,
      f.token,
    );
    expect(wrong.status).toBe(400);

    // Filters apply before grouping.
    const mine = await list(`delimiter=%2F&agentId=${other}`);
    expect(mine.items.map(label)).toEqual(['folder:/reports']);
    expect(mine.items[0]).toMatchObject({ items: 1 });
    expect(Number(mine.items[0].ciphertext_size)).toBe(5);
  });

  it('list sort=modified without delimiter is newest first and cursor-stable; plain list is unchanged', async () => {
    const f = await fixture('mod-list', 'mod-agent', 'mod-drive', ['read', 'write']);
    for (const p of ['/m1.md', '/m2.md', '/m3.md'])
      await uploadCommit(f.token, f.driveId, p, Buffer.from(p));
    for (const [i, p] of ['/m2.md', '/m3.md', '/m1.md'].entries())
      await pool.query(
        `UPDATE versions SET created_at = $2::timestamptz
          WHERE id = (SELECT current_version_id FROM files WHERE drive_id=$1 AND path=$3)`,
        [f.driveId, `2026-02-0${i + 1}T00:00:00Z`, p],
      );
    const get = async (query: string) =>
      json(await request(`/drives/${f.driveId}/list?${query}`, f.token));
    const first = await get('sort=modified&limit=2');
    expect(first.items.map((r: { path: string }) => r.path)).toEqual(['/m1.md', '/m3.md']);
    expect(first.items[0]).not.toHaveProperty('kind');
    expect(first.items[0]).not.toHaveProperty('cursor_created_at');
    const second = await get(
      `sort=modified&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    expect(second.items.map((r: { path: string }) => r.path)).toEqual(['/m2.md']);
    expect(second.nextCursor).toBeNull();
    // Default response: path order, no new fields.
    const plain = await get('');
    expect(plain.items.map((r: { path: string }) => r.path)).toEqual([
      '/m1.md',
      '/m2.md',
      '/m3.md',
    ]);
    expect(Object.keys(plain.items[0]).sort()).toEqual(
      [
        'agent_id',
        'ciphertext_size',
        'created_at',
        'description',
        'id',
        'machine_id',
        'path',
        'tags',
        'user_id',
        'version_id',
      ].sort(),
    );
    expect(Object.keys(plain).sort()).toEqual(['items', 'nextCursor']);
    // A path cursor is rejected under sort=modified.
    const pathPage = await get('limit=1');
    const rejected = await request(
      `/drives/${f.driveId}/list?sort=modified&cursor=${encodeURIComponent(pathPage.nextCursor)}`,
      f.token,
    );
    expect(rejected.status).toBe(400);
    for (const bad of ['delimiter=x', 'sort=size', 'delimiter=%2F%2F']) {
      expect((await request(`/drives/${f.driveId}/list?${bad}`, f.token)).status).toBe(400);
    }
  });

  describe('list cursors and default response', () => {
    async function seedRow(
      driveId: string,
      agentId: string,
      path: string,
      createdAt = '2026-03-01T00:00:00Z',
      ids: { file?: string; version?: string } = {},
    ) {
      const file = ids.file ?? randomUUID();
      const version = ids.version ?? randomUUID();
      await pool.query('INSERT INTO files (id,drive_id,path) VALUES ($1,$2,$3)', [
        file,
        driveId,
        path,
      ]);
      await pool.query(
        `INSERT INTO versions (id,file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id,created_at)
         VALUES ($1,$2,$3,$4,7,'k',$5,$6)`,
        [version, file, driveId, `objects/seed/${version}`, agentId, createdAt],
      );
      await pool.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [file, version]);
    }
    const walk = async (
      f: { driveId: string; token: string },
      query: string,
      limit = 1,
    ): Promise<string[]> => {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 50; guard += 1) {
        const res = await request(
          `/drives/${f.driveId}/list?${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          f.token,
        );
        expect(res.status).toBe(200);
        const body = (await json(res)) as {
          items: { kind?: string; path: string }[];
          nextCursor: string | null;
        };
        for (const item of body.items) seen.push(`${item.kind ?? 'file'}:${item.path}`);
        cursor = body.nextCursor;
        if (!cursor) break;
      }
      return seen;
    };

    it('pages through maximum-length ASCII and multi-byte paths without losing rows', async () => {
      const f = await fixture('cur-long', 'cur-agent', 'cur-drive', ['read']);
      const ascii = `/${'a'.repeat(1023)}`;
      const folderAscii = `/${'b'.repeat(500)}/${'c'.repeat(500)}.md`;
      const unicode = `/${'写'.repeat(1023)}`;
      const unicodeFolder = `/${'é'.repeat(500)}/${'图'.repeat(400)}.md`;
      const paths = [ascii, folderAscii, unicode, unicodeFolder, '/small.md'];
      for (const [i, path] of paths.entries())
        await seedRow(f.driveId, f.agentId, path, `2026-03-0${i + 1}T00:00:00Z`);
      const expected = (await walk(f, 'delimiter=%2F', 100)).sort();
      expect(expected).toHaveLength(5);
      for (const sort of ['path', 'modified']) {
        const got = await walk(f, `delimiter=%2F&sort=${sort}`);
        expect([...got].sort()).toEqual(expected);
        expect(new Set(got).size).toBe(5);
      }
    });

    it('rejects child cursors reused for another folder, another drive or another sort', async () => {
      const a = await fixture('cur-bind-a', 'cur-agent', 'cur-drive', ['read']);
      const b = await fixture('cur-bind-b', 'cur-agent', 'cur-drive', ['read']);
      for (const f of [a, b])
        for (const path of ['/x/1.md', '/x/2.md', '/y/1.md', '/y/2.md'])
          await seedRow(f.driveId, f.agentId, path);
      const first = await json(
        await request(`/drives/${a.driveId}/list?delimiter=%2F&limit=1`, a.token),
      );
      const c = encodeURIComponent(first.nextCursor);
      expect(
        (await request(`/drives/${a.driveId}/list?delimiter=%2F&limit=1&cursor=${c}`, a.token))
          .status,
      ).toBe(200);
      expect(
        (
          await request(
            `/drives/${a.driveId}/list?prefix=%2Fy&delimiter=%2F&limit=1&cursor=${c}`,
            a.token,
          )
        ).status,
      ).toBe(400);
      expect(
        (await request(`/drives/${b.driveId}/list?delimiter=%2F&limit=1&cursor=${c}`, b.token))
          .status,
      ).toBe(400);
    });

    it('rejects impossible calendar timestamps in cursors with 400', async () => {
      const f = await fixture('cur-date', 'cur-agent', 'cur-drive', ['read']);
      const bad = encodeCursor({
        value: '2026-02-31T00:00:00.000000Z',
        id: '8fc84b3f-81b5-48b8-b22d-21f14859d0e3',
      });
      const res = await request(
        `/drives/${f.driveId}/list?sort=modified&cursor=${encodeURIComponent(bad)}`,
        f.token,
      );
      expect(res.status).toBe(400);
    });

    it('returns the default list response byte for byte, and pages ties on created_at', async () => {
      const f = await fixture('cur-bytes', 'cur-agent', 'cur-drive', ['read']);
      const fileId = '11111111-1111-4111-8111-111111111111';
      const versionId = '22222222-2222-4222-8222-222222222222';
      await seedRow(f.driveId, f.agentId, '/fixed.md', '2026-03-01T00:00:00Z', {
        file: fileId,
        version: versionId,
      });
      const text = await (await request(`/drives/${f.driveId}/list`, f.token)).text();
      expect(text).toBe(
        `{"items":[{"id":"${fileId}","path":"/fixed.md","version_id":"${versionId}","ciphertext_size":"7","agent_id":"${f.agentId}","machine_id":null,"user_id":null,"tags":[],"description":null,"created_at":"2026-03-01T00:00:00.000Z"}],"nextCursor":null}`,
      );
      for (const n of ['t1', 't2', 't3', 't4', 't5'])
        await seedRow(f.driveId, f.agentId, `/${n}.md`, '2026-04-01T00:00:00Z');
      const flat = await walk(f, 'sort=modified', 2);
      expect(new Set(flat).size).toBe(6);
      expect(flat.at(-1)).toBe('file:/fixed.md');
      const kids = await walk(f, 'sort=modified&delimiter=%2F', 2);
      expect(new Set(kids).size).toBe(6);
    });
  });

  it('resumes recent from latestCursor with author names; the seq cursor is authoritative and never skips a late-committing event', async () => {
    type Tail = {
      items: (RecentFileEvent & { agentName: string | null })[];
      nextCursor: string | null;
      latestCursor: string | null;
    };
    const tail = async (query: string) =>
      (await json(await request(`/drives/${driveId}/recent?${query}`, writeToken))) as Tail;
    const paths = (page: Tail) => page.items.map((event) => event.path);
    let latest: Tail = await tail('limit=100');
    while (latest.nextCursor) {
      latest = await tail(`limit=100&cursor=${encodeURIComponent(latest.nextCursor)}`);
    }
    const cursor0 = latest.latestCursor ?? '';
    expect(cursor0).not.toBe('');
    const since = new Date().toISOString();
    for (const name of ['a', 'b', 'c'])
      await uploadCommit(writeToken, driveId, `/tail/${name}.bin`, Buffer.from(name));
    const agentName = (await pool.query('SELECT name FROM agents WHERE id = $1', [writeAgentId]))
      .rows[0].name as string;
    const first = await tail(`limit=1&cursor=${encodeURIComponent(cursor0)}`);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ agentId: writeAgentId, agentName, path: '/tail/a.bin' });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.latestCursor).toBe(first.nextCursor);
    // the cursor wins over a since that is later than every event
    const future = encodeURIComponent(new Date(Date.now() + 60_000).toISOString());
    const rest = await tail(
      `cursor=${encodeURIComponent(first.latestCursor ?? '')}&since=${future}`,
    );
    expect(paths(rest)).toEqual(['/tail/b.bin', '/tail/c.bin']);
    expect(rest.nextCursor).toBeNull();
    const end = rest.latestCursor ?? '';
    expect(await tail(`cursor=${encodeURIComponent(end)}`)).toEqual({
      items: [],
      nextCursor: null,
      latestCursor: end,
    });
    await uploadCommit(writeToken, driveId, '/tail/d.bin', Buffer.from('d'));
    const afterPut = await tail(`cursor=${encodeURIComponent(end)}`);
    expect(paths(afterPut)).toEqual(['/tail/d.bin']);
    // without a cursor, since still filters by created_at
    expect(paths(await tail(`since=${encodeURIComponent(since)}&limit=100`))).toContain(
      '/tail/a.bin',
    );

    // late commit: an older transaction takes the drive lock after a newer one committed
    const fileId = (
      await pool.query('SELECT id FROM files WHERE drive_id = $1 AND path = $2', [
        driveId,
        '/tail/a.bin',
      ])
    ).rows[0].id as string;
    const insert = (client: PoolClient, path: string) =>
      client.query(
        `INSERT INTO file_events (drive_id, file_id, operation, path, agent_id)
         VALUES ($1, $2, 'put', $3, $4)`,
        [driveId, fileId, path, writeAgentId],
      );
    const tx1 = await pool.connect();
    const tx2 = await pool.connect();
    let seen: Tail;
    try {
      await tx1.query('BEGIN');
      await tx1.query('SELECT now()'); // tx1 starts first (older created_at) but does not lock
      await tx2.query('BEGIN');
      await tx2.query('SELECT id FROM drives WHERE id = $1 FOR UPDATE', [driveId]);
      await insert(tx2, '/tail/newer-tx.bin');
      await tx2.query('COMMIT');
      seen = await tail(`cursor=${encodeURIComponent(afterPut.latestCursor ?? '')}`);
      expect(paths(seen)).toEqual(['/tail/newer-tx.bin']);
      await tx1.query('SELECT id FROM drives WHERE id = $1 FOR UPDATE', [driveId]);
      await insert(tx1, '/tail/older-tx.bin');
      await tx1.query('COMMIT');
    } finally {
      tx1.release();
      tx2.release();
    }
    expect(paths(await tail(`cursor=${encodeURIComponent(seen.latestCursor ?? '')}`))).toEqual([
      '/tail/older-tx.bin',
    ]);
  });

  it('migration 0015 numbers existing events by (created_at, id) and continues the sequence', async () => {
    const sqlText = readFileSync(
      resolve(__dirname, '../../drizzle/0015_typical_doctor_spectrum.sql'),
      'utf8',
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE SCHEMA mig0015');
      await client.query('SET LOCAL search_path = mig0015');
      await client.query(
        'CREATE TABLE file_events (id uuid PRIMARY KEY, drive_id uuid NOT NULL, created_at timestamptz NOT NULL)',
      );
      const drive = randomUUID();
      // inserted out of (created_at, id) order
      const rows: [string, string][] = [
        ['00000000-0000-4000-8000-000000000003', '2025-01-02T00:00:00Z'],
        ['00000000-0000-4000-8000-000000000002', '2025-01-01T00:00:00Z'],
        ['00000000-0000-4000-8000-000000000001', '2025-01-01T00:00:00Z'],
      ];
      for (const [id, at] of rows)
        await client.query('INSERT INTO file_events VALUES ($1, $2, $3)', [id, drive, at]);
      for (const statement of sqlText.split('--> statement-breakpoint'))
        await client.query(statement);
      const ordered = await client.query('SELECT id FROM file_events ORDER BY seq');
      expect(ordered.rows.map((row) => row.id.slice(-1))).toEqual(['1', '2', '3']);
      await client.query(
        'INSERT INTO file_events (id, drive_id, created_at) VALUES ($1, $2, now())',
        [randomUUID(), drive],
      );
      const max = await client.query('SELECT seq::int AS seq FROM file_events ORDER BY seq DESC');
      expect(max.rows.map((row) => row.seq)).toEqual([4, 3, 2, 1]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('ignores since when a cursor is sent, even if since is invalid', async () => {
    const first = (await json(await request(`/drives/${driveId}/recent?limit=1`, writeToken))) as {
      latestCursor: string | null;
    };
    const cursor = encodeURIComponent(first.latestCursor ?? '');
    const ok = await request(
      `/drives/${driveId}/recent?cursor=${cursor}&since=not-a-date`,
      writeToken,
    );
    expect(ok.status).toBe(200);
    const bad = await request(`/drives/${driveId}/recent?since=not-a-date`, writeToken);
    expect(bad.status).toBe(400);
  });

  it('creates, scopes, expires, revokes, and audits encrypted shares without storing file keys', async () => {
    const driveKey = generateDriveKey();
    const plaintextA = new TextEncoder().encode('share A bytes');
    const encryptedA = await encryptFile(plaintextA, driveKey);
    const uploadedA = await uploadCommit(
      writeToken,
      driveId,
      '/sharing/a.txt',
      Buffer.from(encryptedA.ciphertext),
      { wrappedKey: encryptedA.wrappedKey },
    );
    const fileKeyA = await unwrapFileKey(encryptedA.wrappedKey, driveKey);
    const plaintextB = new TextEncoder().encode('different file B');
    const encryptedB = await encryptFile(plaintextB, driveKey);
    await uploadCommit(writeToken, driveId, '/sharing/b.txt', Buffer.from(encryptedB.ciphertext), {
      wrappedKey: encryptedB.wrappedKey,
    });
    expect(await decryptWithFileKey(new Uint8Array(encryptedA.ciphertext), fileKeyA)).toEqual(
      plaintextA,
    );
    await expect(
      decryptWithFileKey(new Uint8Array(encryptedB.ciphertext), fileKeyA),
    ).rejects.toMatchObject({ code: 'decryption_failed' });

    expect(
      (
        await request(`/drives/${driveId}/shares`, readToken, 'POST', {
          path: '/sharing/a.txt',
        })
      ).status,
    ).toBe(403);
    expect((await request(`/drives/${otherDriveId}/shares`, shareToken, 'GET')).status).toBe(403);
    for (const expiresAt of [
      new Date(Date.now() + 30_000).toISOString(),
      new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString(),
    ]) {
      expect(
        (
          await request(`/drives/${driveId}/shares`, shareToken, 'POST', {
            path: '/sharing/a.txt',
            expiresAt,
          })
        ).status,
      ).toBe(400);
    }
    expect((await handlePublicShareRequest('invalid')).status).toBe(404);

    const createdResponse = await request(`/drives/${driveId}/shares`, shareToken, 'POST', {
      path: '/sharing/a.txt',
    });
    expect(createdResponse.status).toBe(201);
    const created = await json(createdResponse);
    expect(created.id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    const shareId = created.id as string;
    const publicResponse = await handlePublicShareRequest(shareId);
    expect(publicResponse.status).toBe(200);
    const publicBody = await json(publicResponse);
    expect(publicBody.name).toBe('a.txt');
    expect(new URL(publicBody.downloadUrl as string).searchParams.get('X-Amz-Expires')).toBe('60');
    const listed = await json(await request(`/drives/${driveId}/shares`, shareToken));
    expect(listed.items.some((item: { id: string }) => item.id === shareId)).toBe(true);
    const downloaded = await fetch(publicBody.downloadUrl as string);
    expect(
      await decryptWithFileKey(new Uint8Array(await downloaded.arrayBuffer()), fileKeyA),
    ).toEqual(plaintextA);

    const revokedOnce = await request(`/drives/${driveId}/shares/${shareId}`, shareToken, 'DELETE');
    const revokedAt = (await json(revokedOnce)).revokedAt;
    const revokedTwice = await request(
      `/drives/${driveId}/shares/${shareId}`,
      shareToken,
      'DELETE',
    );
    expect((await json(revokedTwice)).revokedAt).toBe(revokedAt);
    const revoked = await handlePublicShareRequest(shareId);
    expect(revoked.status).toBe(410);
    expect((await json(revoked)).error.code).toBe('share_revoked');

    const expiring = await json(
      await request(`/drives/${driveId}/shares`, shareToken, 'POST', {
        path: '/sharing/a.txt',
        expiresAt: new Date(Date.now() + 90_000).toISOString(),
      }),
    );
    await pool.query(
      `UPDATE shares
          SET created_at = now() - interval '2 seconds',
              expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [expiring.id],
    );
    const expired = await handlePublicShareRequest(expiring.id as string);
    expect(expired.status).toBe(410);
    expect((await json(expired)).error.code).toBe('share_expired');

    const unavailable = await json(
      await request(`/drives/${driveId}/shares`, shareToken, 'POST', { path: '/sharing/a.txt' }),
    );
    await request(`/drives/${driveId}/delete`, shareToken, 'POST', { path: '/sharing/a.txt' });
    const trashed = await handlePublicShareRequest(unavailable.id as string);
    expect(trashed.status).toBe(410);
    expect((await json(trashed)).error.code).toBe('share_unavailable');
    const trashedShare = (
      await json(await request(`/drives/${driveId}/shares`, shareToken))
    ).items.find((item: { id: string }) => item.id === unavailable.id);
    expect(trashedShare).toMatchObject({ status: 'unavailable' });
    const missing = await handlePublicShareRequest(randomUUID().replaceAll('-', '_').slice(0, 22));
    expect(missing.status).toBe(404);
    expect((await json(missing)).error.message).toBe('This share link does not exist.');

    const stored = await pool.query(
      `SELECT (SELECT COALESCE(json_agg(shares), '[]'::json) FROM shares WHERE drive_id = $1) AS shares,
              (SELECT COALESCE(json_agg(audit_events), '[]'::json) FROM audit_events
                WHERE account_id = (SELECT account_id FROM drives WHERE id = $1)
                  AND action LIKE 'share.%') AS events`,
      [driveId],
    );
    expect(
      (stored.rows[0].events as Array<{ action: string; outcome: string }>).some(
        (event) => event.action === 'share.access' && event.outcome === 'success',
      ),
    ).toBe(true);
    expect(JSON.stringify(stored.rows[0]).includes(fileKeyA)).toBe(false);
    expect(JSON.stringify(stored.rows[0]).includes(driveKey)).toBe(false);
    void uploadedA;
  });

  it('allows write-only commits and delete-only deletes without granting read', async () => {
    const written = await uploadCommit(
      writeOnlyToken,
      driveId,
      '/write-only.bin',
      Buffer.from('write-only-data'),
    );
    expect(written.response.status).toBe(201);
    expect(
      (await request(`/drives/${driveId}/get?path=%2Fwrite-only.bin`, writeOnlyToken)).status,
    ).toBe(403);
    await uploadCommit(writeToken, driveId, '/delete-only.bin', Buffer.from('delete-me'));
    expect(
      (
        await request(`/drives/${driveId}/delete`, deleteOnlyToken, 'POST', {
          path: '/delete-only.bin',
        })
      ).status,
    ).toBe(200);
    expect(
      (await request(`/drives/${driveId}/get?path=%2Fdelete-only.bin`, deleteOnlyToken)).status,
    ).toBe(403);
    const scopedDrives = await json(await request('/drives?limit=1', readToken));
    expect(scopedDrives.items.map((drive: { id: string }) => drive.id)).toContain(driveId);
  });

  it('restoring a trashed file at its current version is an undelete: no copy, no new version, no quota check', async () => {
    const o = await fixture('undel', 'undel-agent', 'undel-drive', [
      'read',
      'write',
      'delete',
      'share',
    ]);
    const api = (op: string, body: Record<string, unknown>) =>
      request(`/drives/${o.driveId}/${op}`, o.token, 'POST', body);
    const counts = async () =>
      (
        await pool.query(
          `SELECT (SELECT count(*)::int FROM versions WHERE drive_id = $1) AS versions,
                  (SELECT count(*)::int FROM file_events WHERE drive_id = $1 AND operation = 'restore') AS restores`,
          [o.driveId],
        )
      ).rows[0] as { versions: number; restores: number };
    const upload = await uploadCommit(o.token, o.driveId, '/u/a.bin', Buffer.from('undelete-me'));
    const versionId = upload.body.version.id as string;
    const share = await json(
      await request(`/drives/${o.driveId}/shares`, o.token, 'POST', { path: '/u/a.bin' }),
    );
    const shareStatus = async () =>
      (await json(await request(`/drives/${o.driveId}/shares`, o.token))).items.find(
        (item: { id: string }) => item.id === share.id,
      ).status;
    const state = async () =>
      (
        await pool.query('SELECT current_version_id, deleted_at FROM files WHERE drive_id = $1', [
          o.driveId,
        ])
      ).rows[0];

    // Live file: restore with no versionId is a no-op.
    const live = await api('restore', { path: '/u/a.bin' });
    expect(live.status).toBe(200);
    expect((await json(live)).version.id).toBe(versionId);
    expect(await counts()).toEqual({ versions: 1, restores: 0 });

    // Trash, fill the drive to its quota, then restore: still succeeds.
    expect((await api('delete', { path: '/u/a.bin' })).status).toBe(200);
    expect(await shareStatus()).toBe('unavailable');
    await pool.query('UPDATE drives SET quota_bytes = 1 WHERE id = $1', [o.driveId]);
    const undone = await api('restore', { path: '/u/a.bin' });
    expect(undone.status).toBe(200);
    expect((await json(undone)).version.id).toBe(versionId);
    expect(await counts()).toEqual({ versions: 1, restores: 1 });
    expect(await state()).toMatchObject({ current_version_id: versionId, deleted_at: null });
    const events = await pool.query(
      "SELECT version_id FROM file_events WHERE drive_id = $1 AND operation = 'restore'",
      [o.driveId],
    );
    expect(events.rows.map((r) => r.version_id)).toEqual([versionId]);
    const listed = await json(await request(`/drives/${o.driveId}/list?prefix=%2Fu`, o.token));
    expect(listed.items.map((i: { path: string }) => i.path)).toContain('/u/a.bin');
    expect(await shareStatus()).toBe('active');

    // Explicit versionId equal to the current version behaves the same.
    await api('delete', { path: '/u/a.bin' });
    const explicit = await api('restore', { path: '/u/a.bin', versionId });
    expect(explicit.status).toBe(200);
    expect(await counts()).toEqual({ versions: 1, restores: 2 });
    expect((await state()).deleted_at).toBeNull();

    // Another account cannot undelete in this drive.
    await api('delete', { path: '/u/a.bin' });
    const stranger = await fixture('undel2', 'undel2-agent', 'undel2-drive', ['read', 'write']);
    const foreign = await request(`/drives/${o.driveId}/restore`, stranger.token, 'POST', {
      path: '/u/a.bin',
    });
    expect([403, 404]).toContain(foreign.status);
    expect((await state()).deleted_at).not.toBeNull();
    // A read-only key is refused.
    const ro = key();
    await pool.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'ro',$3,$4::uuid[],ARRAY['read']::text[])`,
      [o.accountId, o.agentId, tokenHash(ro), [o.driveId]],
    );
    expect(
      (await request(`/drives/${o.driveId}/restore`, ro, 'POST', { path: '/u/a.bin' })).status,
    ).toBe(403);
    expect((await state()).deleted_at).not.toBeNull();
    expect((await api('restore', { path: '/u/a.bin' })).status).toBe(200);
  });

  it('restoring an older version still creates a new current version', async () => {
    const o = await fixture('older', 'older-agent', 'older-drive', ['read', 'write', 'delete']);
    const first = await uploadCommit(o.token, o.driveId, '/o/a.bin', Buffer.from('one'));
    const firstId = first.body.version.id as string;
    await uploadCommit(o.token, o.driveId, '/o/a.bin', Buffer.from('two'));
    const res = await request(`/drives/${o.driveId}/restore`, o.token, 'POST', {
      path: '/o/a.bin',
      versionId: firstId,
    });
    expect(res.status).toBe(201);
    const newId = (await json(res)).version.id as string;
    expect(newId).not.toBe(firstId);
    const row = await pool.query('SELECT current_version_id FROM files WHERE drive_id = $1', [
      o.driveId,
    ]);
    expect(row.rows[0].current_version_id).toBe(newId);
  });

  it('limits writes, moves, copies, deletes and restores to write_paths while reads stay drive-wide', async () => {
    const owner = await fixture('wp', 'wp-agent', 'wp-drive', ['manage']);
    const create = (writePaths: unknown) =>
      request('/keys', owner.token, 'POST', {
        agentId: owner.agentId,
        label: 'limited',
        driveIds: [owner.driveId],
        scopes: ['read', 'write', 'delete'],
        writePaths,
      });
    for (const bad of [['/'], ['inbox'], ['/a/'], Array.from({ length: 17 }, (_, i) => `/p${i}`)])
      expect((await create(bad)).status).toBe(400);
    const created = await json(await create(['/inbox/x', '/inbox/x']));
    expect(created.write_paths).toEqual(['/inbox/x']);
    const token = created.token as string;
    expect((await json(await request('/whoami', token))).writePaths).toEqual(['/inbox/x']);
    const listed = await json(await request('/keys', owner.token));
    expect(listed.items.find((k: { id: string }) => k.id === created.id).write_paths).toEqual([
      '/inbox/x',
    ]);

    const denied = async (response: Response) => {
      expect(response.status).toBe(403);
      expect((await json(response)).error.message).toBe(
        'The API key may only write under /inbox/x.',
      );
    };
    const bytes = Buffer.from('limited');
    expect(
      (await uploadCommit(token, owner.driveId, '/inbox/x/a.txt', bytes)).response.status,
    ).toBe(201);
    for (const path of ['/inbox/xy/a.txt', '/outputs/a.txt'])
      await denied(
        await request(`/drives/${owner.driveId}/put`, token, 'POST', {
          path,
          ciphertextSize: 1,
          wrappedKey: 'opaque-wrapped-key',
        }),
      );
    const post = (op: string, body: Record<string, unknown>) =>
      request(`/drives/${owner.driveId}/${op}`, token, 'POST', body);
    // A file outside the prefix, written by an unrestricted key of the same drive.
    const wide = key();
    await pool.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'wide',$3,$4::uuid[],ARRAY['read','write','delete']::text[])`,
      [owner.accountId, owner.agentId, tokenHash(wide), [owner.driveId]],
    );
    await uploadCommit(wide, owner.driveId, '/outputs/o.txt', bytes);
    await denied(await post('move', { path: '/inbox/x/a.txt', destinationPath: '/outputs/m.txt' }));
    await denied(await post('move', { path: '/outputs/o.txt', destinationPath: '/inbox/x/m.txt' }));
    expect(
      (await post('move', { path: '/inbox/x/a.txt', destinationPath: '/inbox/x/b.txt' })).status,
    ).toBe(200);
    expect(
      (await post('copy', { path: '/outputs/o.txt', destinationPath: '/inbox/x/c.txt' })).status,
    ).toBe(201);
    await denied(await post('copy', { path: '/inbox/x/c.txt', destinationPath: '/outputs/c.txt' }));
    await denied(await post('delete', { path: '/outputs/o.txt' }));
    expect((await post('delete', { path: '/inbox/x/c.txt' })).status).toBe(200);
    expect((await uploadCommit(token, owner.driveId, '/inbox/x', bytes)).response.status).toBe(201);
    await request(`/drives/${owner.driveId}/delete`, wide, 'POST', { path: '/outputs/o.txt' });
    await denied(await post('restore', { path: '/outputs/o.txt' }));
    // Reads are not path-limited.
    await uploadCommit(wide, owner.driveId, '/outputs/r.txt', bytes);
    expect(
      (await request(`/drives/${owner.driveId}/get?path=%2Foutputs%2Fr.txt`, token)).status,
    ).toBe(200);
  });

  it('blocks writes at the spend cap while preserving reads and audits rate-limit responses', async () => {
    await uploadCommit(
      writeToken,
      driveId,
      '/spend-cap-readable.bin',
      Buffer.from('read remains available'),
    );
    const restoreSource = await uploadCommit(
      writeToken,
      driveId,
      '/spend-cap-restore.bin',
      Buffer.from('restore is still a write'),
    );
    // A second version, so restoring the first is a copy (an undelete of the current version is free).
    await uploadCommit(
      writeToken,
      driveId,
      '/spend-cap-restore.bin',
      Buffer.from('restore current version'),
    );
    const stagedResponse = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
      path: '/spend-cap-commit.bin',
      ciphertextSize: 1,
      wrappedKey: 'opaque',
    });
    const staged = await json(stagedResponse);
    const stagedUpload = await fetch(staged.uploadUrl as string, {
      method: 'PUT',
      body: new Uint8Array([42]),
    });
    expect(stagedUpload.ok).toBe(true);
    const accountId = (await pool.query('SELECT account_id FROM drives WHERE id = $1', [driveId]))
      .rows[0].account_id as string;
    await pool.query(
      `INSERT INTO billing_accounts (account_id, spend_cap_cents)
       VALUES ($1, 0)
       ON CONFLICT (account_id) DO UPDATE SET spend_cap_cents = 0`,
      [accountId],
    );
    const read = await request(`/drives/${driveId}/get?path=%2Fspend-cap-readable.bin`, writeToken);
    expect(read.status).toBe(200);
    const blocked = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
      path: '/spend-cap-blocked.bin',
      ciphertextSize: 1,
      wrappedKey: 'opaque',
    });
    expect(blocked.status).toBe(402);
    expect(
      (
        await request(`/drives/${driveId}/copy`, writeToken, 'POST', {
          path: '/spend-cap-readable.bin',
          destinationPath: '/spend-cap-copy.bin',
        })
      ).status,
    ).toBe(402);
    expect(
      (
        await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
          intentId: staged.intentId,
        })
      ).status,
    ).toBe(402);
    expect(
      (
        await request(`/drives/${driveId}/delete`, writeToken, 'POST', {
          path: '/spend-cap-restore.bin',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(`/drives/${driveId}/restore`, writeToken, 'POST', {
          path: '/spend-cap-restore.bin',
          versionId: (restoreSource.body.version as Record<string, unknown>).id,
        })
      ).status,
    ).toBe(402);
    await pool.query('UPDATE billing_accounts SET spend_cap_cents = NULL WHERE account_id = $1', [
      accountId,
    ]);

    const rateToken = key();
    const rateKey = (
      await pool.query(
        `INSERT INTO api_keys (account_id, agent_id, label, token_hash, drive_ids, scopes)
         VALUES ($1,$2,'rate-limit-integration',$3,$4::uuid[],ARRAY['read']::text[])
         RETURNING id`,
        [accountId, writeAgentId, tokenHash(rateToken), [driveId]],
      )
    ).rows[0].id as string;
    vi.stubEnv('API_KEY_REQUESTS_PER_MINUTE', '1');
    try {
      expect((await request('/whoami', rateToken)).status).toBe(200);
      const limited = await request('/whoami', rateToken);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
      const audit = await pool.query(
        `SELECT action, outcome, error_code, http_status FROM audit_events
          WHERE api_key_id = $1 AND error_code = 'rate_limited' AND http_status = 429
          ORDER BY created_at DESC LIMIT 1`,
        [rateKey],
      );
      expect(audit.rows[0]).toMatchObject({
        action: 'whoami.read',
        outcome: 'failure',
        error_code: 'rate_limited',
        http_status: 429,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    await pool.query('DELETE FROM api_keys WHERE id = $1', [rateKey]);
  });

  it('enforces the free retained-version allowance and serializes cross-drive reservations', async () => {
    const overLimit = await fixture('phase6-free-overage', 'writer', 'drive', ['read', 'write']);
    await pool.query('UPDATE drives SET quota_bytes = $2 WHERE id = $1', [
      overLimit.driveId,
      (6n * 1024n ** 3n).toString(),
    ]);
    const syntheticFile = (
      await pool.query('INSERT INTO files (drive_id, path) VALUES ($1,$2) RETURNING id', [
        overLimit.driveId,
        '/synthetic-retained.bin',
      ])
    ).rows[0].id as string;
    const freeAllowance = (5n * 1024n ** 3n).toString();
    await pool.query(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1,$2,$3,$4,'synthetic-metadata',$5)`,
      [
        syntheticFile,
        overLimit.driveId,
        `synthetic/${randomUUID()}`,
        freeAllowance,
        overLimit.agentId,
      ],
    );
    const rejected = await request(`/drives/${overLimit.driveId}/put`, overLimit.token, 'POST', {
      path: '/blocked-by-retained-versions.bin',
      ciphertextSize: 1,
      wrappedKey: 'opaque',
    });
    expect(rejected.status).toBe(402);
    expect((await json(rejected)).error.upgradeUrl).toContain('/console/billing');

    const reserving = await fixture('phase6-reservations', 'writer', 'first-drive', [
      'read',
      'write',
    ]);
    const secondDriveId = (
      await pool.query('INSERT INTO drives (account_id, name) VALUES ($1,$2) RETURNING id', [
        reserving.accountId,
        `second-drive-${randomUUID()}`,
      ])
    ).rows[0].id as string;
    await pool.query(
      'UPDATE api_keys SET drive_ids = array_append(drive_ids, $1::uuid) WHERE token_hash = $2',
      [secondDriveId, tokenHash(reserving.token)],
    );
    const reservationFile = (
      await pool.query('INSERT INTO files (drive_id, path) VALUES ($1,$2) RETURNING id', [
        reserving.driveId,
        '/synthetic-near-limit.bin',
      ])
    ).rows[0].id as string;
    const almostFiveGiB = (5n * 1024n ** 3n - 256n * 1024n ** 2n).toString();
    await pool.query(
      `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id)
       VALUES ($1,$2,$3,$4,'synthetic-metadata',$5)`,
      [
        reservationFile,
        reserving.driveId,
        `synthetic/${randomUUID()}`,
        almostFiveGiB,
        reserving.agentId,
      ],
    );
    const size = 200 * 1024 * 1024;
    const results = await Promise.all([
      request(`/drives/${reserving.driveId}/put`, reserving.token, 'POST', {
        path: '/reservation-a.bin',
        ciphertextSize: size,
        wrappedKey: 'opaque',
      }),
      request(`/drives/${secondDriveId}/put`, reserving.token, 'POST', {
        path: '/reservation-b.bin',
        ciphertextSize: size,
        wrappedKey: 'opaque',
      }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 402]);
    const pending = await pool.query(
      'SELECT COALESCE(sum(ciphertext_size),0)::text AS bytes FROM upload_intents WHERE account_id = $1 AND committed_version_id IS NULL',
      [reserving.accountId],
    );
    expect(pending.rows[0].bytes).toBe(String(size));
  });

  it('treats percent and underscore in list prefixes literally', async () => {
    await uploadCommit(writeToken, driveId, '/literal%_marker/file.bin', Buffer.from('literal'));
    await uploadCommit(writeToken, driveId, '/literalXXmarker/other.bin', Buffer.from('wildcard'));
    const result = await json(
      await request(
        `/drives/${driveId}/list?prefix=${encodeURIComponent('/literal%_marker')}`,
        writeToken,
      ),
    );
    expect(result.items.map((item: { path: string }) => item.path)).toEqual([
      '/literal%_marker/file.bin',
    ]);
  });

  it('attributes a derived version to its current agent, machine, and user', async () => {
    await uploadCommit(writeToken, driveId, '/attribution-source.bin', Buffer.from('source'));
    const copied = await request(
      `/drives/${driveId}/copy`,
      copyToken,
      'POST',
      {
        path: '/attribution-source.bin',
        destinationPath: '/attributed-copy.bin',
        userId: 'actor-user',
      },
      { 'x-agent-drive-machine': 'copy-machine' },
    );
    expect(copied.status).toBe(201);
    const versionId = (await json(copied)).version.id as string;
    const version = await pool.query(
      `SELECT v.agent_id,v.machine_id,v.user_id,m.name FROM versions v
       JOIN machines m ON m.id = v.machine_id WHERE v.id = $1`,
      [versionId],
    );
    expect(version.rows[0]).toMatchObject({
      agent_id: copyAgentId,
      user_id: 'actor-user',
      name: 'copy-machine',
    });
    const recent = (await json(
      await request(`/drives/${driveId}/recent?limit=100`, copyToken),
    )) as { items: RecentFileEvent[] };
    expect(
      recent.items.find(
        (event) => event.operation === 'copy' && event.path === '/attributed-copy.bin',
      ),
    ).toMatchObject({
      versionId,
      agentId: copyAgentId,
      machineId: expect.any(String),
      userId: 'actor-user',
    });
  });

  it('uses an ETag precondition when copying a staged upload', async () => {
    const intentResponse = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
      path: '/etag-precondition.bin',
      ciphertextSize: 5,
      wrappedKey: 'opaque',
    });
    const intent = await json(intentResponse);
    await fetch(intent.uploadUrl, { method: 'PUT', body: Buffer.from('bytes') });
    const staged = await pool.query('SELECT staging_key FROM upload_intents WHERE id = $1', [
      intent.intentId,
    ]);
    const sourceKey = staged.rows[0].staging_key as string;
    const info = await objectInfo(sourceKey);
    await expect(
      copyObject(sourceKey, `test-etag/${randomUUID()}`, '"deliberately-wrong"'),
    ).rejects.toThrow();
    expect(info.etag).toEqual(expect.any(String));
  });

  it('allows only one conditional writer from the same base version', async () => {
    const initial = await uploadCommit(writeToken, driveId, '/concurrent.bin', Buffer.from('base'));
    const baseVersionId = initial.body.version.id as string;
    const prepare = async (bytes: string) => {
      const intentResponse = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
        path: '/concurrent.bin',
        ciphertextSize: Buffer.byteLength(bytes),
        wrappedKey: 'opaque',
        ifVersionId: baseVersionId,
      });
      const intent = await json(intentResponse);
      const upload = await fetch(intent.uploadUrl, { method: 'PUT', body: Buffer.from(bytes) });
      expect(upload.ok).toBe(true);
      return intent.intentId as string;
    };
    const [firstIntent, secondIntent] = await Promise.all([
      prepare('writer-a'),
      prepare('writer-b'),
    ]);
    const commits = await Promise.all(
      [firstIntent, secondIntent].map((intentId) =>
        request(`/drives/${driveId}/commit`, writeToken, 'POST', { intentId }),
      ),
    );
    expect(commits.map((item) => item.status).sort()).toEqual([201, 409]);
    const loser = commits.find((item) => item.status === 409)!;
    const winnerId = (await json(commits.find((item) => item.status === 201)!)).version.id;
    expect((await json(loser)).error).toMatchObject({
      code: 'conflict',
      state: 'changed',
      currentVersionId: winnerId,
    });
  });

  it('a conditional write cannot revive a trashed file, and conflicts say exists, changed, trashed, or absent', async () => {
    const prepareCommit = async (path: string, extra: Record<string, unknown>) => {
      const intent = await json(
        await request(`/drives/${driveId}/put`, writeToken, 'POST', {
          path,
          ciphertextSize: 3,
          wrappedKey: 'opaque',
          ...extra,
        }),
      );
      const upload = await fetch(intent.uploadUrl, { method: 'PUT', body: Buffer.from('abc') });
      expect(upload.ok).toBe(true);
      const response = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
        intentId: intent.intentId,
      });
      return { status: response.status, body: await json(response) };
    };
    const path = '/state-conflicts.bin';
    const first = await uploadCommit(writeToken, driveId, path, Buffer.from('one'));
    const v1 = first.body.version.id as string;
    const exists = await prepareCommit(path, { ifVersionId: null });
    expect(exists.status).toBe(409);
    expect(exists.body.error).toMatchObject({
      state: 'exists',
      message: 'The file already exists.',
      currentVersionId: v1,
    });
    const absent = await prepareCommit('/state-absent.bin', { ifVersionId: v1 });
    expect(absent.status).toBe(409);
    expect(absent.body.error).toMatchObject({ state: 'absent', currentVersionId: null });
    const stale = await json(
      await request(`/drives/${driveId}/put`, writeToken, 'POST', {
        path,
        ciphertextSize: 3,
        wrappedKey: 'opaque',
        ifVersionId: v1,
      }),
    );
    await fetch(stale.uploadUrl, { method: 'PUT', body: Buffer.from('abc') });
    const create = await json(
      await request(`/drives/${driveId}/put`, writeToken, 'POST', {
        path,
        ciphertextSize: 3,
        wrappedKey: 'opaque',
        ifVersionId: null,
      }),
    );
    await fetch(create.uploadUrl, { method: 'PUT', body: Buffer.from('abc') });
    expect((await request(`/drives/${driveId}/delete`, writeToken, 'POST', { path })).status).toBe(
      200,
    );
    const commit = (intentId: string) =>
      request(`/drives/${driveId}/commit`, writeToken, 'POST', { intentId });
    const trashedVersion = await commit(stale.intentId);
    expect(trashedVersion.status).toBe(409);
    expect((await json(trashedVersion)).error).toMatchObject({
      state: 'trashed',
      currentVersionId: v1,
    });
    const trashedCreate = await commit(create.intentId);
    expect(trashedCreate.status).toBe(409);
    expect((await json(trashedCreate)).error).toMatchObject({
      state: 'trashed',
      currentVersionId: v1,
    });
    const versions = await pool.query(
      'SELECT count(*)::int AS n FROM versions v JOIN files f ON f.id = v.file_id WHERE f.drive_id = $1 AND f.path = $2',
      [driveId, path],
    );
    expect(versions.rows[0].n).toBe(1);
    const files = await pool.query(
      'SELECT deleted_at FROM files WHERE drive_id = $1 AND path = $2',
      [driveId, path],
    );
    expect(files.rows[0].deleted_at).not.toBeNull();
  });

  it('allows an explicit create over an unchanged trashed path and preserves prior versions', async () => {
    const path = `/create-after-trash-${randomUUID()}.bin`;
    const original = await uploadCommit(writeToken, driveId, path, Buffer.from('original'));
    const originalVersionId = original.body.version.id as string;
    const livePathOptIn = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
      path,
      ciphertextSize: 10,
      wrappedKey: 'opaque',
      ifVersionId: null,
      allowTrashedCreate: true,
    });
    expect(livePathOptIn.status).toBe(409);
    expect((await json(livePathOptIn)).error).toMatchObject({
      state: 'exists',
      currentVersionId: originalVersionId,
    });
    expect((await request(`/drives/${driveId}/delete`, writeToken, 'POST', { path })).status).toBe(
      200,
    );

    const prepare = async (allowTrashedCreate: boolean, bytes: string) => {
      const intentResponse = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
        path,
        ciphertextSize: Buffer.byteLength(bytes),
        wrappedKey: 'opaque',
        ifVersionId: null,
        ...(allowTrashedCreate ? { allowTrashedCreate: true } : {}),
      });
      expect(intentResponse.status).toBe(201);
      const intent = await json(intentResponse);
      const uploaded = await fetch(intent.uploadUrl, { method: 'PUT', body: Buffer.from(bytes) });
      expect(uploaded.ok).toBe(true);
      return intent.intentId as string;
    };

    const strictIntent = await prepare(false, 'strict create');
    const allowedIntent = await prepare(true, 'first replacement');
    const persistedIntent = await pool.query(
      'SELECT conditional_mode,base_version_id FROM upload_intents WHERE id=$1',
      [allowedIntent],
    );
    expect(persistedIntent.rows[0]).toEqual({
      conditional_mode: 'create',
      base_version_id: originalVersionId,
    });

    const strictCommit = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: strictIntent,
    });
    expect(strictCommit.status).toBe(409);
    expect((await json(strictCommit)).error).toMatchObject({
      state: 'trashed',
      currentVersionId: originalVersionId,
    });

    const firstReplacement = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: allowedIntent,
    });
    expect(firstReplacement.status).toBe(201);
    const firstReplacementVersionId = (await json(firstReplacement)).version.id as string;

    const redelete = await request(`/drives/${driveId}/delete`, writeToken, 'POST', { path });
    expect(redelete.status).toBe(200);
    const staleIntent = await prepare(true, 'stale replacement');
    const concurrent = await uploadCommit(
      writeToken,
      driveId,
      path,
      Buffer.from('concurrent write'),
    );
    const concurrentVersionId = concurrent.body.version.id as string;
    expect((await request(`/drives/${driveId}/delete`, writeToken, 'POST', { path })).status).toBe(
      200,
    );
    const staleCommit = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: staleIntent,
    });
    expect(staleCommit.status).toBe(409);
    expect((await json(staleCommit)).error).toMatchObject({
      state: 'changed',
      currentVersionId: concurrentVersionId,
    });

    const repeatedIntent = await prepare(true, 'second replacement');
    const repeatedCommit = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: repeatedIntent,
    });
    expect(repeatedCommit.status).toBe(201);
    const repeatedVersionId = (await json(repeatedCommit)).version.id as string;
    expect(repeatedVersionId).not.toBe(firstReplacementVersionId);

    const history = await pool.query(
      `SELECT v.id FROM versions v JOIN files f ON f.id=v.file_id
        WHERE f.drive_id=$1 AND f.path=$2 ORDER BY v.created_at`,
      [driveId, path],
    );
    expect(history.rows.map((row) => row.id)).toEqual([
      originalVersionId,
      firstReplacementVersionId,
      concurrentVersionId,
      repeatedVersionId,
    ]);
    const current = await pool.query(
      'SELECT current_version_id,deleted_at FROM files WHERE drive_id=$1 AND path=$2',
      [driveId, path],
    );
    expect(current.rows[0]).toEqual({ current_version_id: repeatedVersionId, deleted_at: null });
  });

  it('does not let an opted-in absent-path intent replace a new live file', async () => {
    const path = `/create-absent-race-${randomUUID()}.bin`;
    const prepare = async (allowTrashedCreate: boolean, bytes: string) => {
      const intentResponse = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
        path,
        ciphertextSize: Buffer.byteLength(bytes),
        wrappedKey: 'opaque',
        ifVersionId: null,
        ...(allowTrashedCreate ? { allowTrashedCreate: true } : {}),
      });
      expect(intentResponse.status).toBe(201);
      const intent = await json(intentResponse);
      const uploaded = await fetch(intent.uploadUrl, { method: 'PUT', body: Buffer.from(bytes) });
      expect(uploaded.ok).toBe(true);
      return intent.intentId as string;
    };
    const optedIntent = await prepare(true, 'opted-in bytes');
    const strictIntent = await prepare(false, 'first live bytes');

    const strictCommit = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: strictIntent,
    });
    expect(strictCommit.status).toBe(201);
    const liveVersionId = (await json(strictCommit)).version.id as string;
    const optedCommit = await request(`/drives/${driveId}/commit`, writeToken, 'POST', {
      intentId: optedIntent,
    });
    expect(optedCommit.status).toBe(409);
    expect((await json(optedCommit)).error).toMatchObject({
      state: 'exists',
      currentVersionId: liveVersionId,
    });
    const current = await pool.query(
      'SELECT current_version_id,deleted_at FROM files WHERE drive_id=$1 AND path=$2',
      [driveId, path],
    );
    expect(current.rows[0]).toEqual({ current_version_id: liveVersionId, deleted_at: null });
  });

  it('requires the explicit null create precondition for allowTrashedCreate', async () => {
    const path = `/invalid-trashed-create-${randomUUID()}.bin`;
    for (const body of [
      { path, ciphertextSize: 1, wrappedKey: 'opaque', allowTrashedCreate: true },
      {
        path,
        ciphertextSize: 1,
        wrappedKey: 'opaque',
        ifVersionId: randomUUID(),
        allowTrashedCreate: true,
      },
      { path, ciphertextSize: 1, wrappedKey: 'opaque', ifVersionId: null, allowTrashedCreate: 1 },
    ]) {
      expect((await request(`/drives/${driveId}/put`, writeToken, 'POST', body)).status).toBe(400);
    }
  });

  it('rejects an upload intent that would exceed an explicit drive quota', async () => {
    const intent = await request(`/drives/${quotaDriveId}/put`, writeToken, 'POST', {
      path: '/too-large.bin',
      ciphertextSize: 5,
      wrappedKey: 'opaque',
    });
    expect(intent.status).toBe(413);
    expect((await json(intent)).error.code).toBe('quota_exceeded');
  });

  it('commits a put for a Free account with a storage limit override that a plain Free account cannot', async () => {
    const seed = async (label: string) => {
      const f = await fixture(label, `${label}-agent`, `${label}-drive`, ['read', 'write']);
      const file = await pool.query(
        'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
        [f.driveId, `/${label}-seeded`],
      );
      await pool.query(
        `INSERT INTO versions (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
         VALUES ($1,$2,$3,$4,'synthetic-quota-metadata',$5)`,
        [
          file.rows[0].id,
          f.driveId,
          `objects/${f.accountId}/${f.driveId}/${randomUUID()}`,
          (5n * GIB).toString(),
          f.agentId,
        ],
      );
      return f;
    };
    const plain = await seed('override-plain');
    const boosted = await seed('override-boosted');
    await pool.query(
      `INSERT INTO billing_accounts (account_id,storage_limit_bytes) VALUES ($1,$2)
       ON CONFLICT (account_id) DO UPDATE SET storage_limit_bytes = $2`,
      [boosted.accountId, (100n * GIB).toString()],
    );

    // The identical write is refused at the Free plan's 5 GiB …
    const denied = await request(`/drives/${plain.driveId}/put`, plain.token, 'POST', {
      path: '/blocked.bin',
      ciphertextSize: 16,
      wrappedKey: 'opaque-wrapped-key',
    });
    expect(denied.status).toBe(402);
    expect((await json(denied)).error.limit).toBe('storage');

    // … but goes end to end under the account's 100 GiB override.
    const committed = await uploadCommit(
      boosted.token,
      boosted.driveId,
      `/override-${randomUUID()}.bin`,
      Buffer.from('override ciphertext'),
    );
    expect(committed.response.status).toBe(201);
    expect(committed.body.version.id).toEqual(expect.any(String));

    expect((await billingSummary(boosted.accountId)).limits.storageBytes).toBe(
      (100n * GIB).toString(),
    );
  });

  it('enforces scopes, tenants, revocation, validation, management and immutable staging', async () => {
    expect(
      (
        await request(`/drives/${driveId}/put`, readToken, 'POST', {
          path: '/nope',
          ciphertextSize: 1,
          wrappedKey: 'x',
        })
      ).status,
    ).toBe(403);
    expect((await request(`/drives/${otherDriveId}/get?path=%2Fnope`, writeToken)).status).toBe(
      403,
    );
    for (const [operation, body] of [
      ['put', { path: '/denied', ciphertextSize: 1, wrappedKey: 'x' }],
      ['copy', { path: '/nope', destinationPath: '/copy' }],
      ['restore', { path: '/nope' }],
    ] as const) {
      expect(
        (await request(`/drives/${otherDriveId}/${operation}`, writeToken, 'POST', body)).status,
      ).toBe(403);
    }
    expect((await request('/whoami', key())).status).toBe(401);
    expect((await request('/whoami', otherToken)).status).toBe(200);
    const invalid = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
      path: '/../bad',
      ciphertextSize: 1,
      wrappedKey: 'x',
    });
    expect(invalid.status).toBe(400);
    expect((await json(invalid)).error.code).toBe('validation_error');
    expect(invalid.headers.get('cache-control')).toBe('no-store');
    expect((await request('/whoami/attacker-text', writeToken)).status).toBe(404);
    expect((await request(`/drives/${driveId}/list/extra`, writeToken)).status).toBe(404);
    expect((await request('/whoami', key(), 'GET')).status).toBe(401);
    expect((await request('/whoami', revokedToken)).status).toBe(401);
    expect((await request('/whoami', writeToken)).status).toBe(200);
  });

  it('rejects query strings larger than the configured maximum', async () => {
    const result = await request(`/whoami?${'x'.repeat(MAX_QUERY_LENGTH + 1)}`, writeToken);
    expect(result.status).toBe(400);
    expect((await json(result)).error.code).toBe('validation_error');
  });

  it('creates and revokes a key through HTTP management routes', async () => {
    const manager = await json(await request('/whoami', manageToken));
    const agent = await request('/agents', manageToken, 'POST', {
      name: `api-agent-${randomUUID()}`,
    });
    expect(agent.status).toBe(200);
    const agentId = (await json(agent)).id as string;
    const agentsPage = await json(await request('/agents?limit=1', manageToken));
    expect(agentsPage.items).toHaveLength(1);
    expect(agentsPage.nextCursor).toEqual(expect.any(String));
    const agentsNext = await json(
      await request(
        `/agents?limit=1&cursor=${encodeURIComponent(agentsPage.nextCursor)}`,
        manageToken,
      ),
    );
    expect(agentsNext.items).toHaveLength(1);
    const drive = await request('/drives', manageToken, 'POST', {
      name: `api-drive-${randomUUID()}`,
    });
    expect(drive.status).toBe(200);
    const driveId = (await json(drive)).id as string;
    const created = await request('/keys', manageToken, 'POST', {
      agentId,
      label: 'api-created',
      driveIds: [driveId, driveId],
      scopes: ['read'],
    });
    expect(created.status).toBe(201);
    const delegating = await request('/keys', manageToken, 'POST', {
      agentId,
      label: 'api-delegate',
      driveIds: [driveId],
      scopes: ['read', 'delegate'],
    });
    expect(delegating.status).toBe(201);
    expect((await json(await request('/whoami', (await json(delegating)).token))).scopes).toEqual([
      'read',
      'delegate',
    ]);
    const keysPage = await json(await request('/keys?limit=1', manageToken));
    expect(keysPage.items).toHaveLength(1);
    expect(keysPage.nextCursor).toEqual(expect.any(String));
    const key = await json(created);
    expect(key.drive_ids).toEqual([driveId]);
    const storedKey = await pool.query('SELECT account_id FROM api_keys WHERE id = $1', [key.id]);
    expect(storedKey.rows[0].account_id).toBe(manager.accountId);
    const otherAgentGrant = await request('/keys', manageToken, 'POST', {
      agentId: otherAgentId,
      label: 'cross-account-agent',
      driveIds: [driveId],
      scopes: ['read'],
    });
    expect(otherAgentGrant.status).toBe(404);
    const otherDriveGrant = await request('/keys', manageToken, 'POST', {
      agentId,
      label: 'cross-account-drive',
      driveIds: [otherDriveId],
      scopes: ['read'],
    });
    expect(otherDriveGrant.status).toBe(404);
    const revoked = await request(`/keys/${key.id}`, manageToken, 'DELETE');
    expect(revoked.status).toBe(200);
    expect((await request('/whoami', key.token)).status).toBe(401);
  });

  it('mints no key for a key that was revoked while the request was running', async () => {
    const agent = await json(
      await request('/agents', manageToken, 'POST', { name: `late-${randomUUID()}` }),
    );
    const grant = { agentId: agent.id, label: 'late', driveIds: [], scopes: ['manage'] };
    const parent = await json(await request('/keys', manageToken, 'POST', grant));
    const child = `late-child-${randomUUID()}`;
    // Holds the lock that every revocation takes, so the request waits after it authenticated.
    const revoker = await pool.connect();
    try {
      await revoker.query('BEGIN');
      await revoker.query(
        `SELECT 1 FROM accounts
          WHERE id = (SELECT account_id FROM api_keys WHERE id = $1) FOR UPDATE`,
        [parent.id],
      );
      const minting = request('/keys', parent.token, 'POST', { ...grant, label: child });
      await vi.waitFor(async () => {
        const waiting = await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE pg_backend_pid() <> pid AND wait_event_type = 'Lock' AND datname = current_database()`,
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      await revoker.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [parent.id]);
      await revoker.query('COMMIT');
      expect((await minting).status).toBe(401);
    } finally {
      await revoker.query('ROLLBACK');
      revoker.release();
    }
    const left = await pool.query('SELECT 1 FROM api_keys WHERE label = $1', [child]);
    expect(left.rowCount).toBe(0);
  });

  it('lets a delegate key issue a narrower key for a new agent and refuses wider grants, existing names, and agentId', async () => {
    const agentId = (
      await json(await request('/agents', manageToken, 'POST', { name: `issuer-${randomUUID()}` }))
    ).id as string;
    const drive = (
      await json(await request('/drives', manageToken, 'POST', { name: `issue-${randomUUID()}` }))
    ).id as string;
    const mintKey = async (scopes: string[], writePaths?: string[]) =>
      (
        await json(
          await request('/keys', manageToken, 'POST', {
            agentId,
            label: 'issuer',
            driveIds: [drive],
            scopes,
            ...(writePaths ? { writePaths } : {}),
          }),
        )
      ).token as string;
    const issuer = await mintKey(['read', 'write', 'delete', 'share', 'delegate']);
    const name = `sandbox-${randomUUID().slice(0, 8)}`;
    const issue = (token: string, extra: Record<string, unknown> = {}) =>
      request('/keys', token, 'POST', {
        agentName: name,
        label: 'sandbox',
        driveIds: [drive],
        scopes: ['read', 'write'],
        writePaths: ['/outputs'],
        ...extra,
      });
    const issued = await issue(issuer);
    expect(issued.status).toBe(201);
    const body = await json(issued);
    expect(body.token).toMatch(/^adk_/u);
    expect(body.issued_by_agent_id).toBe(agentId);
    const created = await pool.query('SELECT id FROM agents WHERE name = $1', [name]);
    expect(body.agent_id).toBe(created.rows[0].id);
    const who = await json(await request('/whoami', body.token));
    expect(who.scopes).toEqual(['read', 'write']);
    expect(who.writePaths).toEqual(['/outputs']);
    const listed = await json(await request('/keys?limit=100', manageToken));
    expect(listed.items.find((k: { id: string }) => k.id === body.id).issued_by_agent_id).toBe(
      agentId,
    );

    const again = await issue(issuer);
    expect(again.status).toBe(409);
    expect((await json(again)).error.message).toBe(
      `An agent named "${name}" already exists; choose another name.`,
    );
    const next = (extra: Record<string, unknown>) =>
      issue(issuer, { agentName: `${name}-x-${randomUUID().slice(0, 6)}`, ...extra });
    for (const wider of [
      { driveIds: [otherDriveId] },
      { scopes: ['read', 'manage'] },
      { scopes: ['read', 'delegate'] },
    ]) {
      const refused = await next(wider);
      expect(refused.status).toBe(403);
      expect((await json(refused)).error.message).toBe('A key cannot grant more than it holds.');
    }
    expect((await next({ agentId })).status).toBe(400);
    expect((await issue(writeToken)).status).toBe(403);
    const noDelegate = await issue(await mintKey(['read', 'write']));
    expect(noDelegate.status).toBe(403);
    expect((await json(noDelegate)).error.message).toContain('delegate');
    const pathLimited = await mintKey(['read', 'write', 'delegate'], ['/inbox']);
    const outside = await issue(pathLimited, { agentName: `${name}-p`, writePaths: ['/outputs'] });
    expect(outside.status).toBe(403);
    expect((await json(outside)).error.message).toBe('A key cannot grant more than it holds.');
    const inside = await issue(pathLimited, { agentName: `${name}-q`, writePaths: ['/inbox/a'] });
    expect(inside.status).toBe(201);
    // Revoking the issuer does not revoke what it issued; DELETE /keys/:id revokes one key.
    expect((await request(`/keys/${body.id}`, manageToken, 'DELETE')).status).toBe(200);
    expect((await request('/whoami', body.token)).status).toBe(401);
    expect((await request('/whoami', issuer)).status).toBe(200);
    // Revoking the issuer does not cascade: the key it issued keeps working (no-cascade is intended).
    const insideToken = (await json(inside)).token as string;
    const revokeIssuer = await pool.query(
      'UPDATE api_keys SET revoked_at = now() WHERE token_hash = $1',
      [tokenHash(pathLimited)],
    );
    expect(revokeIssuer.rowCount).toBe(1);
    expect((await request('/whoami', pathLimited)).status).toBe(401);
    expect((await request('/whoami', insideToken)).status).toBe(200);
  });

  it('records drive key backup status without accepting key material', async () => {
    const path = `/drives/${driveId}/key-backup`;
    expect((await request(path, readToken, 'POST', { method: 'file' })).status).toBe(403);
    expect((await request(path, writeToken, 'POST', {})).status).toBe(400);
    expect((await request(path, writeToken, 'POST', { method: 'cloud' })).status).toBe(400);
    const withKey = await request(path, writeToken, 'POST', { method: 'file', driveKey: 'x' });
    expect(withKey.status).toBe(400);
    const emptyName = await request(path, writeToken, 'POST', { method: 'file', '': 'x' });
    expect(emptyName.status).toBe(400);
    const foreign = await request(`/drives/${otherDriveId}/key-backup`, writeToken, 'POST', {
      method: 'file',
    });
    expect(foreign.status).toBe(404);
    const ok = await request(path, writeToken, 'POST', { method: 'env' });
    expect(ok.status).toBe(200);
    const body = await json(ok);
    expect(body.keyBackupMethod).toBe('env');
    expect(Date.parse(body.keyBackupAt)).not.toBeNaN();
    const listed = await json(await request('/drives', writeToken));
    const row = listed.items.find((item: { id: string }) => item.id === driveId);
    expect(row.key_backup_method).toBe('env');
    expect(row.key_backup_at).toBe(body.keyBackupAt);
    const events = await pool.query(
      "SELECT outcome FROM audit_events WHERE api_key_id = $1 AND action = 'drive.key_backup'",
      [writeKeyId],
    );
    expect(events.rows.some((event) => event.outcome === 'success')).toBe(true);
  });

  it('records safe success and failure audit events', async () => {
    await request('/whoami', writeToken);
    await request('/whoami/extra', writeToken);
    const events = await pool.query(
      'SELECT action, outcome, error_code, http_status FROM audit_events WHERE api_key_id = $1',
      [writeKeyId],
    );
    expect(events.rows.some((row) => row.outcome === 'success')).toBe(true);
    expect(events.rows.some((row) => row.outcome === 'failure')).toBe(true);
    expect(events.rows.some((row) => row.action === 'unknown')).toBe(true);
    const columns = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_events'`,
    );
    expect(columns.rows.map((row) => row.column_name)).not.toEqual(
      expect.arrayContaining(['token', 'wrapped_key', 'signed_url', 'request_body']),
    );
    expect(JSON.stringify(events.rows)).not.toContain(writeToken);
  });

  it('cleans expired staged uploads without deleting committed objects', async () => {
    const committed = await uploadCommit(
      writeToken,
      driveId,
      '/cleanup-retained.bin',
      Buffer.from('retained-ciphertext'),
    );
    const finalObject = await pool.query('SELECT object_key FROM versions WHERE id = $1', [
      committed.body.version.id,
    ]);
    const committedIntent = await pool.query(
      'SELECT staging_key FROM upload_intents WHERE id = $1',
      [committed.intentId],
    );
    expect(finalObject.rows[0].object_key).toMatch(/^objects\//u);

    const stagedResponse = await request(`/drives/${driveId}/put`, writeToken, 'POST', {
      path: '/cleanup-expired.bin',
      ciphertextSize: 13,
      wrappedKey: 'opaque',
    });
    const stagedIntent = await json(stagedResponse);
    const upload = await fetch(stagedIntent.uploadUrl, {
      method: 'PUT',
      body: Buffer.from('staged-object'),
    });
    expect(upload.ok).toBe(true);
    const abandonedIntent = await pool.query(
      'SELECT staging_key FROM upload_intents WHERE id = $1',
      [stagedIntent.intentId],
    );
    await pool.query(
      "UPDATE upload_intents SET expires_at = now() - interval '61 seconds' WHERE id = $1",
      [committed.intentId],
    );
    await pool.query(
      "UPDATE upload_intents SET expires_at = now() - interval '61 seconds' WHERE id = $1",
      [stagedIntent.intentId],
    );
    const owner = await pool.query('SELECT account_id FROM drives WHERE id = $1', [driveId]);
    const removed = await cleanupExpiredUploads(2, owner.rows[0].account_id as string);
    expect(removed).toBe(2);
    const remaining = await pool.query('SELECT id FROM upload_intents WHERE id = ANY($1::uuid[])', [
      [committed.intentId, stagedIntent.intentId],
    ]);
    expect(remaining.rows).toHaveLength(0);
    await expect(objectInfo(abandonedIntent.rows[0].staging_key)).rejects.toMatchObject({
      $metadata: { httpStatusCode: 404 },
    });
    expect((await objectInfo(finalObject.rows[0].object_key)).size).toBe(
      Buffer.byteLength('retained-ciphertext'),
    );
    expect(committedIntent.rows[0].staging_key).toMatch(/^staging\//u);
  });

  it('limits data reads at the operation boundary without blocking controls or deletion', async () => {
    const reader = await fixture('phase6-read-budget', 'read-budget-agent', 'read-budget-drive', [
      'read',
      'manage',
      'delete',
    ]);
    const fileId = (
      await pool.query<{ id: string }>(
        'INSERT INTO files (drive_id,path) VALUES ($1,$2) RETURNING id',
        [reader.driveId, '/operation-budget.bin'],
      )
    ).rows[0]!.id;
    const versionId = (
      await pool.query<{ id: string }>(
        `INSERT INTO versions
           (file_id,drive_id,object_key,ciphertext_size,wrapped_key,agent_id)
         VALUES ($1,$2,$3,1,'opaque-wrapped-key',$4) RETURNING id`,
        [fileId, reader.driveId, `objects/read-budget/${randomUUID()}`, reader.agentId],
      )
    ).rows[0]!.id;
    await pool.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [fileId, versionId]);
    await pool.query(
      `INSERT INTO billing_accounts (account_id,plan,spend_cap_cents)
       VALUES ($1,'free',0)
       ON CONFLICT (account_id) DO UPDATE SET plan='free', spend_cap_cents=0`,
      [reader.accountId],
    );

    const freePlan = PLANS.free as unknown as { operations: bigint };
    const originalOperationsLimit = freePlan.operations;
    freePlan.operations = 1n;
    try {
      const allowed = await request(
        `/drives/${reader.driveId}/get?path=%2Foperation-budget.bin`,
        reader.token,
      );
      expect(allowed.status).toBe(200);

      const blocked = await request(
        `/drives/${reader.driveId}/get?path=%2Foperation-budget.bin`,
        reader.token,
      );
      expect(blocked.status).toBe(402);
      expect((await json(blocked)).error).toMatchObject({
        code: 'payment_required',
        upgradeUrl: expect.stringContaining('/console/billing'),
      });

      const managed = await request('/agents', reader.token, 'POST', {
        name: `read-budget-managed-${randomUUID()}`,
      });
      expect(managed.status).toBe(200);
      expect(
        (
          await request(`/drives/${reader.driveId}/delete`, reader.token, 'POST', {
            path: '/operation-budget.bin',
          })
        ).status,
      ).toBe(200);
    } finally {
      freePlan.operations = originalOperationsLimit;
    }
  });

  it('admits only one simultaneous read into the final operation slot', async () => {
    const reader = await operationBudgetFixture('phase6-read-race');
    const freePlan = PLANS.free as unknown as { operations: bigint };
    const originalOperationsLimit = freePlan.operations;
    freePlan.operations = 1n;

    const appPool = getPool();
    const queryDescriptor = Object.getOwnPropertyDescriptor(appPool, 'query');
    const originalQuery = appPool.query;
    let releaseCompletion: () => void = () => {};
    const completionGate = new Promise<void>((resolveGate) => {
      releaseCompletion = resolveGate;
    });
    let completionBlocked = false;
    let blockNextCompletion = true;
    const interceptedQuery = async (...args: unknown[]) => {
      if (
        blockNextCompletion &&
        typeof args[0] === 'string' &&
        args[0].includes('UPDATE audit_events SET outcome = $2')
      ) {
        blockNextCompletion = false;
        completionBlocked = true;
        await completionGate;
      }
      return Reflect.apply(originalQuery, appPool, args);
    };
    appPool.query = interceptedQuery as typeof appPool.query;

    let firstRequest: Promise<Response> | undefined;
    try {
      const first = request(
        `/drives/${reader.driveId}/get?path=${encodeURIComponent(reader.path)}`,
        reader.token,
      );
      firstRequest = first;
      await vi.waitFor(() => expect(completionBlocked).toBe(true));

      const pendingAtBarrier = await pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit_events
          WHERE account_id = $1 AND outcome = 'pending'`,
        [reader.accountId],
      );
      expect(pendingAtBarrier.rows[0]!.count).toBe(1);

      const secondResponse = await request(
        `/drives/${reader.driveId}/get?path=${encodeURIComponent(reader.path)}`,
        reader.token,
      );
      expect(secondResponse.status).toBe(402);
      expect((await json(secondResponse)).error).toMatchObject({
        code: 'payment_required',
        upgradeUrl: expect.stringContaining('/console/billing'),
      });

      releaseCompletion();
      expect((await first).status).toBe(200);
      const remaining = await pool.query<{ outcome: string; count: number }>(
        `SELECT outcome, count(*)::int AS count FROM audit_events
          WHERE account_id = $1 GROUP BY outcome`,
        [reader.accountId],
      );
      expect(remaining.rows).toEqual(
        expect.arrayContaining([
          { outcome: 'success', count: 1 },
          { outcome: 'failure', count: 1 },
        ]),
      );
      expect(
        (
          await pool.query(
            "SELECT id FROM audit_events WHERE account_id = $1 AND outcome = 'pending'",
            [reader.accountId],
          )
        ).rows,
      ).toHaveLength(0);
    } finally {
      releaseCompletion();
      if (firstRequest) await firstRequest.catch(() => undefined);
      if (queryDescriptor) Object.defineProperty(appPool, 'query', queryDescriptor);
      else Reflect.deleteProperty(appPool, 'query');
      freePlan.operations = originalOperationsLimit;
    }
  });

  it('releases a read slot when an admitted data request fails', async () => {
    const reader = await operationBudgetFixture('phase6-read-failure');
    const freePlan = PLANS.free as unknown as { operations: bigint };
    const originalOperationsLimit = freePlan.operations;
    freePlan.operations = 1n;

    try {
      const failed = await request(
        `/drives/${reader.driveId}/get?path=%2Fmissing-file.bin`,
        reader.token,
      );
      expect(failed.status).toBe(404);
      const failure = await pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit_events
          WHERE account_id = $1 AND outcome = 'failure'`,
        [reader.accountId],
      );
      expect(failure.rows[0]!.count).toBe(1);
      expect(
        (
          await pool.query(
            "SELECT id FROM audit_events WHERE account_id = $1 AND outcome = 'pending'",
            [reader.accountId],
          )
        ).rows,
      ).toHaveLength(0);

      const admitted = await request(
        `/drives/${reader.driveId}/get?path=${encodeURIComponent(reader.path)}`,
        reader.token,
      );
      expect(admitted.status).toBe(200);
      expect(
        (
          await pool.query(
            "SELECT id FROM audit_events WHERE account_id = $1 AND outcome = 'pending'",
            [reader.accountId],
          )
        ).rows,
      ).toHaveLength(0);
    } finally {
      freePlan.operations = originalOperationsLimit;
    }
  });

  it('charges public-share reads against the same operation allowance as authenticated reads', async () => {
    const reader = await operationBudgetFixture('phase6-public-read');
    const shareId = randomUUID().replaceAll('-', '').slice(0, 22);
    await pool.query(
      `INSERT INTO shares
         (id,account_id,drive_id,file_id,version_id,agent_id,api_key_id,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '1 day')`,
      [
        shareId,
        reader.accountId,
        reader.driveId,
        reader.fileId,
        reader.versionId,
        reader.agentId,
        reader.keyId,
      ],
    );
    const freePlan = PLANS.free as unknown as { operations: bigint };
    const originalOperationsLimit = freePlan.operations;
    freePlan.operations = 1n;

    try {
      const authenticated = await request(
        `/drives/${reader.driveId}/get?path=${encodeURIComponent(reader.path)}`,
        reader.token,
      );
      expect(authenticated.status).toBe(200);

      const publicShare = await handlePublicShareRequest(shareId, true);
      expect(publicShare.status).toBe(402);
      expect((await json(publicShare)).error).toMatchObject({
        code: 'payment_required',
        upgradeUrl: expect.stringContaining('/console/billing'),
      });
      expect(
        (
          await pool.query(
            "SELECT id FROM audit_events WHERE account_id = $1 AND outcome = 'pending'",
            [reader.accountId],
          )
        ).rows,
      ).toHaveLength(0);
    } finally {
      freePlan.operations = originalOperationsLimit;
    }
  });
});
