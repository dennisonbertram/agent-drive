import { test, expect, type APIResponse, type BrowserContext, type Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

function cli(args: string[], environment: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(process.execPath, [resolve('packages/agent-drive/dist/cli.js'), ...args], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
}

const nameButton = (page: Page, name: string) =>
  page.getByTitle(`Preview ${name}`, { exact: true });

async function cleanupUser(userId: string) {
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
        const objects = await storage.send(
          new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET, Prefix: prefix }),
        );
        for (const object of objects.Contents ?? [])
          await storage.send(
            new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: object.Key }),
          );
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

type Seeded = { userId: string; driveId: string; driveKey: string };

async function seed(context: BrowserContext, baseURL: string, root: string): Promise<Seeded> {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const login = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
    data: { userId },
  });
  expect(login.status()).toBe(200);
  const post = async <T>(path: string, data: unknown) =>
    (await (
      await context.request.post(`/api/console/${path}`, { data, headers: { Origin: baseURL } })
    ).json()) as T;
  const drive = await post<{ id: string }>('drives', { name: 'Share list drive' });
  const agent = await post<{ id: string }>('agents', { name: 'Share list agent' });
  const apiKey = await post<{ token: string }>('keys', {
    label: 'Share list key',
    agentId: agent.id,
    driveIds: [drive.id],
    scopes: ['read', 'write', 'share'],
  });
  const driveKey = randomBytes(32).toString('base64url');
  await writeFile(join(root, 'note.txt'), 'SHARE LIST\n', { mode: 0o600 });
  const upload = await cli(['put', join(root, 'note.txt'), '/note.txt', '--drive', drive.id], {
    ...process.env,
    AGENT_DRIVE_API_URL: baseURL,
    AGENT_DRIVE_API_KEY: apiKey.token,
    AGENT_DRIVE_KEY: driveKey,
    AGENT_DRIVE_CONFIG: join(root, 'config.json'),
  });
  expect(upload.status, upload.stderr).toBe(0);
  return { userId, driveId: drive.id, driveKey };
}

test('console share list: a link created while the list is loading stays visible', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-share-list-'));
  let userId = '';
  try {
    const seeded = await seed(context, baseURL!, root);
    userId = seeded.userId;
    await page.goto(`/console?drive=${seeded.driveId}`);
    await expect(nameButton(page, 'note.txt')).toBeVisible({ timeout: 30_000 });
    // Opening Share without a loaded key asks for it; no list request is made until it is loaded.
    await page
      .getByRole('row')
      .filter({ hasText: 'note.txt' })
      .getByRole('button', {
        name: /More actions/,
      })
      .click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    // Hold the first page of the share list: browser-side, the response is captured before the
    // link exists, then delivered after it is created — the stale snapshot the merge must survive.
    let captured: APIResponse | undefined;
    let releaseList!: () => void;
    const listHeld = new Promise<void>((done) => (releaseList = done));
    let capturedBody = '';
    let capturedReady!: () => void;
    const captureReady = new Promise<void>((done) => (capturedReady = done));
    await page.route('**/api/console/drives/*/shares?*', async (route) => {
      if (route.request().method() !== 'GET' || captured) return route.continue();
      const response = await route.fetch();
      captured = response;
      capturedBody = await response.text();
      capturedReady();
      await listHeld;
      await route.fulfill({ response });
    });
    const unlock = page.getByRole('dialog');
    await unlock.getByLabel('Paste the key here').fill(seeded.driveKey);
    await unlock.getByRole('button', { name: 'Unlock', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share note.txt' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Loading links…')).toBeVisible();
    // The page the browser holds is the empty list from before the link was created.
    await captureReady;
    expect((JSON.parse(capturedBody) as { items: unknown[] }).items).toEqual([]);
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        /\/shares$/u.test(new URL(response.url()).pathname) &&
        response.ok(),
    );
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    const row = await (await created).json();
    // Wait for the dialog's visible success state before releasing the held response: the copy
    // status is only set once the creation resolved and the new link was added to the list, so
    // releasing any earlier could race ahead of the page's own update.
    await expect(dialog.locator('.share-status')).not.toHaveText('');
    // The held response lands now. A plain replace would erase the new link.
    releaseList();
    await expect(dialog.getByTestId('share-link-row')).toHaveCount(1);
    await expect(dialog.getByTestId('share-link-row')).toContainText(`Link ID: ${row.id}`);
  } finally {
    if (userId) await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});
