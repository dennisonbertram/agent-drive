import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as storage from './storage';
import { handleApiRequest } from './handler';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const accountIds: string[] = [];
const root = 'http://agent-drive.test/api/v1';

const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const makeToken = () =>
  `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;

async function post(path: string, token: string, body?: unknown) {
  return handleApiRequest(
    new Request(`${root}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function fixture() {
  const account = await pool.query<{ id: string }>(
    'INSERT INTO accounts (name) VALUES ($1) RETURNING id',
    [`namespace-policy-${randomUUID()}`],
  );
  const accountId = account.rows[0]!.id;
  accountIds.push(accountId);
  const agent = await pool.query<{ id: string }>(
    'INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id',
    [accountId, `ns-agent-${randomUUID()}`],
  );
  const agentId = agent.rows[0]!.id;
  const drive = await pool.query<{ id: string }>(
    'INSERT INTO drives (account_id,name,quota_bytes) VALUES ($1,$2,$3) RETURNING id',
    [accountId, `ns-drive-${randomUUID()}`, 1_000_000],
  );
  const driveId = drive.rows[0]!.id;
  const token = makeToken();
  await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'ns-test',$3,$4::uuid[],ARRAY['read','write','delete']::text[])`,
    [accountId, agentId, tokenHash(token), [driveId]],
  );
  return { accountId, agentId, driveId, token };
}

async function putFile(
  token: string,
  driveId: string,
  path: string,
  content: Buffer,
): Promise<{ fileId: string; versionId: string }> {
  const init = await post(`/drives/${driveId}/put`, token, {
    path,
    ciphertextSize: content.byteLength,
    wrappedKey: 'wrapped-key',
  });
  expect(init.status).toBe(201);
  const { intentId, uploadUrl } = (await init.json()) as {
    intentId: string;
    uploadUrl: string;
  };
  const putRes = await fetch(uploadUrl, { method: 'PUT', body: new Uint8Array(content) });
  expect(putRes.ok).toBe(true);
  const commit = await post(`/drives/${driveId}/commit`, token, { intentId });
  expect([200, 201]).toContain(commit.status);
  const committed = (await commit.json()) as { version: { file_id: string; id: string } };
  return { fileId: committed.version.file_id, versionId: committed.version.id };
}

beforeAll(async () => {
  await migrate(drizzle(pool), {
    migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle'),
  });
});

afterAll(async () => {
  for (const accountId of accountIds) {
    const objects = await pool.query<{ object_key: string }>(
      `SELECT v.object_key FROM versions v JOIN drives d ON d.id = v.drive_id WHERE d.account_id = $1`,
      [accountId],
    );
    for (const row of objects.rows) await storage.deleteObject(row.object_key).catch(() => {});
    await pool.query(
      'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [accountId],
    );
    await pool.query(
      'UPDATE files SET current_version_id = NULL WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [accountId],
    );
    await pool.query(
      'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [accountId],
    );
    await pool.query('DELETE FROM accounts WHERE id = $1', [accountId]);
  }
  await pool.end();
});

describe('namespace policy for move, copy, restore, and undelete', () => {
  it('enforces destination collisions on move while excluding departing source and allowing repair', async () => {
    const f = await fixture();
    await putFile(f.token, f.driveId, '/foo', Buffer.from('foo'));
    await putFile(f.token, f.driveId, '/other', Buffer.from('other'));

    // Ancestor conflict: /other -> /foo/bar fails while /foo is live
    const ancestorConflict = await post(`/drives/${f.driveId}/move`, f.token, {
      path: '/other',
      destinationPath: '/foo/bar',
    });
    expect(ancestorConflict.status).toBe(409);

    // Moving /foo itself to /foo/bar succeeds because departing source is excluded
    const selfChild = await post(`/drives/${f.driveId}/move`, f.token, {
      path: '/foo',
      destinationPath: '/foo/bar',
    });
    expect(selfChild.status).toBe(200);

    // Descendant conflict: /other -> /foo fails while /foo/bar is live
    const descConflict = await post(`/drives/${f.driveId}/move`, f.token, {
      path: '/other',
      destinationPath: '/foo',
    });
    expect(descConflict.status).toBe(409);

    // Legacy flat-path put still succeeds, and moving the legacy-colliding file away repairs it
    await putFile(f.token, f.driveId, '/foo', Buffer.from('legacy-collision'));
    const repair = await post(`/drives/${f.driveId}/move`, f.token, {
      path: '/foo',
      destinationPath: '/repaired-foo',
    });
    expect(repair.status).toBe(200);
  });

  it('enforces destination collisions on copy without excluding source and rechecks after object copy', async () => {
    const f = await fixture();
    await putFile(f.token, f.driveId, '/foo', Buffer.from('foo'));
    await putFile(f.token, f.driveId, '/dir/child', Buffer.from('child'));

    // Copy does NOT exclude source because source remains live
    const selfChildCopy = await post(`/drives/${f.driveId}/copy`, f.token, {
      path: '/foo',
      destinationPath: '/foo/bar',
    });
    expect(selfChildCopy.status).toBe(409);

    // Descendant conflict on copy
    const descCopy = await post(`/drives/${f.driveId}/copy`, f.token, {
      path: '/foo',
      destinationPath: '/dir',
    });
    expect(descCopy.status).toBe(409);

    // Race between prepare and commit: a colliding file is inserted during copyObject
    const realCopy = storage.copyObject;
    const spy = vi.spyOn(storage, 'copyObject').mockImplementationOnce(async (src, dst, etag) => {
      await realCopy(src, dst, etag);
      await putFile(f.token, f.driveId, '/race-dir', Buffer.from('blocker'));
    });
    try {
      const raced = await post(`/drives/${f.driveId}/copy`, f.token, {
        path: '/foo',
        destinationPath: '/race-dir/copied.txt',
      });
      expect(raced.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
  });

  it('enforces destination collisions on undelete and trashed-file restore while allowing live-file version restore', async () => {
    const f = await fixture();
    const v1 = await putFile(f.token, f.driveId, '/item', Buffer.from('v1'));
    await putFile(f.token, f.driveId, '/item', Buffer.from('v2'));

    // Delete /item, then place a live child at /item/child
    const del = await post(`/drives/${f.driveId}/delete`, f.token, { path: '/item' });
    expect(del.status).toBe(200);
    await putFile(f.token, f.driveId, '/item/child', Buffer.from('child'));

    // Undelete (restoring current version) hits the early-return path and must reject with 409
    const undeleteConflict = await post(`/drives/${f.driveId}/restore`, f.token, {
      path: '/item',
    });
    expect(undeleteConflict.status).toBe(409);

    // Restoring an older version of the trashed file must also reject with 409
    const restoreOldConflict = await post(`/drives/${f.driveId}/restore`, f.token, {
      path: '/item',
      versionId: v1.versionId,
    });
    expect(restoreOldConflict.status).toBe(409);

    // Removing the blocker allows undelete to succeed
    const delChild = await post(`/drives/${f.driveId}/delete`, f.token, { path: '/item/child' });
    expect(delChild.status).toBe(200);
    const undeleteOk = await post(`/drives/${f.driveId}/restore`, f.token, { path: '/item' });
    expect(undeleteOk.status).toBe(200);

    // Restoring an older version of an already-live legacy-colliding file still succeeds
    await putFile(f.token, f.driveId, '/item/legacy-child', Buffer.from('legacy'));
    const restoreLiveLegacy = await post(`/drives/${f.driveId}/restore`, f.token, {
      path: '/item',
      versionId: v1.versionId,
    });
    expect([200, 201]).toContain(restoreLiveLegacy.status);
  });
});
