import { test, expect, type Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { cleanupUser, cli, expectNoStoredSecrets, rowMenu } from './console-helpers';

test('console files: browse asks for one folder page, pages with Load more, and searches with q (mocked API)', async ({
  page,
  context,
  baseURL,
}) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await context.request.post('/api/console/drives', {
      data: { name: 'Bulk drive' },
      headers: { Origin: baseURL! },
    });
    const requests: URLSearchParams[] = [];
    const file = (n: number, path = `/f-${String(n).padStart(4, '0')}.log`) => ({
      kind: 'file',
      id: `file-${n}`,
      path,
      version_id: `v-${n}`,
      ciphertext_size: 64,
      agent_id: 'agent',
      created_at: '2026-11-01T00:00:00.000Z',
    });
    await page.route('**/api/console/drives/*/list*', (route) => {
      const query = new URL(route.request().url()).searchParams;
      requests.push(query);
      const respond = (items: unknown[], nextCursor: string | null) =>
        route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ items, nextCursor }),
        });
      if (query.get('q')) return respond([file(900, '/deep/er/needle.md')], null);
      if (query.get('delimiter') !== '/') {
        // The newest 100 changes are all internal check files; the user file is on page 2.
        if (!query.get('cursor'))
          return respond(
            Array.from({ length: 100 }, (_, n) => file(300 + n, `/.agent-drive/check-${n}.txt`)),
            'r2',
          );
        return respond([file(1, '/newest.md')], null);
      }
      if (!query.get('cursor') && !query.get('prefix'))
        return respond(
          [
            {
              kind: 'folder',
              path: '/logs',
              items: 1000,
              ciphertext_size: 640,
              created_at: '2026-11-01T00:00:00.000Z',
            },
            {
              kind: 'folder',
              path: '/outputs',
              items: 50,
              ciphertext_size: 640,
              created_at: '2026-11-02T00:00:00.000Z',
            },
            ...Array.from({ length: 98 }, (_, n) => file(n + 10)),
          ],
          '100',
        );
      // The second page repeats one row of the first page, as a moving listing can.
      return respond([file(10), ...Array.from({ length: 4 }, (_, n) => file(n + 200))], null);
    });
    await page.goto('/console');
    // Both root folders show with the server's counts, and the page cost one request.
    await expect(page.locator('[data-kind="folder"]')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('[data-kind="folder"]').first()).toContainText('50 items');
    await expect(page.locator('[data-kind="folder"]').nth(1)).toContainText('1000 items');
    await expect(page.locator('.list-cap')).toHaveCount(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.get('delimiter')).toBe('/');
    expect(requests[0]!.get('sort')).toBe('modified');
    requests.length = 0;
    // Load more continues from nextCursor and does not repeat a row.
    await expect(page.locator('.panel-footer')).toContainText('100 loaded');
    await page.getByRole('button', { name: 'Load more', exact: true }).click();
    await expect(page.locator('.panel-footer')).toContainText('104 items');
    await expect(page.getByRole('button', { name: 'Load more', exact: true })).toHaveCount(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.get('cursor')).toBe('100');
    const names = await page.locator('.file-row-name .file-label').allTextContents();
    expect(new Set(names).size).toBe(names.length);
    // Search asks the server and finds a file two folders down.
    await page.getByLabel('Search this folder').fill('needle');
    await expect(page.getByText('needle.md')).toBeVisible();
    expect(requests.some((query) => query.get('q') === 'needle')).toBe(true);
    // Recent is one request, newest first, with no cap note.
    requests.length = 0;
    await page.goto('/console?view=recent');
    await expect(page.getByText('newest.md')).toBeVisible();
    await expect(page.getByText('check.txt')).toHaveCount(0);
    await expect(page.locator('.list-cap')).toHaveCount(0);
    // One request per page: the internal rows do not count toward the 50 files shown.
    await expect(page.locator('.panel-footer')).toContainText('1 recent files');
    expect(requests).toHaveLength(2);
    expect(requests[0]!.get('sort')).toBe('modified');
    expect(requests[0]!.get('delimiter')).toBeNull();
    expect(requests[1]!.get('cursor')).toBe('r2');
  } finally {
    await cleanupUser(userId);
  }
});

// Inserts listing rows straight into the database: paging and counts need hundreds of files,
// and the listing never reads the stored bytes.
async function seedListing(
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

async function seededDrive(
  context: import('@playwright/test').BrowserContext,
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

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

test('console files: a big drive lists every root folder, pages with Load more, and Recent is exact (seeded)', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const pad = (n: number, w = 3) => String(n).padStart(w, '0');
    const driveId = await seededDrive(context, baseURL!, userId, 'bulk-logs', [
      ...Array.from({ length: 230 }, (_, n) => ({
        path: `/logs/run-${pad(n)}.log`,
        at: minutesAgo(100 + n),
      })),
      ...Array.from({ length: 3 }, (_, n) => ({
        path: `/outputs/summary-${n + 1}.md`,
        at: minutesAgo(10 - n),
      })),
      { path: '/readme.md', at: minutesAgo(5000) },
    ]);
    const listRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/list')) listRequests.push(request.url());
    });
    await page.goto(`/console?drive=${driveId}`);
    const folders = page.locator('[data-kind="folder"]');
    await expect(folders).toHaveCount(2, { timeout: 30_000 });
    await expect(folders.filter({ hasText: 'logs' })).toContainText('230 items');
    await expect(folders.filter({ hasText: 'outputs' })).toContainText('3 items');
    await expect(page.locator('.list-cap')).toHaveCount(0);
    await expect(page.locator('.panel-footer')).toContainText('3 items');
    // One request for the folder view.
    expect(listRequests).toHaveLength(1);
    // Opening a folder from the list is exactly one more request.
    listRequests.length = 0;
    await folders.filter({ hasText: 'outputs' }).getByRole('link').first().click();
    await expect(page.getByText('summary-1.md')).toBeVisible();
    expect(listRequests).toHaveLength(1);
    expect(listRequests[0]).toContain('prefix=%2Foutputs');
    // /logs: 230 files in three pages, no repeats, no cap note.
    await page.goto(`/console?drive=${driveId}&path=/logs`);
    const rows = page.locator('.file-row-name');
    await expect(rows).toHaveCount(100);
    const more = page.getByRole('button', { name: 'Load more', exact: true });
    await more.click();
    await expect(rows).toHaveCount(200);
    await more.click();
    await expect(rows).toHaveCount(230);
    await expect(more).toHaveCount(0);
    await expect(page.locator('.panel-footer')).toContainText('230 items');
    await expect(page.getByText('All 230 items loaded.')).toBeAttached();
    const names = await page.locator('.file-row-name .file-label').allTextContents();
    expect(new Set(names).size).toBe(230);
    await expect(page.locator('.list-cap')).toHaveCount(0);
    // Recent: newest across the whole drive, one request.
    listRequests.length = 0;
    await page.goto(`/console?drive=${driveId}&view=recent`);
    await expect(page.locator('.file-row-name .file-label').first()).toHaveText('summary-3.md', {
      timeout: 30_000,
    });
    await expect(page.locator('.list-cap')).toHaveCount(0);
    expect(listRequests).toHaveLength(1);
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: Show file after Undo finds a file beyond the first page', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const driveId = await seededDrive(
      context,
      baseURL!,
      userId,
      'old-files',
      Array.from({ length: 130 }, (_, n) => ({
        path: `/old/f-${String(n).padStart(3, '0')}.md`,
        at: minutesAgo(1000 - n),
      })),
    );
    // f-000.md is the oldest, so it sits on the second page.
    await page.goto(`/console?drive=${driveId}&path=/old`);
    await page.getByRole('button', { name: 'Load more', exact: true }).click({ timeout: 30_000 });
    const row = page.locator('tr', { has: page.locator('[data-path="/old/f-000.md"]') });
    await row.getByRole('button', { name: /More actions/ }).click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    const toast = page.locator('.toast').first();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(toast).toContainText('Restored', { timeout: 15_000 });
    await toast.getByRole('button', { name: 'Show file' }).click();
    await expect(page.locator('[data-path="/old/f-000.md"]')).toBeFocused({ timeout: 15_000 });
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: a Load more still running on one drive never affects another (mocked API)', async ({
  page,
  context,
  baseURL,
}) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    const make = async (name: string) =>
      (await (
        await context.request.post('/api/console/drives', {
          data: { name },
          headers: { Origin: baseURL! },
        })
      ).json()) as { id: string };
    const a = await make('A drive');
    const b = await make('B drive');
    await page.route('**/api/console/drives/*/list*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('cursor')) {
        await new Promise((done) => setTimeout(done, 1500));
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Listing is unavailable.' } }),
        });
      }
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          items: Array.from({ length: 100 }, (_, n) => ({
            kind: 'file',
            id: `${url.pathname}-${n}`,
            path: `/f-${n}.md`,
            version_id: `v${n}`,
            ciphertext_size: 5,
            created_at: '2026-11-01T00:00:00.000Z',
          })),
          nextCursor: 'next',
        }),
      });
    });
    await page.goto(`/console?drive=${a.id}`);
    await page.getByRole('button', { name: 'Load more', exact: true }).click({ timeout: 30_000 });
    await page.getByTestId('drive-menu-button').click();
    await page.getByRole('button', { name: /B drive/ }).click();
    await expect(page).toHaveURL(new RegExp(`drive=${b.id}`));
    const more = page.getByRole('button', { name: 'Load more', exact: true });
    await expect(more).toBeEnabled({ timeout: 10_000 });
    await page.waitForTimeout(2000);
    await expect(page.getByText('Could not load more')).toHaveCount(0);
    await expect(more).toBeEnabled();
  } finally {
    await cleanupUser(userId);
  }
});

test('console trash: typing in the filter does not reload the list (mocked API)', async ({
  page,
  context,
  baseURL,
}) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await context.request.post('/api/console/drives', {
      data: { name: 'Trash drive' },
      headers: { Origin: baseURL! },
    });
    let loads = 0;
    await page.route('**/api/console/drives/*/trash*', (route) => {
      loads += 1;
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            { id: 'a', path: '/alpha.md', version_id: 'v1', deletedAt: '2026-11-01T00:00:00Z' },
            { id: 'b', path: '/beta.md', version_id: 'v2', deletedAt: '2026-11-01T00:00:00Z' },
          ],
          nextCursor: null,
        }),
      });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: 'Trash', exact: true }).first().click();
    await expect(page.getByText('alpha.md')).toBeVisible({ timeout: 30_000 });
    const before = loads;
    await page.getByLabel('Search deleted files').fill('alpha');
    await expect(page.getByText('beta.md')).toHaveCount(0);
    await page.waitForTimeout(800);
    expect(loads).toBe(before);
  } finally {
    await cleanupUser(userId);
  }
});

// Signs in a fresh test user, creates drives (key backed up, so the key chip stays short) and
// uploads the given paths to each through the real CLI.
async function seedRows(
  context: import('@playwright/test').BrowserContext,
  baseURL: string,
  root: string,
  userId: string,
  drives: { name: string; files: string[] }[],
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
  const created = [];
  for (const { name } of drives) created.push(await post<{ id: string }>('drives', { name }));
  for (const { id } of created) await post(`drives/${id}/key-backup`, { method: 'file' });
  const agent = await post<{ id: string; name: string }>('agents', { name: 'Row agent' });
  const keys = [];
  for (const label of ['Row key one', 'Row key two'])
    keys.push(
      await post<{ token: string }>('keys', {
        label,
        agentId: agent.id,
        driveIds: created.map((item) => item.id),
        scopes: ['read', 'write'],
      }),
    );
  const localFile = join(root, 'note.txt');
  await writeFile(localFile, 'row fixture', { mode: 0o600 });
  const environment = {
    ...process.env,
    AGENT_DRIVE_API_URL: baseURL,
    AGENT_DRIVE_API_KEY: keys[0]!.token,
    AGENT_DRIVE_KEY: randomBytes(32).toString('base64url'),
    AGENT_DRIVE_CONFIG: join(root, 'config.json'),
  };
  for (const [index, { files }] of drives.entries())
    for (const path of files) {
      const upload = await cli(
        ['put', localFile, path, '--drive', created[index]!.id],
        environment,
      );
      expect(upload.status, `CLI upload failed: ${upload.stderr.slice(0, 300)}`).toBe(0);
    }
  return { driveIds: created.map((item) => item.id), agentName: agent.name };
}

test('console row actions: Trash shows Undo at once and Undo restores on the original drive', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-undo-'));
  try {
    const { driveIds } = await seedRows(context, baseURL!, root, userId, [
      { name: 'Undo A', files: ['/notes/a.md', '/notes/b.md', '/notes/c.md'] },
      { name: 'Undo B', files: ['/other/x.md'] },
    ]);
    const [driveA, driveB] = driveIds as [string, string];
    const rows = page.locator('.file-panel tbody tr');
    const rowOf = (name: string) => rows.filter({ hasText: name });
    const toast = page.locator('.toast').last();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/console?drive=${driveA}&path=%2Fnotes`);
    await expect(rows).toHaveCount(3);

    // 1. The toast and the hidden row appear before the slow delete finishes.
    await page.route('**/drives/*/delete', (route) =>
      setTimeout(() => void route.continue(), 1500),
    );
    await rowOf('a.md')
      .getByRole('button', { name: /More actions/ })
      .click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Moved “a.md” to Trash.' }),
    ).toBeVisible({ timeout: 100 });
    await expect(toast.getByRole('button', { name: 'Undo' })).toBeVisible({ timeout: 100 });
    await expect(rowOf('a.md')).toHaveCount(0, { timeout: 100 });
    // a.md was the last row, so focus moved to the row above it (b.md), not lost.
    await expect(rowOf('b.md').locator('.file-row-name')).toBeFocused();

    // 3. The toast is inside the viewport and right of the sidebar.
    const box = (await toast.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(224);
    expect(box.x + box.width).toBeLessThanOrEqual(1440);
    expect(box.y + box.height).toBeLessThanOrEqual(900);

    // 2. Switch drive, then Undo: it restores on drive A.
    await page.getByTestId('drive-menu-button').click();
    await page.getByRole('button', { name: /Undo B/ }).click();
    await expect(page).toHaveURL(new RegExp(`drive=${driveB}`));
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(toast).toContainText('Restored “a.md”.', { timeout: 15_000 });
    await toast.getByRole('button', { name: 'Show file' }).click();
    await expect(page).toHaveURL(new RegExp(`drive=${driveA}`));
    await expect(page).toHaveURL(/path=%2Fnotes/);
    await expect(rowOf('a.md')).toHaveCount(1);
    await expect(rowOf('a.md').locator('.file-row-name')).toBeFocused();
    await page.unroute('**/drives/*/delete');

    // Phone width: the toast fits with 16 px margins.
    await page.setViewportSize({ width: 390, height: 844 });
    await rowOf('c.md')
      .getByRole('button', { name: /More actions/ })
      .click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(toast).toBeVisible();
    const phone = (await toast.boundingBox())!;
    expect(phone.x).toBeGreaterThanOrEqual(0);
    expect(phone.x + phone.width).toBeLessThanOrEqual(390);
    expect(phone.y + phone.height).toBeLessThanOrEqual(844);
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 900 });

    // 4. A failed delete brings the row back and says so.
    await page.route('**/drives/*/delete', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Storage is unavailable.' } }),
      }),
    );
    await rowOf('b.md')
      .getByRole('button', { name: /More actions/ })
      .click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Could not move “b.md” to Trash.' }),
    ).toBeVisible();
    await expect(rowOf('b.md')).toHaveCount(1);
    await page.unroute('**/drives/*/delete');

    // Two Undo toasts coexist: trashing a second file keeps the first one's Undo.
    while (await page.locator('.toast-dismiss').count())
      await page.locator('.toast-dismiss').first().click();
    await rowOf('b.md')
      .getByRole('button', { name: /More actions/ })
      .click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await rowOf('a.md')
      .getByRole('button', { name: /More actions/ })
      .click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(page.locator('.toast')).toHaveCount(2);
    await expect(page.locator('.toast').first()).toContainText('“b.md”');
    // One empty live region stays mounted and carries the text.
    await expect(page.getByRole('status').filter({ hasText: /Moved/ })).toHaveText(
      'Moved “a.md” to Trash.',
    );
    // Undo the first one by keyboard: the same button stays focused as "Show file".
    const firstUndo = page.locator('.toast').first().getByRole('button', { name: 'Undo' });
    await firstUndo.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.toast').first()).toContainText('Restored “b.md”.', {
      timeout: 15_000,
    });
    await expect(
      page.locator('.toast').first().getByRole('button', { name: 'Show file' }),
    ).toBeFocused();
    await expect(page.locator('.toast').nth(1)).toContainText('Moved “a.md” to Trash.');
    while (await page.locator('.toast-dismiss').count())
      await page.locator('.toast-dismiss').first().click();

    // 5. The toast stays for 8 s, pauses on hover, and is gone after that.
    await page.clock.install();
    await rowOf('b.md')
      .getByRole('button', { name: /More actions/ })
      .click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(toast).toContainText('Moved “b.md” to Trash.');
    await page.clock.runFor(7_500);
    await expect(toast).toBeVisible();
    await toast.hover();
    await page.clock.runFor(20_000);
    await expect(toast).toBeVisible();
    await page.mouse.move(700, 100);
    await page.clock.runFor(9_000);
    await expect(toast).toHaveCount(0);
  } finally {
    await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});

test('console confirms: revoke agent names it and the key count; no Revoke at 0 keys', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-confirm-'));
  try {
    const { agentName } = await seedRows(context, baseURL!, root, userId, [
      { name: 'Confirm drive', files: ['/a.md'] },
    ]);
    const nativeDialogs: string[] = [];
    page.on('dialog', (dialog) => {
      nativeDialogs.push(dialog.message());
      void dialog.dismiss();
    });
    await page.goto('/console');
    await page.getByRole('button', { name: 'Agents', exact: true }).click();
    await page.getByRole('button', { name: `Revoke access for ${agentName}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Revoke access for ${agentName}?` });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('2 active API keys stop working now.');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    // Cancel changes nothing.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('2 active keys')).toBeVisible();
    await page.getByRole('button', { name: `Revoke access for ${agentName}`, exact: true }).click();
    await page.getByRole('button', { name: 'Revoke 2 keys', exact: true }).click();
    await expect(page.locator('.toast')).toContainText(`Revoked access for ${agentName}.`);
    await expect(page.getByText('Access revoked')).toBeVisible();
    await expect(
      page.getByRole('button', { name: `Revoke access for ${agentName}`, exact: true }),
    ).toHaveCount(0);

    // A single key uses the key dialog.
    await page.getByRole('button', { name: 'API keys', exact: true }).click();
    for (const key of ['Row key one', 'Row key two'])
      await expect(page.getByRole('button', { name: `Revoke ${key}`, exact: true })).toBeDisabled();
    expect(nativeDialogs).toEqual([]);
  } finally {
    await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});

test('console row menu: arrow keys and spacing', async ({ page, context, baseURL }) => {
  test.setTimeout(180_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-menu-'));
  try {
    await seedRows(context, baseURL!, root, userId, [{ name: 'Menu drive', files: ['/m.md'] }]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/console');
    const opener = page.getByRole('button', { name: /More actions for m\.md/ });
    await expect(opener).toBeVisible();
    await opener.focus();
    await page.keyboard.press('Enter');
    const items = rowMenu(page).locator('button.menu-item');
    await expect(items.first()).toBeFocused();
    await expect(items.first()).toHaveText('Versions');
    const count = await items.count();
    for (let index = 1; index < count; index += 1) {
      await page.keyboard.press('ArrowDown');
      await expect(items.nth(index)).toBeFocused();
    }
    await expect(items.last()).toHaveText('Trash');
    await page.keyboard.press('ArrowDown');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(items.last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(items.last()).toBeFocused();
    // Trash sits apart from the item above it.
    const above = (await items.nth(count - 2).boundingBox())!;
    const trash = (await items.last().boundingBox())!;
    expect(trash.y - (above.y + above.height)).toBeGreaterThanOrEqual(8);
    await page.keyboard.press('Escape');
    await expect(rowMenu(page)).toHaveCount(0);
    await expect(opener).toBeFocused();

    // The key chip menu answers the same keys.
    await page.getByTestId('key-chip').click();
    await expect(page.getByTestId('key-menu').locator('button').first()).toBeFocused();
  } finally {
    await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});

test('console preview: decrypts in the tab, shows HTML as source, renders SVG without scripts, and revokes blob URLs', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-preview-'));
  const driveKey = randomBytes(32).toString('base64url');
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    const post = async <T>(path: string, data: unknown) =>
      (await (
        await context.request.post(`/api/console/${path}`, { data, headers: { Origin: baseURL! } })
      ).json()) as T;
    const drive = await post<{ id: string }>('drives', { name: 'Preview drive' });
    const agent = await post<{ id: string }>('agents', { name: 'Preview agent' });
    const key = await post<{ token: string }>('keys', {
      label: 'Preview key',
      agentId: agent.id,
      driveIds: [drive.id],
      scopes: ['read', 'write'],
    });
    const environment = {
      ...process.env,
      AGENT_DRIVE_API_URL: baseURL,
      AGENT_DRIVE_API_KEY: key.token,
      AGENT_DRIVE_KEY: driveKey,
      AGENT_DRIVE_CONFIG: join(root, 'config.json'),
    };
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    );
    // A distinct sentinel per previewed file: none may appear in any request or console message.
    const sentinels = Object.fromEntries(
      [
        'notes.md',
        'evil.html',
        'evil.svg',
        'logo.svg',
        'pixel.png',
        'disguised.png',
        'doc.pdf',
        'swap.txt',
      ].map((name) => [name, `SENTINEL-${name.replace('.', '-')}-${randomUUID()}`]),
    ) as Record<string, string>;
    const pdf = Buffer.from(
      `%${sentinels['doc.pdf']}\n%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`,
    );
    const plaintext = {
      'notes.md': `# Title\n<b>bold</b>\n${sentinels['notes.md']}\n`,
      'evil.html': `<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>${sentinels['evil.html']}`,
      'evil.svg': `<svg xmlns="http://www.w3.org/2000/svg" onload="window.__pwned=1"/>${sentinels['evil.svg']}`,
      'logo.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" onload="window.__pwned=1"><script>window.__pwned=1</script><rect width="40" height="20" fill="#3B82F6"/><image href="http://svg-leak.invalid/pixel.png" width="1" height="1"/><desc>${sentinels['logo.svg']}</desc></svg>`,
      'pixel.png': Buffer.concat([png, Buffer.from(sentinels['pixel.png']!)]),
      'disguised.png': `<html><script>window.__pwned=1</script>${sentinels['disguised.png']}</html>`,
      'swap.txt': sentinels['swap.txt']!,
      'doc.pdf': pdf,
      'big.log': Buffer.alloc(10.5 * 1024 * 1024, 'a'),
    };
    for (const [name, content] of Object.entries(plaintext)) {
      const local = join(root, name);
      await writeFile(local, content, { mode: 0o600 });
      const upload = await cli(['put', local, `/p/${name}`, '--drive', drive.id], environment);
      expect(upload.status, `upload ${name}: ${upload.stderr.slice(0, 300)}`).toBe(0);
    }
    const recovery = join(root, 'right.key.json');
    await writeFile(
      recovery,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: driveKey }),
    );
    await page.addInitScript(() => {
      const w = window as unknown as { __made: string[]; __revoked: string[] };
      w.__made = [];
      w.__revoked = [];
      (w as unknown as { __imgErrors: string[] }).__imgErrors = [];
      window.addEventListener(
        'error',
        (event) => {
          if (event.target instanceof HTMLImageElement)
            (w as unknown as { __imgErrors: string[] }).__imgErrors.push(event.target.src);
        },
        true,
      );
      const make = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob: Blob | MediaSource) => {
        const url = make(blob);
        w.__made.push(`${(blob as Blob).type}|${url}`);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        w.__revoked.push(url);
        revoke(url);
      };
    });
    // Every request (any URL, method, header, body) and every console message.
    const requests: string[] = [];
    const consoleText: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', (request) =>
      requests.push(
        `${request.method()} ${request.url()} ${JSON.stringify(request.headers())} ${request.postData() ?? ''}`,
      ),
    );
    page.on('console', (message) => consoleText.push(message.text()));
    page.on('pageerror', (error) => {
      consoleText.push(String(error));
      pageErrors.push(String(error));
    });

    await page.goto('/console?path=/p');
    const nameButton = (name: string) => page.getByTitle(`Preview ${name}`, { exact: true });
    const preview = (name: string) => page.getByRole('dialog', { name });

    // 1. No key: the unlock dialog says the file opens afterwards, then the text is escaped.
    await nameButton('notes.md').click();
    await expect(page.getByText('After the key loads, notes.md opens.')).toBeVisible();
    await page.getByLabel('Choose recovery file').setInputFiles(recovery);
    await expect(preview('notes.md').locator('pre.preview-text')).toHaveText(
      `# Title\n<b>bold</b>\n${sentinels['notes.md']}\n`,
    );
    await expect(preview('notes.md').locator('b')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // A stalled ciphertext fetch stays dismissible and closing it cancels its visible result.
    // The preview's AbortSignal cancels the request, so no response — and no 502 — ever
    // arrives; synchronize on the route interception and the request's failure instead.
    let releasePreview!: () => void;
    const heldPreview = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let previewIntercepted!: () => void;
    const intercepted = new Promise<void>((resolve) => {
      previewIntercepted = resolve;
    });
    let previewSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      previewSettled = resolve;
    });
    const getRoute = '**/api/console/drives/*/get?*';
    await page.route(getRoute, async (route) => {
      previewIntercepted();
      await heldPreview;
      // The request may already be canceled; fulfilling a dead route rejects, so settle
      // the handler best-effort either way.
      await route
        .fulfill({ status: 502, contentType: 'application/json', body: '{}' })
        .catch(() => undefined);
      previewSettled();
    });
    const previewRequest = page.waitForRequest((request) => request.url().includes('/get?'));
    const canceledRequest = page.waitForEvent('requestfailed', (request) =>
      request.url().includes('/get?'),
    );
    await nameButton('evil.html').click();
    await previewRequest;
    await intercepted;
    await expect(
      preview('evil.html').getByText('Decrypting evil.html in your browser…'),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await canceledRequest;
    releasePreview();
    await settled;
    await page.unroute(getRoute);
    expect(pageErrors).toEqual([]);

    // 2. HTML is source text. SVG renders only as an <img> from a data: URL, so its scripts never
    // run and it never gets a same-origin blob URL. A PNG whose bytes are HTML is not rendered.
    await nameButton('evil.html').click();
    await expect(preview('evil.html').locator('pre.preview-text')).toContainText(
      'onerror="window.__pwned=1"',
    );
    await expect(preview('evil.html').locator('iframe, img, svg, script')).toHaveCount(0);
    await page.keyboard.press('Escape');
    const blobsBeforeSvg = await page.evaluate(
      () => (window as unknown as { __made: string[] }).__made.length,
    );
    await nameButton('logo.svg').click();
    const svgImage = preview('logo.svg').locator('img');
    await expect(svgImage).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/);
    await expect
      .poll(() => svgImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBe(40);
    await expect(preview('logo.svg').locator('iframe, svg, script, pre')).toHaveCount(0);
    // An SVG drawn by <img> fetches nothing, so it cannot leak that it was opened.
    expect(requests.filter((line) => line.includes('svg-leak.invalid'))).toEqual([]);
    await page.keyboard.press('Escape');
    // Malformed SVG (content after the root) fails to decode and says so.
    await nameButton('evil.svg').click();
    await expect(preview('evil.svg').getByText('This image could not be shown.')).toBeVisible();
    await page.keyboard.press('Escape');
    expect(
      await page.evaluate(() => (window as unknown as { __made: string[] }).__made.length),
    ).toBe(blobsBeforeSvg);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    );
    await nameButton('disguised.png').click();
    await expect(page.getByRole('dialog', { name: 'disguised.png' })).toBeVisible();
    await expect(page.getByText('This image could not be shown.')).toBeVisible();
    // A real image error event fired for the blob URL the console made for this file.
    const madeNow = await page.evaluate(() => (window as unknown as { __made: string[] }).__made);
    const disguisedUrl = madeNow.at(-1)!.split('|')[1];
    expect(madeNow.at(-1)).toMatch(/^image\/png\|blob:/);
    expect(
      await page.evaluate(() => (window as unknown as { __imgErrors: string[] }).__imgErrors),
    ).toContain(disguisedUrl);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    );
    await page.keyboard.press('Escape');

    // 3. A real image comes from a console-typed blob and is revoked on Esc.
    await nameButton('pixel.png').click();
    const image = preview('pixel.png').locator('img');
    await expect(image).toBeVisible();
    expect(await image.getAttribute('src')).toMatch(/^blob:/);
    expect(await image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    const imageUrl = await image.getAttribute('src');
    await page.keyboard.press('Escape');
    expect(
      await page.evaluate(() => (window as unknown as { __revoked: string[] }).__revoked),
    ).toContain(imageUrl);
    await expect(nameButton('pixel.png')).toBeFocused();

    // 4. PDF: never embedded. Closing without opening revokes at once; opening goes to a tab
    // with no opener, and the URL stays alive for the new tab.
    await nameButton('doc.pdf').click();
    await expect(preview('doc.pdf').getByText('PDF files open in a separate tab.')).toBeVisible();
    await expect(page.locator('dialog iframe, dialog embed, dialog object')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await nameButton('doc.pdf').click();
    const openPdf = preview('doc.pdf').getByRole('button', { name: 'Open PDF in new tab' });
    await expect(openPdf).toBeEnabled();
    const popupPromise = context.waitForEvent('page');
    await openPdf.click();
    const popup = await popupPromise;
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    const pdfUrls = (
      await page.evaluate(() => (window as unknown as { __made: string[] }).__made)
    ).filter((entry) => entry.startsWith('application/pdf|'));
    expect(pdfUrls).toHaveLength(2);
    await page.keyboard.press('Escape');
    const revokedNow = await page.evaluate(
      () => (window as unknown as { __revoked: string[] }).__revoked,
    );
    expect(revokedNow).toContain(pdfUrls[0]!.split('|')[1]);
    expect(revokedNow).not.toContain(pdfUrls[1]!.split('|')[1]);
    await popup.close();

    // 5. Over the cap: no request for the file.
    const before = requests.length;
    await nameButton('big.log').click();
    await expect(page.getByText(/Too large to preview/)).toBeVisible();
    expect(requests.slice(before).some((entry) => entry.includes('big.log'))).toBe(false);
    await page.keyboard.press('Escape');

    // 5b. The preview shows the version that was listed, even if an agent replaced the file
    // after the list loaded: the request is pinned to that version id.
    const swapLocal = join(root, 'swap-big.txt');
    await writeFile(swapLocal, Buffer.alloc(10.5 * 1024 * 1024, 'b'));
    const current = (await (
      await context.request.get(
        `/api/console/drives/${drive.id}/get?path=%2Fp%2Fswap.txt&metadataOnly=1`,
      )
    ).json()) as { id: string };
    const swapped = await cli(
      ['put', swapLocal, '/p/swap.txt', '--drive', drive.id, '--if-version', current.id],
      environment,
    );
    expect(swapped.status, swapped.stderr.slice(0, 300)).toBe(0);
    const beforeSwap = requests.length;
    await nameButton('swap.txt').click();
    await expect(preview('swap.txt').locator('pre.preview-text')).toHaveText(
      sentinels['swap.txt']!,
    );
    expect(
      requests
        .slice(beforeSwap)
        .some((entry) => /\/get\?path=%2Fp%2Fswap\.txt&versionId=/.test(entry)),
    ).toBe(true);
    await page.keyboard.press('Escape');

    // 6. Neither the key nor any previewed plaintext crossed the network, console or storage.
    await expectNoStoredSecrets(page, driveKey, ['agent-drive:last-drive']);
    const outbound = [...requests, ...consoleText].join('\n');
    expect(outbound).not.toContain(driveKey);
    for (const value of [...Object.values(sentinels), '<b>bold</b>'])
      expect(outbound).not.toContain(value);
  } finally {
    await rm(root, { recursive: true, force: true });
    await cleanupUser(userId);
  }
});

test('console preview: owner-opened MP4 and WebM play in the panel; undecodable or oversized video keeps the Download path', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-video-'));
  const driveKey = randomBytes(32).toString('base64url');
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    const post = async <T>(path: string, data: unknown) =>
      (await (
        await context.request.post(`/api/console/${path}`, { data, headers: { Origin: baseURL! } })
      ).json()) as T;
    const drive = await post<{ id: string }>('drives', { name: 'Video drive' });
    const agent = await post<{ id: string }>('agents', { name: 'Video agent' });
    const key = await post<{ token: string }>('keys', {
      label: 'Video key',
      agentId: agent.id,
      driveIds: [drive.id],
      scopes: ['read', 'write'],
    });
    const environment = {
      ...process.env,
      AGENT_DRIVE_API_URL: baseURL,
      AGENT_DRIVE_API_KEY: key.token,
      AGENT_DRIVE_KEY: driveKey,
      AGENT_DRIVE_CONFIG: join(root, 'config.json'),
    };

    // The clips are made here, in the test browser: a canvas recorded by MediaRecorder
    // is a real, short file in each container — no fixture bytes and no ffmpeg.
    await page.goto('/console');
    const record = (mimeType: string) =>
      page.evaluate(async (mime) => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const ctx = canvas.getContext('2d')!;
        const recorder = new MediaRecorder(canvas.captureStream(10), { mimeType: mime });
        const chunks: Blob[] = [];
        recorder.ondataavailable = (event) => {
          if (event.data.size) chunks.push(event.data);
        };
        const stopped = new Promise<void>((resolve) => {
          recorder.onstop = () => resolve();
        });
        recorder.start();
        const start = performance.now();
        await new Promise<void>((resolve) => {
          const draw = () => {
            ctx.fillStyle = `hsl(${Math.round((performance.now() - start) / 5)}, 70%, 45%)`;
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#fff';
            ctx.font = '20px sans-serif';
            ctx.fillText('clip', 10, 30);
            if (performance.now() - start < 700) requestAnimationFrame(draw);
            else resolve();
          };
          draw();
        });
        recorder.stop();
        await stopped;
        const url = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(new Blob(chunks, { type: mime }));
        });
        return url.split(',')[1]!;
      }, mimeType);

    const plaintext = {
      'clip.webm': Buffer.from(await record('video/webm'), 'base64'),
      'clip.mp4': Buffer.from(await record('video/mp4'), 'base64'),
      'broken.mp4': Buffer.from('<html><script>window.__pwned=1</script>not a video'),
      'movie.mov': Buffer.from('quicktime placeholder'),
      'big.mp4': Buffer.alloc(10.5 * 1024 * 1024, 'v'),
    };
    for (const [name, content] of Object.entries(plaintext)) {
      const local = join(root, name);
      await writeFile(local, content, { mode: 0o600 });
      const upload = await cli(['put', local, `/v/${name}`, '--drive', drive.id], environment);
      expect(upload.status, `upload ${name}: ${upload.stderr.slice(0, 300)}`).toBe(0);
    }
    const recovery = join(root, 'video.key.json');
    await writeFile(
      recovery,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: driveKey }),
    );
    await page.addInitScript(() => {
      const w = window as unknown as { __made: string[]; __revoked: string[] };
      w.__made = [];
      w.__revoked = [];
      const make = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob: Blob | MediaSource) => {
        const url = make(blob);
        w.__made.push(`${(blob as Blob).type}|${url}`);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        w.__revoked.push(url);
        revoke(url);
      };
    });
    const requests: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('pageerror', (error) => pageErrors.push(String(error)));

    await page.goto('/console?path=/v');
    const nameButton = (name: string) => page.getByTitle(`Preview ${name}`, { exact: true });
    const preview = (name: string) => page.getByRole('dialog', { name });

    // The open dialog holds a playing, fitted video whose blob URL dies with it.
    const expectPlays = async (name: string) => {
      const video = preview(name).locator('video.preview-video');
      await expect(video).toBeVisible();
      const src = await video.getAttribute('src');
      expect(src).toMatch(/^blob:/);
      await expect(video).toHaveAttribute('controls', /.*/);
      await expect(video).toHaveAttribute('controlslist', 'nodownload');
      expect(await video.getAttribute('autoplay')).toBeNull();
      // loadedmetadata: intrinsic size and duration are known before any play.
      await expect
        .poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState))
        .toBeGreaterThanOrEqual(1);
      expect(await video.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(160);
      expect(await video.evaluate((el: HTMLVideoElement) => el.duration)).toBeGreaterThan(0.3);
      await video.evaluate((el: HTMLVideoElement) => el.play());
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
      await video.evaluate((el: HTMLVideoElement) => el.pause());
      const box = (await video.boundingBox())!;
      const dialog = (await preview(name).boundingBox())!;
      const body = (await preview(name).locator('.preview-body').boundingBox())!;
      expect(box.width).toBeLessThanOrEqual(body.width);
      expect(box.height).toBeLessThanOrEqual(dialog.height);
      // The 160x90 clip must fill the body (letterboxed), not sit at intrinsic
      // size — the regression rendered it 160px wide inside a ~960px dialog.
      expect(box.width).toBeGreaterThan(body.width * 0.9);
      expect(box.height).toBeGreaterThan(body.height * 0.8);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(
        await page.evaluate(() => (window as unknown as { __revoked: string[] }).__revoked),
      ).toContain(src);
    };

    // 1. On a locked drive the first Preview asks for the key, then the WebM plays.
    await nameButton('clip.webm').click();
    await expect(page.getByText('After the key loads, clip.webm opens.')).toBeVisible();
    await page.getByLabel('Choose recovery file').setInputFiles(recovery);
    await expectPlays('clip.webm');
    expect(
      await page.evaluate(() => (window as unknown as { __made: string[] }).__made),
    ).toContainEqual(expect.stringMatching(/^video\/webm\|blob:/));

    // 2. The MP4 plays the same way.
    await nameButton('clip.mp4').click();
    await expectPlays('clip.mp4');
    expect(
      await page.evaluate(() => (window as unknown as { __made: string[] }).__made),
    ).toContainEqual(expect.stringMatching(/^video\/mp4\|blob:/));

    // 3. The panel still fits on a phone-sized viewport.
    await page.setViewportSize({ width: 390, height: 844 });
    await nameButton('clip.webm').click();
    const video = preview('clip.webm').locator('video.preview-video');
    await expect(video).toBeVisible();
    const fit = (await video.boundingBox())!;
    const dialogBox = (await preview('clip.webm').boundingBox())!;
    expect(fit.width).toBeLessThanOrEqual(dialogBox.width);
    expect(fit.height).toBeLessThanOrEqual(dialogBox.height);
    expect(fit.width).toBeLessThanOrEqual(390);
    expect(fit.width).toBeGreaterThan(dialogBox.width * 0.8);
    const footerBox = (await preview('clip.webm').locator('.preview-footer').boundingBox())!;
    expect(footerBox.y).toBeGreaterThanOrEqual(fit.y + fit.height);
    expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(844);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 720 });

    // 4. A container on the allowlist whose bytes the browser cannot decode keeps the
    // Download path, and the download carries the decrypted bytes — never rendered HTML.
    await nameButton('broken.mp4').click();
    await expect(
      preview('broken.mp4').getByText(
        'This video can’t be played in this browser. Download it to open it on your computer.',
      ),
    ).toBeVisible();
    const savedBroken = page.waitForEvent('download');
    await preview('broken.mp4').getByRole('button', { name: 'Download', exact: true }).click();
    const brokenDownload = await savedBroken;
    expect(brokenDownload.suggestedFilename()).toBe('broken.mp4');
    expect(await readFile((await brokenDownload.path())!)).toEqual(plaintext['broken.mp4']);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    );
    await page.keyboard.press('Escape');

    // 5. Over the preview cap there is no file fetch at all; Download still works.
    const beforeBig = requests.length;
    await nameButton('big.mp4').click();
    await expect(preview('big.mp4').getByText(/Too large to preview/)).toBeVisible();
    expect(requests.slice(beforeBig).some((entry) => entry.includes('/get?'))).toBe(false);
    const savedBig = page.waitForEvent('download');
    await preview('big.mp4').getByRole('button', { name: 'Download', exact: true }).click();
    expect((await savedBig).suggestedFilename()).toBe('big.mp4');
    await page.keyboard.press('Escape');

    // 6. A container outside the allowlist gets no preview and no blob URL.
    const madeSoFar = (
      await page.evaluate(() => (window as unknown as { __made: string[] }).__made)
    ).length;
    await nameButton('movie.mov').click();
    await expect(preview('movie.mov').getByText('No preview for this file type.')).toBeVisible();
    await page.keyboard.press('Escape');
    expect(
      await page.evaluate(() => (window as unknown as { __made: string[] }).__made),
    ).toHaveLength(madeSoFar);

    // 7. No secret and no rendered payload left the tab.
    await expectNoStoredSecrets(page, driveKey, ['agent-drive:last-drive']);
    expect(pageErrors).toEqual([]);
    expect(requests.join('\n')).not.toContain(driveKey);
  } finally {
    await rm(root, { recursive: true, force: true });
    await cleanupUser(userId);
  }
});
