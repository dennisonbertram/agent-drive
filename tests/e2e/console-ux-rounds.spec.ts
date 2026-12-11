import { test, expect, type Locator } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  cleanupUser,
  cli,
  expectNoStoredSecrets,
  minutesAgo,
  rowMenu,
  seededDrive,
} from './console-helpers';

test('ux round 10: share IDs identify links through both revoke confirmations', async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-share-'));
  const driveKey = randomBytes(32).toString('base64url');
  const body = `share body ${randomUUID()}\n`;
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    const post = async <T>(path: string, data: unknown) =>
      (await (
        await context.request.post(`/api/console/${path}`, { data, headers: { Origin: baseURL! } })
      ).json()) as T;
    const drive = await post<{ id: string }>('drives', { name: 'Share drive' });
    const agent = await post<{ id: string }>('agents', { name: 'Share agent' });
    const key = await post<{ token: string }>('keys', {
      label: 'Share key',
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
    const local = join(root, 'report.md');
    await writeFile(local, body, { mode: 0o600 });
    const upload = await cli(['put', local, '/s/report.md', '--drive', drive.id], environment);
    expect(upload.status, upload.stderr.slice(0, 300)).toBe(0);
    const recovery = join(root, 'right.key.json');
    await writeFile(
      recovery,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: driveKey }),
    );

    // Every request (URL, headers, body) and every console message.
    const requests: string[] = [];
    const consoleText: string[] = [];
    const sharePosts: { url: string; body: Record<string, unknown> }[] = [];
    const shareDeletes: string[] = [];
    let shareListLoads = 0;
    page.on('request', (request) => {
      requests.push(
        `${request.method()} ${request.url()} ${JSON.stringify(request.headers())} ${request.postData() ?? ''}`,
      );
      if (request.method() === 'POST' && /\/drives\/[^/]+\/shares$/.test(request.url()))
        sharePosts.push({ url: request.url(), body: request.postDataJSON() });
      if (request.method() === 'DELETE' && /\/drives\/[^/]+\/shares\/[^/]+$/.test(request.url()))
        shareDeletes.push(request.url().split('/').at(-1)!);
      if (request.method() === 'GET' && /\/drives\/[^/]+\/shares\?/.test(request.url()))
        shareListLoads += 1;
    });
    page.on('console', (message) => consoleText.push(message.text()));
    page.on('pageerror', (error) => consoleText.push(String(error)));
    await page.addInitScript(countClipboardWrites);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/console?drive=${drive.id}&path=%2Fs`);
    const row = page.locator('.file-panel tbody tr').filter({ hasText: 'report.md' });
    const dialog = page.getByRole('dialog', { name: 'Share report.md' });
    const openShare = async () => {
      await row.getByRole('button', { name: /More actions/ }).click();
      await rowMenu(page).getByRole('button', { name: 'Share', exact: true }).click();
    };

    // 1. No key: the unlock dialog says what happens next, then the Share dialog opens.
    await openShare();
    await expect(page.getByText('After the key loads, you can share report.md.')).toBeVisible();
    await page.getByLabel('Choose recovery file').setInputFiles(recovery);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('radio', { name: '7 days' })).toBeChecked();

    // 2. One click: one POST, the link in the clipboard, the key only in its fragment.
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    await expect(dialog.getByRole('status')).toContainText('Link copied.');
    const url1 = await page.evaluate(() => navigator.clipboard.readText());
    expect(url1).toMatch(/\/s\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/);
    expect(sharePosts).toHaveLength(1);
    expect(Object.keys(sharePosts[0]!.body).sort()).toEqual(['expiresAt', 'path', 'versionId']);
    const ahead = Date.parse(String(sharePosts[0]!.body.expiresAt)) - Date.now();
    expect(Math.abs(ahead - 7 * 86_400_000)).toBeLessThan(5 * 60_000);
    expect(page.url()).not.toContain('#k=');

    // 3. A fresh browser context downloads the same bytes from the link.
    const outsider = await browser.newContext({ acceptDownloads: true });
    try {
      const guest = await outsider.newPage();
      await guest.goto(url1);
      const download = guest.waitForEvent('download', { timeout: 20_000 });
      await guest.getByRole('button', { name: 'Download' }).click({ timeout: 20_000 });
      expect((await readFile((await (await download).path())!)).toString()).toBe(body);
    } finally {
      await outsider.close();
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // 4. A clipboard failure keeps one link and shows it in a read-only field; retrying creates nothing.
    await openShare();
    await expect(dialog).toBeVisible();
    await page.evaluate(() => {
      const deny = () => Promise.reject(new Error('denied'));
      Object.defineProperty(navigator.clipboard, 'write', { value: deny, configurable: true });
      Object.defineProperty(navigator.clipboard, 'writeText', { value: deny, configurable: true });
    });
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    const field = dialog.getByLabel('Share link');
    await expect(field).toBeVisible();
    await expect(field).toHaveJSProperty('readOnly', true);
    await expect(dialog.getByRole('status')).toContainText('Copy failed.');
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    await expect(field).toBeVisible();
    expect(sharePosts).toHaveLength(2);
    await expect(field).toHaveValue(/\/s\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/);
    const url2 = await field.inputValue();
    expect(url2).not.toBe(url1);
    const firstId = new URL(url1).pathname.split('/').at(-1)!;
    const secondId = new URL(url2).pathname.split('/').at(-1)!;

    // 5. Full IDs identify links before the two-step revoke confirmation.
    const links = dialog.getByTestId('share-link-row');
    await expect(links).toHaveCount(2);
    const loadsBefore = shareListLoads;
    const firstLink = links.filter({ hasText: `Link ID: ${firstId}` });
    const secondLink = links.filter({ hasText: `Link ID: ${secondId}` });
    await expect(firstLink).toHaveCount(1);
    await expect(secondLink).toHaveCount(1);
    const secondIdText = secondLink.getByText(`Link ID: ${secondId}`, { exact: true });
    await expect(secondIdText).toBeVisible();
    expect(await secondIdText.evaluate((element) => element.closest('.file-meta'))).toBeNull();
    await secondLink.getByRole('button', { name: 'Revoke' }).click();
    const secondQuestion = `Stop link ${secondId} for report.md?`;
    await expect(secondLink.getByRole('group', { name: secondQuestion })).toBeVisible();
    await expect(secondLink).toContainText(secondQuestion);
    // Focus follows the control: Revoke -> Revoke link; Cancel -> back to Revoke.
    await expect(secondLink.getByRole('button', { name: 'Revoke link' })).toBeFocused();
    await secondLink.getByRole('button', { name: 'Cancel' }).click();
    expect(shareDeletes).toEqual([]);
    await expect(secondLink.getByRole('button', { name: 'Revoke', exact: true })).toBeFocused();
    await secondLink.getByRole('button', { name: 'Revoke', exact: true }).click();
    await secondLink.getByRole('button', { name: 'Revoke link' }).click();
    await expect(secondLink).toContainText('Revoked');
    expect(shareDeletes).toEqual([secondId]);
    // After success focus lands on the new status text, not on <body>.
    await expect(secondLink.locator('.share-state')).toBeFocused();
    expect(shareListLoads).toBe(loadsBefore);
    await expect(firstLink).toContainText('Active');
    const revokedGuest = await browser.newContext();
    try {
      const guest = await revokedGuest.newPage();
      await guest.goto(url2);
      await expect(guest.getByTestId('share-error-share_revoked')).toBeVisible();
    } finally {
      await revokedGuest.close();
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    // Closing the dialog leaves no key or key-bearing URL in the page, and no further clipboard writes.
    const afterClose = await page.evaluate(() => ({
      html: document.documentElement.outerHTML,
      writes: (window as unknown as { __clipWrites: number }).__clipWrites,
    }));
    for (const secret of [url2.split('#k=')[1]!, url1.split('#k=')[1]!, '#k=', driveKey])
      expect(afterClose.html).not.toContain(secret);
    await page.waitForTimeout(500);
    expect(
      await page.evaluate(() => (window as unknown as { __clipWrites: number }).__clipWrites),
    ).toBe(afterClose.writes);

    // 6. The Shared view lists both and survives a reload.
    await page.reload();
    await page.getByRole('button', { name: 'Shared', exact: true }).click();
    await expect(page).toHaveURL(/view=shared/);
    const shared = page.locator('.file-panel tbody tr');
    await expect(shared).toHaveCount(2);
    const sharedFirst = shared.filter({ hasText: `Link ID: ${firstId}` });
    const sharedSecond = shared.filter({ hasText: `Link ID: ${secondId}` });
    await expect(sharedFirst).toHaveCount(1);
    await expect(sharedSecond).toHaveCount(1);
    for (const [row, id] of [
      [sharedFirst, firstId],
      [sharedSecond, secondId],
    ] as const) {
      const idText = row.getByText(`Link ID: ${id}`, { exact: true });
      await expect(idText).toBeVisible();
      expect(await idText.evaluate((element) => element.closest('.file-meta'))).toBeNull();
    }
    await sharedFirst.getByRole('button', { name: 'Revoke', exact: true }).click();
    const sharedQuestion = `Stop link ${firstId} for report.md?`;
    await expect(sharedFirst.getByRole('group', { name: sharedQuestion })).toBeVisible();
    await expect(sharedFirst).toContainText(sharedQuestion);
    await expect(sharedFirst.getByRole('button', { name: 'Revoke link' })).toBeFocused();
    await sharedFirst.getByRole('button', { name: 'Cancel' }).click();
    expect(shareDeletes).toEqual([secondId]);
    await expect(sharedFirst.getByRole('button', { name: 'Revoke', exact: true })).toBeFocused();
    await expect(shared.filter({ hasText: 'Active' })).toHaveCount(1);
    await expect(shared.filter({ hasText: 'Revoked' })).toHaveCount(1);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Shared', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(shared).toHaveCount(2);

    // 7. Trash mentions the live link; Undo turns it back on.
    await page.goto(`/console?drive=${drive.id}&path=%2Fs`);
    await row.getByRole('button', { name: /More actions/ }).click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    const toast = page.locator('.toast').last();
    await expect(toast).toContainText('Moved “report.md” to Trash.');
    await expect(toast).toContainText('Its 1 share link stops working until you restore it.');
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(toast).toContainText('Restored “report.md”.', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Shared', exact: true }).click();
    await expect(shared.filter({ hasText: 'Active' })).toHaveCount(1);

    // 7b. A link whose file is in Trash is labelled and can still be revoked.
    await page.goto(`/console?drive=${drive.id}&path=%2Fs`);
    await row.getByRole('button', { name: /More actions/ }).click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(page.locator('.toast').last()).toContainText('Its 1 share link stops working');
    await page.getByRole('button', { name: 'Shared', exact: true }).click();
    const trashed = shared.filter({ hasText: 'Unavailable (file in Trash)' });
    await expect(trashed).toHaveCount(1);
    await trashed.getByRole('button', { name: 'Revoke', exact: true }).click();
    await trashed.getByRole('button', { name: 'Revoke link' }).click();
    await expect(shared.filter({ hasText: 'Revoked' })).toHaveCount(2);

    // 8. Neither the drive key nor any file key crossed the network, console or storage.
    const fileKeys = [url1, url2].map((url) => url.split('#k=')[1]!);
    await expectNoStoredSecrets(page, driveKey, ['agent-drive:last-drive']);
    const outbound = [...requests, ...consoleText].join('\n');
    expect(outbound).not.toContain(driveKey);
    expect(outbound).not.toContain('#k=');
    for (const fileKey of fileKeys) {
      expect(outbound).not.toContain(fileKey);
      const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      expect(stored).not.toContain(fileKey);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await cleanupUser(userId);
  }
});

// Counts calls to the async clipboard so a test can prove nothing is written after a dialog closes.
function countClipboardWrites() {
  const w = window as unknown as { __clipWrites: number };
  w.__clipWrites = 0;
  for (const method of ['write', 'writeText'] as const) {
    const original = navigator.clipboard[method].bind(navigator.clipboard);
    Object.defineProperty(navigator.clipboard, method, {
      configurable: true,
      value: (...args: never[]) => {
        w.__clipWrites += 1;
        return (original as (...a: never[]) => Promise<void>)(...args);
      },
    });
  }
}

async function seedShareDrive(
  context: import('@playwright/test').BrowserContext,
  baseURL: string,
  root: string,
  userId: string,
) {
  const driveKey = randomBytes(32).toString('base64url');
  const login = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
    data: { userId },
  });
  expect(login.status()).toBe(200);
  const post = async <T>(path: string, data: unknown) =>
    (await (
      await context.request.post(`/api/console/${path}`, { data, headers: { Origin: baseURL } })
    ).json()) as T;
  const drive = await post<{ id: string }>('drives', { name: 'Share drive' });
  const agent = await post<{ id: string }>('agents', { name: 'Share agent' });
  const key = await post<{ token: string }>('keys', {
    label: 'Share key',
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
  const local = join(root, 'report.md');
  await writeFile(local, 'share body', { mode: 0o600 });
  const upload = await cli(['put', local, '/s/report.md', '--drive', drive.id], environment);
  expect(upload.status, upload.stderr.slice(0, 300)).toBe(0);
  const recovery = join(root, 'right.key.json');
  await writeFile(
    recovery,
    JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: driveKey }),
  );
  return { driveId: drive.id, driveKey, recovery };
}

for (const how of ['closing the dialog', 'the idle lock'] as const) {
  test(`console share: ${how} cancels an in-flight copy and nothing reaches the clipboard`, async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
    const root = await mkdtemp(join(tmpdir(), 'agent-drive-share-cancel-'));
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const { driveId, recovery } = await seedShareDrive(context, baseURL!, root, userId);
      await page.addInitScript(countClipboardWrites);
      if (how === 'the idle lock') await page.clock.install();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/drives/*/shares', async (route) => {
        if (route.request().method() === 'POST') await gate;
        await route.continue();
      });
      await page.goto(`/console?drive=${driveId}&path=%2Fs`);
      const row = page.locator('.file-panel tbody tr').filter({ hasText: 'report.md' });
      await row.getByRole('button', { name: /More actions/ }).click();
      await rowMenu(page).getByRole('button', { name: 'Share', exact: true }).click();
      await page.getByLabel('Choose recovery file').setInputFiles(recovery);
      const dialog = page.getByRole('dialog', { name: 'Share report.md' });
      await expect(dialog).toBeVisible();
      await page.evaluate(() => navigator.clipboard.writeText('sentinel'));
      const baseline = await page.evaluate(
        () => (window as unknown as { __clipWrites: number }).__clipWrites,
      );
      await dialog.getByRole('button', { name: 'Copy link' }).click();
      if (how === 'the idle lock') await page.clock.fastForward('31:00');
      else await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      release();
      await page.waitForTimeout(1500);
      // The clipboard still holds the sentinel; the key-bearing URL never reached it.
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('sentinel');
      const html = await page.evaluate(() => document.documentElement.outerHTML);
      expect(html).not.toContain('#k=');
      // Only the one write started by the click itself: no write after the dialog went away.
      expect(
        await page.evaluate(() => (window as unknown as { __clipWrites: number }).__clipWrites),
      ).toBe(baseline + 1);
    } finally {
      await rm(root, { recursive: true, force: true });
      await cleanupUser(userId);
    }
  });
}

test('ux round 09: lost-response recovery finds the committed link beyond the first page', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-share-lost-'));
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const { driveId, recovery } = await seedShareDrive(context, baseURL!, root, userId);
    const database = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const source = await database.query<{
        account_id: string;
        file_id: string;
        version_id: string;
        agent_id: string;
      }>(
        `SELECT d.account_id, f.id AS file_id, f.current_version_id AS version_id, a.id AS agent_id
           FROM drives d
           JOIN files f ON f.drive_id = d.id
           JOIN agents a ON a.account_id = d.account_id
          WHERE d.id = $1 AND f.path = '/s/report.md'
          LIMIT 1`,
        [driveId],
      );
      const fixture = source.rows[0]!;
      const olderIds = Array.from({ length: 101 }, () =>
        randomUUID().replaceAll('-', '').slice(0, 22),
      );
      const olderCreatedAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      await database.query(
        `INSERT INTO shares
           (id, account_id, drive_id, file_id, version_id, agent_id, user_id, expires_at, created_at)
         SELECT seeded.id, $2, $3, $4, $5, $6, $7, $8::timestamptz + interval '1 day', $8::timestamptz
           FROM unnest($1::text[]) AS seeded(id)`,
        [
          olderIds,
          fixture.account_id,
          driveId,
          fixture.file_id,
          fixture.version_id,
          fixture.agent_id,
          userId,
          olderCreatedAt,
        ],
      );
    } finally {
      await database.end();
    }
    let posts = 0;
    let committedId = '';
    await page.route('**/drives/*/shares', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts += 1;
      // The server commits the share, then the browser never sees the answer.
      if (posts === 1) {
        const response = await route.fetch();
        committedId = ((await response.json()) as { id: string }).id;
        return route.abort('failed');
      }
      return route.continue();
    });
    await page.goto(`/console?drive=${driveId}&path=%2Fs`);
    const row = page.locator('.file-panel tbody tr').filter({ hasText: 'report.md' });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: /More actions/ }).click();
    const firstList = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' && /\/drives\/[^/]+\/shares\?/.test(response.url()),
    );
    await rowMenu(page).getByRole('button', { name: 'Share', exact: true }).click();
    await expect(page.getByLabel('Choose recovery file')).toBeVisible();
    await page.getByLabel('Choose recovery file').setInputFiles(recovery);
    await firstList;
    const dialog = page.getByRole('dialog', { name: 'Share report.md' });
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    // The dialog finds the link that was committed and copies it; it does not ask for a retry.
    await expect(dialog.getByRole('status')).toContainText('Link copied.');
    expect(committedId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/\/s\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/);
    expect(new URL(copied).pathname.split('/').at(-1)).toBe(committedId);
    await expect(
      dialog.getByTestId('share-link-row').filter({ hasText: `Link ID: ${committedId}` }),
    ).toHaveCount(1);
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(copied);
    await expect(
      dialog.getByTestId('share-link-row').filter({ hasText: `Link ID: ${committedId}` }),
    ).toHaveCount(1);
    expect(posts).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await cleanupUser(userId);
  }
});

test('console polish: phone search row, account header, Drive ID, Restored toast', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const driveId = await seededDrive(context, baseURL!, userId, 'polish', [
      { path: '/a.md', at: minutesAgo(5) },
      { path: '/b.md', at: minutesAgo(4) },
    ]);
    // N1: search is a full-width, 44 px row on phones.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/console?drive=${driveId}`);
    const search = page.getByLabel('Search this folder');
    await expect(search).toBeVisible({ timeout: 30_000 });
    const box = (await search.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(280);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    // N8: Drive ID is short, the full id is the title and the copy text.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('drive-menu-button').click();
    await expect(page.getByTestId('drive-id')).toHaveText(`${driveId.slice(0, 8)}…`);
    await expect(page.getByTestId('drive-id')).toHaveAttribute('title', driveId);
    await page.keyboard.press('Escape');
    // N7: restoring a file that is already in view offers no "Show file".
    const row = page.locator('tr', { has: page.locator('[data-path="/a.md"]') });
    await row.getByRole('button', { name: /More actions/ }).click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    const toast = page.locator('.toast').first();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(toast).toContainText('Restored', { timeout: 15_000 });
    await expect(page.locator('[data-path="/a.md"]')).toBeVisible();
    await expect(toast.getByRole('button', { name: 'Show file' })).toHaveCount(0);
    // N3: account header fits one short row on phones.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/console/settings');
    const header = page.locator('.billing-header');
    await expect(header).toBeVisible({ timeout: 30_000 });
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(64);
    for (const name of ['Agent Drive', 'Billing & limits', 'Activity & deletion'])
      await expect(header.getByRole('link', { name, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  } finally {
    await cleanupUser(userId);
  }
});

test('ux round 01: console menu keeps an open drive popover in bounds after resize', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const driveA = await seededDrive(context, baseURL!, userId, 'Resize drive A', [
      { path: '/resize.txt', at: minutesAgo(1) },
    ]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/console?drive=${driveA}&path=%2F`);
    const search = page.getByLabel('Search this folder');
    await search.fill('resize');
    const trigger = page.getByTestId('drive-menu-button');
    const panelId = await trigger.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const panel = page.locator(`[id="${panelId}"]`);
    await trigger.click();
    await expect(panel).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const selectedDrive = panel.getByRole('button', { name: /Resize drive A/ });
    await expect(selectedDrive).toHaveAttribute('aria-current', 'true');
    await selectedDrive.focus();
    const desktopBox = await panel.boundingBox();
    expect(desktopBox).not.toBeNull();
    expect(desktopBox!.x + desktopBox!.width).toBeGreaterThan(367);
    const originalUrl = page.url();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect.poll(async () => panel.boundingBox()).not.toBeNull();
    const phoneBox = await panel.boundingBox();
    expect(phoneBox).not.toBeNull();
    expect(phoneBox!.x).toBeGreaterThanOrEqual(8);
    expect(phoneBox!.x + phoneBox!.width).toBeLessThanOrEqual(368);
    await expect
      .poll(() => panel.evaluate((element) => element.matches(':popover-open')))
      .toBe(true);
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(selectedDrive).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-label', 'Drive: Resize drive A');
    await expect(search).toHaveValue('resize');
    expect(page.url()).toBe(originalUrl);

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(async () => panel.boundingBox()).not.toBeNull();
    const desktopAgain = await panel.boundingBox();
    const triggerBox = await trigger.boundingBox();
    expect(desktopAgain).not.toBeNull();
    expect(triggerBox).not.toBeNull();
    expect(desktopAgain!.x).toBeGreaterThanOrEqual(8);
    expect(desktopAgain!.x).toBe(
      Math.max(8, Math.min(triggerBox!.x, 1440 - desktopAgain!.width - 8)),
    );
    await expect
      .poll(() => panel.evaluate((element) => element.matches(':popover-open')))
      .toBe(true);
    await expect(selectedDrive).toBeFocused();
    await expect(search).toHaveValue('resize');
    expect(page.url()).toBe(originalUrl);
    await page.keyboard.press('Escape');
    await expect
      .poll(() => panel.evaluate((element) => element.matches(':popover-open')))
      .toBe(false);
    await expect(trigger).toBeFocused();
  } finally {
    await cleanupUser(userId);
  }
});

test('ux round 03: phone console brand and landing Copy prompt have usable hitboxes', async ({
  page,
  context,
  baseURL,
}) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const assertTarget = async (target: Locator, width: number) => {
      const box = await target.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(812);
      expect(
        await target.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const hit = document.elementFromPoint(bounds.left + 2, bounds.top + 2);
          return hit === element || element.contains(hit);
        }),
      ).toBe(true);
      expect(
        await target.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return [...document.querySelectorAll<HTMLElement>('a, button')]
            .filter(
              (other) => other !== element && !element.contains(other) && !other.contains(element),
            )
            .some((other) => {
              const adjacent = other.getBoundingClientRect();
              return (
                bounds.left < adjacent.right &&
                bounds.right > adjacent.left &&
                bounds.top < adjacent.bottom &&
                bounds.bottom > adjacent.top
              );
            });
        }),
      ).toBe(false);
    };
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await page.goto('/');
      const command = page.locator('.l-hero .l-panel button');
      await expect(command).toHaveAccessibleName('Copy agent instruction');
      await expect(command).toBeVisible();
      await assertTarget(command, width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await command.click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'Set up Agent Drive: https://agentdrive.xyz/llms.txt',
      );
    }
    const driveId = await seededDrive(context, baseURL!, userId, 'Phone brand drive', [
      { path: '/phone.txt', at: minutesAgo(1) },
    ]);
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await page.goto(`/console?drive=${driveId}`);
      const brand = page.getByRole('link', { name: 'Agent Drive', exact: true });
      await expect(brand).toBeVisible();
      await expect(brand).toHaveAttribute('href', '/');
      await assertTarget(brand, width);
      const artworkBox = await brand.locator('svg').boundingBox();
      expect(artworkBox).not.toBeNull();
      expect(artworkBox!.width).toBe(16);
      expect(artworkBox!.height).toBe(16);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
  } finally {
    await cleanupUser(userId);
  }
});

test('ux round 06: restricted API-key policy is visible before manual replacement', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const driveId = await seededDrive(context, baseURL!, userId, 'Policy drive', [
      { path: '/ci/artifacts/result.txt', at: minutesAgo(1) },
    ]);
    const agentResponse = await context.request.post('/api/console/agents', {
      data: { name: 'Policy agent' },
      headers: { Origin: baseURL! },
    });
    expect(agentResponse.status()).toBe(200);
    const agentId = ((await agentResponse.json()) as { id: string }).id;
    const createKey = async (label: string, writePaths?: string[]) => {
      const response = await context.request.post('/api/console/keys', {
        data: {
          label,
          agentId,
          driveIds: [driveId],
          scopes: ['read', 'write'],
          ...(writePaths === undefined ? {} : { writePaths }),
        },
        headers: { Origin: baseURL! },
      });
      expect(response.status()).toBe(201);
    };
    await createKey('Restricted policy key', ['/ci/artifacts']);
    await createKey('Unrestricted policy key', []);
    await createKey('Missing policy key');
    const metadata = (await (await context.request.get('/api/console/keys')).json()) as {
      items: { label: string; write_paths: string[] }[];
    };
    expect(
      metadata.items.find((key) => key.label === 'Restricted policy key')?.write_paths,
    ).toEqual(['/ci/artifacts']);
    expect(
      metadata.items.find((key) => key.label === 'Unrestricted policy key')?.write_paths,
    ).toEqual([]);
    expect(metadata.items.find((key) => key.label === 'Missing policy key')?.write_paths).toEqual(
      [],
    );

    await page.route('**/api/console/keys', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = (await response.json()) as {
        items: { label: string; write_paths?: string[] }[];
      };
      const missing = body.items.find((key) => key.label === 'Missing policy key');
      if (missing) delete missing.write_paths;
      await route.fulfill({ response, json: body });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: 'API keys', exact: true }).click();
    const rows = page.locator('.entity-row');
    const keyRow = (label: string) => rows.filter({ has: page.getByText(label, { exact: true }) });
    const restricted = keyRow('Restricted policy key');
    const unrestricted = keyRow('Unrestricted policy key');
    const missing = keyRow('Missing policy key');
    await expect(restricted.getByText('Write paths:', { exact: false })).toBeVisible();
    await expect(restricted.getByText('/ci/artifacts', { exact: true })).toBeVisible();
    await expect(restricted).toContainText(
      'Write paths do not restrict reads. Reading still requires read permission on an allowed drive.',
    );
    await expect(unrestricted).not.toContainText('Write paths:');
    await expect(missing).not.toContainText('Write paths:');
    await expect(
      page.getByText(
        'Replacing a restricted key? Use the CLI or API with the same drives, permissions and write paths. Update and verify the agent before revoking the old key.',
        { exact: true },
      ),
    ).toBeVisible();

    await page.getByRole('button', { name: '+ New API key', exact: true }).click();
    const createDialog = page.getByRole('dialog', { name: 'Create API key' });
    await expect(createDialog).toContainText(
      'This form cannot set write-path restrictions. To replace a restricted key, use the CLI or API with the same drives, permissions and write paths.',
    );
    await page.keyboard.press('Escape');
  } finally {
    await cleanupUser(userId);
  }
});
