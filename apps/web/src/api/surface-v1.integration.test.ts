import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleApiRequest } from './handler';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const db = drizzle(pool);
const root = 'http://agent-drive.test';
const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => `adk_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
const createdAccountIds: string[] = [];

async function bearerRequest(apiKey: string, path: string) {
  return handleApiRequest(
    new Request(`${root}/api/v1/${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
    }),
  );
}

beforeAll(async () => {
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
  });
});

afterAll(async () => {
  for (const id of createdAccountIds) {
    // The Put Back check below records a restore event.
    await pool.query(
      'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id = $1)',
      [id],
    );
    await pool.query('DELETE FROM drives WHERE account_id = $1', [id]);
    await pool.query('DELETE FROM accounts WHERE id = $1', [id]);
  }
  await pool.end();
});

describe('v1 trash and usage bearer endpoints', () => {
  it('exposes /api/v1/drives/:id/trash, /api/v1/usage, and /api/v1/usage/folders with proper drive/scope isolation', async () => {
    const accountId = randomUUID();
    createdAccountIds.push(accountId);
    const driveA = randomUUID();
    const driveB = randomUUID();
    const agentManage = randomUUID();
    const agentScoped = randomUUID();
    const manageTok = token();
    const scopedTok = token();
    const writeOnlyTok = token();

    await pool.query(
      `INSERT INTO accounts (id, name, external_clerk_user_id) VALUES ($1, $2, $3)`,
      [accountId, 'surface-test', `user_${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO drives (id, account_id, name, quota_bytes) VALUES ($1, $2, 'drive-a', 1000000), ($3, $2, 'drive-b', 2000000)`,
      [driveA, accountId, driveB],
    );
    await pool.query(
      `INSERT INTO agents (id, account_id, name) VALUES ($1, $2, 'admin-bot'), ($3, $2, 'scoped-bot')`,
      [agentManage, accountId, agentScoped],
    );
    await pool.query(
      `INSERT INTO api_keys (id, account_id, agent_id, label, token_hash, drive_ids, scopes, write_paths)
       VALUES
         ($1, $2, $3, 'manage', $4, $5::uuid[], ARRAY['manage','read','write','delete'], ARRAY[]::text[]),
         ($6, $2, $7, 'scoped', $8, $9::uuid[], ARRAY['read'], ARRAY[]::text[]),
         ($10, $2, $7, 'write-only', $11, $9::uuid[], ARRAY['write'], ARRAY[]::text[])`,
      [
        randomUUID(),
        accountId,
        agentManage,
        tokenHash(manageTok),
        [driveA, driveB],
        randomUUID(),
        agentScoped,
        tokenHash(scopedTok),
        [driveA],
        randomUUID(),
        tokenHash(writeOnlyTok),
      ],
    );

    // Seed one live file + version in driveA, one trashed file in driveA, and one trashed file in driveB.
    const liveFileA = randomUUID();
    const trashedFileA = randomUUID();
    const trashedFileB = randomUUID();
    await pool.query(
      `INSERT INTO files (id, drive_id, path, deleted_at)
       VALUES ($1, $2, '/reports/q1.txt', NULL), ($3, $2, '/old/gone.txt', now()), ($4, $5, '/secret/b.txt', now())`,
      [liveFileA, driveA, trashedFileA, trashedFileB, driveB],
    );
    await pool.query(
      `INSERT INTO versions (id, file_id, drive_id, agent_id, object_key, wrapped_key, ciphertext_size)
       VALUES ($1, $2, $3, $4, $5, 'wk', 512)`,
      [randomUUID(), liveFileA, driveA, agentScoped, `obj-${randomUUID()}`],
    );

    // 1. Trash: scoped read key sees driveA trash, is denied driveB trash; write-only key is denied.
    const trashA = await bearerRequest(scopedTok, `drives/${driveA}/trash`);
    expect(trashA.status).toBe(200);
    const trashABody = (await trashA.json()) as { items: Array<{ path: string }> };
    expect(trashABody.items.map((i) => i.path)).toEqual(['/old/gone.txt']);

    const trashB = await bearerRequest(scopedTok, `drives/${driveB}/trash`);
    expect(trashB.status).toBe(403);

    const trashWriteOnly = await bearerRequest(writeOnlyTok, `drives/${driveA}/trash`);
    expect(trashWriteOnly.status).toBe(403);

    // 2. Usage: manage key sees both drives & both agents; scoped key sees only driveA & itself.
    const manageUsage = await bearerRequest(manageTok, 'usage');
    expect(manageUsage.status).toBe(200);
    const manageBody = (await manageUsage.json()) as {
      drives: Array<{ id: string }>;
      agents: Array<{ id: string }>;
    };
    expect(manageBody.drives.map((d) => d.id).sort()).toEqual([driveA, driveB].sort());
    expect(manageBody.agents.map((a) => a.id).sort()).toEqual([agentManage, agentScoped].sort());

    const scopedUsage = await bearerRequest(scopedTok, 'usage');
    expect(scopedUsage.status).toBe(200);
    const scopedBody = (await scopedUsage.json()) as {
      drives: Array<{ id: string; storageBytes: number }>;
      agents: Array<{ id: string }>;
    };
    expect(scopedBody.drives.map((d) => d.id)).toEqual([driveA]);
    expect(scopedBody.drives[0]!.storageBytes).toBe(512);
    expect(scopedBody.agents.map((a) => a.id)).toEqual([agentScoped]);

    const deniedDriveUsage = await bearerRequest(scopedTok, `usage?drive=${driveB}`);
    expect(deniedDriveUsage.status).toBe(403);

    const writeOnlyUsage = await bearerRequest(writeOnlyTok, 'usage');
    expect(writeOnlyUsage.status).toBe(403);

    // 3. Usage folders: scoped read key sees driveA folder breakdown, denied driveB.
    const foldersA = await bearerRequest(scopedTok, `usage/folders?drive=${driveA}&prefix=/`);
    expect(foldersA.status).toBe(200);
    const foldersABody = (await foldersA.json()) as {
      folders: Array<{ path: string; bytes: number }>;
    };
    expect(foldersABody.folders).toEqual([
      { name: 'reports', path: '/reports', bytes: 512, files: 1 },
    ]);

    const foldersB = await bearerRequest(scopedTok, `usage/folders?drive=${driveB}&prefix=/`);
    expect(foldersB.status).toBe(403);

    // 4. Trash items carry the version a restore brings back and its size (seeded last so the
    // usage totals above are unchanged).
    expect(trashABody.items[0]).toMatchObject({ versionId: null, ciphertextSize: null });
    const trashedVersionA = randomUUID();
    await pool.query(
      `INSERT INTO versions (id, file_id, drive_id, agent_id, object_key, wrapped_key, ciphertext_size)
       VALUES ($1, $2, $3, $4, $5, 'wk', 700)`,
      [trashedVersionA, trashedFileA, driveA, agentScoped, `obj-${randomUUID()}`],
    );
    await pool.query('UPDATE files SET current_version_id = $1 WHERE id = $2', [
      trashedVersionA,
      trashedFileA,
    ]);
    const trashWithVersion = await bearerRequest(scopedTok, `drives/${driveA}/trash`);
    expect(trashWithVersion.status).toBe(200);
    expect(((await trashWithVersion.json()) as { items: unknown[] }).items).toEqual([
      {
        id: trashedFileA,
        path: '/old/gone.txt',
        deletedAt: expect.any(String),
        versionId: trashedVersionA,
        ciphertextSize: 700,
      },
    ]);

    // 5. Finder's Put Back: requireTrashed undeletes only a file still trashed at that version.
    const restore = (body: Record<string, unknown>) =>
      handleApiRequest(
        new Request(`${root}/api/v1/drives/${driveA}/restore`, {
          method: 'POST',
          headers: { authorization: `Bearer ${manageTok}`, 'content-type': 'application/json' },
          body: JSON.stringify({ path: '/old/gone.txt', ...body }),
        }),
      );
    expect((await restore({ requireTrashed: true })).status).toBe(400);
    const otherVersion = randomUUID();
    await pool.query(
      `INSERT INTO versions (id, file_id, drive_id, agent_id, object_key, wrapped_key, ciphertext_size)
       VALUES ($1, $2, $3, $4, $5, 'wk', 600)`,
      [otherVersion, trashedFileA, driveA, agentScoped, `obj-${randomUUID()}`],
    );
    // An older version is never copied over the current one.
    expect((await restore({ versionId: otherVersion, requireTrashed: true })).status).toBe(409);
    const undeleted = await restore({ versionId: trashedVersionA, requireTrashed: true });
    expect(undeleted.status).toBe(200);
    expect(((await undeleted.json()) as { version: { id: string } }).version.id).toBe(
      trashedVersionA,
    );
    // Already live again: a second Put Back must not touch it.
    expect((await restore({ versionId: trashedVersionA, requireTrashed: true })).status).toBe(409);
    const live = await pool.query(
      'SELECT deleted_at, current_version_id FROM files WHERE id = $1',
      [trashedFileA],
    );
    expect(live.rows[0]).toEqual({ deleted_at: null, current_version_id: trashedVersionA });
  });
});
