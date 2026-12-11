import { expect, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { S3Client, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';

export function cli(
  args: string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [resolve('packages/agent-drive/dist/cli.js'), ...args], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveResult({ status, stdout, stderr });
    });
  });
}

// The backup state lives in the key chip: open its menu, then read the menu text.
export async function keyMenu(page: Page) {
  const menu = page.getByTestId('key-menu');
  if (!(await menu.isVisible())) await page.getByTestId('key-chip').click();
  return menu;
}

// Exact storage the console may use. P1 stores nothing; later work extends `allowedLocal`.
export async function expectNoStoredSecrets(
  page: Page,
  driveKey: string,
  allowedLocal: string[] = [],
) {
  const stored = await page.evaluate(() => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  expect(stored.local.map(([name]) => name).sort()).toEqual([...allowedLocal].sort());
  expect(stored.session).toEqual([]);
  const text = JSON.stringify(stored);
  for (const secret of [driveKey, 'adk_', 'adcred1.']) expect(text).not.toContain(secret);
}

// The open ⋯ menu of a file row (a popover; closed ones are hidden).
export const rowMenu = (page: Page) => page.locator('[data-testid="row-menu"]:visible');

export async function cleanupUser(userId: string) {
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const storage = new S3Client({
    endpoint: process.env.S3_ENDPOINT!,
    region: process.env.S3_REGION!,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID!,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    },
  });
  try {
    const result = await database.query<{ id: string }>(
      'SELECT id FROM accounts WHERE external_clerk_user_id=$1',
      [userId],
    );
    for (const { id } of result.rows) {
      for (const prefix of [`objects/${id}/`, `staging/${id}/`]) {
        let continuation: string | undefined;
        do {
          const objects = await storage.send(
            new ListObjectsV2Command({
              Bucket: process.env.S3_BUCKET,
              Prefix: prefix,
              ContinuationToken: continuation,
            }),
          );
          for (const object of objects.Contents ?? [])
            await storage.send(
              new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: object.Key }),
            );
          continuation = objects.NextContinuationToken;
        } while (continuation);
      }
      await database.query('DELETE FROM audit_events WHERE account_id=$1', [id]);
      await database.query(
        'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id=$1)',
        [id],
      );
      await database.query('DELETE FROM upload_intents WHERE account_id=$1', [id]);
      await database.query(
        'DELETE FROM versions WHERE drive_id IN (SELECT id FROM drives WHERE account_id=$1)',
        [id],
      );
      await database.query('DELETE FROM accounts WHERE id=$1', [id]);
    }
  } finally {
    storage.destroy();
    await database.end();
  }
}

// Inserts listing rows straight into the database: paging and counts need hundreds of files,
// and the listing never reads the stored bytes.
export async function seedListing(
  driveId: string,
  agentId: string,
  files: { path: string; at: string }[],
) {
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    for (const { path, at } of files) {
      const file = await database.query<{ id: string }>(
        'INSERT INTO files (drive_id, path, created_at) VALUES ($1,$2,$3) RETURNING id',
        [driveId, path, at],
      );
      const version = await database.query<{ id: string }>(
        `INSERT INTO versions (file_id, drive_id, object_key, ciphertext_size, wrapped_key, agent_id, created_at)
         VALUES ($1,$2,$3,50,'x',$4,$5) RETURNING id`,
        [file.rows[0]!.id, driveId, `e2e-seed/${randomUUID()}`, agentId, at],
      );
      await database.query('UPDATE files SET current_version_id=$1 WHERE id=$2', [
        version.rows[0]!.id,
        file.rows[0]!.id,
      ]);
    }
  } finally {
    await database.end();
  }
}

export async function seededDrive(
  context: BrowserContext,
  baseURL: string,
  userId: string,
  name: string,
  files: { path: string; at: string }[],
) {
  const login = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
    data: { userId },
  });
  expect(login.status()).toBe(200);
  const post = async <T>(path: string, data: unknown) =>
    (await (
      await context.request.post(`/api/console/${path}`, { data, headers: { Origin: baseURL } })
    ).json()) as T;
  const drive = await post<{ id: string }>('drives', { name });
  await post(`drives/${drive.id}/key-backup`, { method: 'file' });
  const agent = await post<{ id: string }>('agents', { name: 'Seed agent' });
  await seedListing(drive.id, agent.id, files);
  return drive.id;
}

export const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
