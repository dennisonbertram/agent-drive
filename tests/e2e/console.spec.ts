import { test, expect } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { cleanupUser, cli, expectNoStoredSecrets, keyMenu, rowMenu } from './console-helpers';

test('ux round 04: new human workspace → encrypted CLI upload → browser download, restore, and revocation', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-browser-'));
  const networkBodies: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(`${baseURL}/api/`)) networkBodies.push(request.postData() ?? '');
  });
  try {
    // Only authentication is stubbed. Provisioning, API, CLI, crypto, DB and S3 are real.
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await page.goto('/console');
    // First run: one primary action (copy the agent instruction), one drive-creation control.
    await expect(page.getByRole('button', { name: 'Copy agent instruction' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator('.button.primary:visible')).toHaveCount(1);
    await expect(page.locator('.button.primary:visible')).toHaveAccessibleName(
      'Copy agent instruction',
    );
    await expect(page.getByRole('button', { name: '+ New drive' })).toHaveCount(0);
    const firstRun = await page.evaluate(() => ({
      panel: document.querySelector('.onboarding')!.getBoundingClientRect().height,
      overflow: document.scrollingElement!.scrollHeight - window.innerHeight,
      height: window.innerHeight,
    }));
    expect(firstRun.panel / firstRun.height).toBeGreaterThanOrEqual(0.35);
    expect(firstRun.overflow).toBeLessThanOrEqual(0);
    // Closing a dialog returns focus to the button that opened it.
    const opener = page.getByRole('button', { name: 'New drive', exact: true });
    await opener.click();
    await page.getByRole('button', { name: 'Close dialog' }).click();
    await expect(opener).toBeFocused();
    await opener.click();
    await page.getByLabel('Drive name').fill('Browser acceptance');
    await page.getByRole('button', { name: 'Create drive', exact: true }).click();
    const driveKey = await page.getByTestId('drive-key').inputValue();
    expect(driveKey.length).toBe(43);
    const recoveryDownload = page.waitForEvent('download');
    let backupPosts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/key-backup')) backupPosts += 1;
    });
    const backupPost = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/key-backup'),
    );
    await page.getByRole('button', { name: 'Download recovery file and continue' }).click();
    const recovery = await recoveryDownload;
    const backup = JSON.parse(await readFile((await recovery.path())!, 'utf8')) as {
      driveId: string;
      key: string;
    };
    expect(backup.key === driveKey).toBe(true);
    // The backup is recorded only after the user confirms the file saved.
    await expect(page.getByRole('heading', { name: 'Did the recovery file save?' })).toBeVisible();
    expect(backupPosts).toBe(0);
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await page.getByRole('button', { name: 'I saved it' }).click();
    expect((await backupPost).postDataJSON()).toEqual({ method: 'file' });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // F19: saving the recovery file from the receipt records the backup.
    await expect(page.getByTestId('key-chip')).not.toContainText('Not backed up');
    await expect(await keyMenu(page)).toContainText('Key backed up');
    await page.getByTestId('drive-menu-button').click();
    const driveId = (await page.getByTestId('drive-id').getAttribute('title'))!;
    expect(backup.driveId).toBe(driveId);

    await page.getByRole('button', { name: 'Agents', exact: true }).click();
    await page.getByRole('button', { name: 'Create your first agent' }).click();
    await page.getByLabel('Agent name').fill('Browser test agent');
    await page.getByRole('button', { name: 'Create agent', exact: true }).click();
    await page.getByRole('button', { name: 'Create API key', exact: true }).click();
    await page.getByLabel('Key label').fill('Browser regression key');
    await page.getByLabel('delete', { exact: true }).check();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Create API key', exact: true })
      .click();
    const token = await page.getByTestId('api-key').inputValue();
    await page.getByLabel('I saved my API key securely').check();
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    const environment = {
      ...process.env,
      AGENT_DRIVE_API_URL: baseURL,
      AGENT_DRIVE_API_KEY: token,
      AGENT_DRIVE_KEY: driveKey,
      AGENT_DRIVE_CONFIG: join(root, 'config.json'),
    };
    const original = Buffer.concat([
      Buffer.from(`BROWSER-PLAINTEXT-${randomUUID()}\n`),
      randomBytes(2048),
    ]);
    const localFile = join(root, 'artifact.bin');
    await writeFile(localFile, original, { mode: 0o600 });
    const upload = await cli(
      ['put', localFile, '/outputs/artifact.bin', '--drive', driveId],
      environment,
    );
    expect(upload.status, 'CLI upload must succeed').toBe(0);
    const initialVersion = JSON.parse(upload.stdout) as { id: string };
    await page.getByRole('button', { name: /^Files/ }).click();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    // Rows show names, not paths: open the folder, and the URL keeps it across reloads.
    await page.getByRole('link', { name: 'outputs', exact: true }).click();
    const fileRow = page.getByRole('row').filter({ hasText: 'artifact.bin' });
    await expect(fileRow).toBeVisible();
    await expect(fileRow).toContainText('Browser test agent');
    const contentDownload = page.waitForEvent('download');
    await fileRow.getByRole('button', { name: 'Download', exact: true }).click();
    expect((await readFile((await (await contentDownload).path())!)).equals(original)).toBe(true);

    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.profile-row')).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await page.setViewportSize(viewport);

    await page.reload();
    await expect(fileRow).toBeVisible();
    await expect(fileRow.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
    await expectNoStoredSecrets(page, driveKey, ['agent-drive:last-drive']);
    await fileRow.getByRole('button', { name: 'Download', exact: true }).click();
    const wrongDriveKey = randomBytes(32).toString('base64url');
    await page.getByLabel('Paste the key here').fill(wrongDriveKey);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: /decrypt/i })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try another key', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Try another key', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText(
      'After the key loads, artifact.bin downloads.',
    );
    // Pasting the key is the whole step: it loads without a click.
    const pendingDownload = page.waitForEvent('download');
    await page.getByLabel('Paste the key here').evaluate((input, key) => {
      const data = new DataTransfer();
      data.setData('text', key);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    }, driveKey);
    await pendingDownload;
    const changed = Buffer.from('A later version, restored through the console.');
    await writeFile(localFile, changed);
    expect(
      (
        await cli(
          ['put', localFile, '/outputs/artifact.bin', '--drive', driveId, '--overwrite'],
          environment,
        )
      ).status,
    ).toBe(0);
    // Refresh replaces the list; wait for the new one before opening a row menu.
    const reloaded = page.waitForResponse(
      (response) => response.url().includes('/list?') && response.ok(),
    );
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await reloaded;
    await fileRow.getByRole('button', { name: /More actions/ }).click();
    await rowMenu(page).getByRole('button', { name: 'Versions' }).click();
    const initialDetailsRow = page.locator('.version-row').nth(1);
    const initialDetails = initialDetailsRow.locator('details');
    const initialCreatedAtText = initialDetails.locator('small');
    const initialVersionIdText = initialDetails.locator('code');
    await expect(initialDetails.locator('summary')).toHaveText('Details');
    await expect(initialDetails).not.toHaveAttribute('open', '');
    await expect(initialCreatedAtText).toBeHidden();
    await expect(initialVersionIdText).toBeHidden();
    const detailsRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/console/')) detailsRequests.push(request.url());
    });
    await initialDetailsRow.locator('summary').focus();
    await page.keyboard.press('Enter');
    const versionDatabase = new Pool({ connectionString: process.env.DATABASE_URL });
    let initialCreatedAt: string;
    try {
      const created = await versionDatabase.query<{ created_at: Date }>(
        'SELECT created_at FROM versions WHERE id=$1',
        [initialVersion.id],
      );
      initialCreatedAt = created.rows[0]!.created_at.toISOString();
    } finally {
      await versionDatabase.end();
    }
    await expect(initialCreatedAtText).toHaveText(`Created (UTC): ${initialCreatedAt}`);
    await expect(initialVersionIdText).toHaveText(`Version ID: ${initialVersion.id}`);
    await expect(initialVersionIdText).toBeVisible();
    await expect(
      initialDetailsRow.getByRole('button', { name: 'Restore this version' }),
    ).toBeVisible();
    await expect.poll(() => detailsRequests).toHaveLength(0);
    const currentDetailsRow = page.locator('.version-row').filter({ hasText: 'Current version' });
    const currentDetails = currentDetailsRow.locator('details');
    const currentVersionIdText = currentDetails.locator('code');
    await expect(currentDetails.locator('summary')).toHaveText('Details');
    await expect(currentDetails).not.toHaveAttribute('open', '');
    await expect(currentDetails.locator('small')).toBeHidden();
    await expect(currentVersionIdText).toBeHidden();
    await page.setViewportSize({ width: 375, height: 812 });
    await currentDetails.locator('summary').click();
    await expect(currentVersionIdText).toBeVisible();
    await expect(currentVersionIdText).toContainText('Version ID:');
    expect(detailsRequests).toEqual([]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await initialDetailsRow.getByRole('button', { name: 'Restore this version' }).click();
    const restoredDownload = page.waitForEvent('download');
    await fileRow.getByRole('button', { name: 'Download', exact: true }).click();
    expect((await readFile((await (await restoredDownload).path())!)).equals(original)).toBe(true);
    await fileRow.getByRole('button', { name: /More actions/ }).click();
    await rowMenu(page).getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(fileRow).toHaveCount(0);
    await page.getByRole('button', { name: 'Trash', exact: true }).click();
    // From Trash the current version is the newest one, and it has no Restore button.
    await page
      .getByRole('row')
      .filter({ hasText: '/outputs/artifact.bin' })
      .getByRole('button', { name: 'Versions', exact: true })
      .click();
    const versionRows = page.locator('.version-row');
    await expect(versionRows.first()).toContainText('Current version');
    await expect(
      versionRows.first().getByRole('button', { name: 'Restore this version' }),
    ).toHaveCount(0);
    expect(await versionRows.count()).toBeGreaterThan(1);
    await expect(page.getByRole('button', { name: 'Restore this version' })).toHaveCount(
      (await versionRows.count()) - 1,
    );
    await page.getByRole('button', { name: 'Close dialog' }).click();
    await page
      .getByRole('row')
      .filter({ hasText: '/outputs/artifact.bin' })
      .getByRole('button', { name: 'Restore', exact: true })
      .click();
    await expect(page.getByText('Nothing in the trash.')).toBeVisible();
    await expect(page.locator('.toast').last()).toContainText('Restored “artifact.bin”.');
    await page.getByRole('button', { name: 'Usage', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Storage by drive' })).toBeVisible();
    await expect(page.getByText('1 live files · 3 stored versions')).toBeVisible();
    const storageTile = page.locator('.stat', { hasText: 'ENCRYPTED STORAGE' });
    await expect(storageTile).toContainText(' of 5 GB');
    await expect(storageTile).toContainText(/free · .* used|over plan limit by/);
    await expect(storageTile.locator('progress')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'Storage by folder' })).toBeVisible();
    const outputsRow = page.locator('button.folder-row').filter({ hasText: 'outputs' });
    await expect(outputsRow).toBeVisible();
    await outputsRow.click();
    await expect(page.locator('.folder-crumbs .crumb[aria-current="page"]')).toHaveText('outputs');
    await expect(
      page.locator('.usage-row').filter({ hasText: 'Files in this folder' }),
    ).toBeVisible();
    // Refresh reloads the summary and the folder panel together.
    const folderReload = page.waitForRequest('**/api/console/usage/folders*');
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await folderReload;
    await page.getByRole('button', { name: 'API keys', exact: true }).click();
    await page.getByRole('button', { name: 'Revoke Browser regression key', exact: true }).click();
    await page.getByRole('button', { name: 'Revoke key', exact: true }).click();
    await expect(page.getByText('Revoked', { exact: true })).toBeVisible();
    const revoked = await cli(['whoami'], environment);
    expect(revoked.status).not.toBe(0);
    expect(revoked.stderr).toMatch(/invalid|revoked|unauthorized/i);
    // Do not print secrets even when this assertion fails.
    expect(
      networkBodies.some(
        (body) =>
          body.includes(driveKey) ||
          body.includes(wrongDriveKey) ||
          body.includes(original.toString('base64')),
      ),
    ).toBe(false);
  } finally {
    await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});

test('console layout: tablet path column, desktop one-screen, phone rows and section menu', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-layout-'));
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
    const drive = await post<{ id: string }>('drives', { name: 'Layout drive' });
    const agent = await post<{ id: string }>('agents', { name: 'Layout agent' });
    const key = await post<{ token: string }>('keys', {
      label: 'Layout key',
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
    const localFile = join(root, 'note.txt');
    await writeFile(localFile, 'layout fixture', { mode: 0o600 });
    for (let index = 0; index < 14; index += 1) {
      const upload = await cli(
        [
          'put',
          localFile,
          `/notes/2026-q3-roadmap-and-planning-draft-${index}.md`,
          '--drive',
          drive.id,
        ],
        environment,
      );
      expect(upload.status, `CLI upload failed: ${upload.stderr.slice(0, 300)}`).toBe(0);
    }

    const firstRow = page.locator('.file-panel tbody tr').first();
    const openFiles = async () => {
      await page.goto('/console?path=/notes');
      await expect(firstRow).toBeVisible();
    };

    // Tablet: the file path column keeps room for the file name.
    await page.setViewportSize({ width: 768, height: 1024 });
    await openFiles();
    const pathHeader = await page.locator('.file-panel th').first().boundingBox();
    expect(pathHeader!.width).toBeGreaterThanOrEqual(240);

    // Desktop: the page does not scroll; the table scrolls inside its panel.
    await page.setViewportSize({ width: 1440, height: 900 });
    await openFiles();
    const desktop = await page.evaluate(() => ({
      page: document.scrollingElement!.scrollHeight - window.innerHeight,
      table: (() => {
        const box = document.querySelector('.file-panel .table-scroll')!;
        return box.scrollHeight - box.clientHeight;
      })(),
    }));
    expect(desktop.page).toBeLessThanOrEqual(0);
    expect(desktop.table).toBeGreaterThan(0);

    // Chrome: one primary (Connect an agent, opens in place), no drive strip, no filler, no footer.
    await expect(page.locator('.button.primary:visible')).toHaveCount(1);
    await expect(page.locator('.button.primary:visible')).toHaveAccessibleName('Connect an agent');
    await expect(page.getByText('A home for the work')).toHaveCount(0);
    await expect(page.getByText('Built for the work between sessions.')).toHaveCount(0);
    await page.getByRole('button', { name: 'Connect an agent' }).click();
    await expect(
      page.getByRole('dialog').getByRole('button', { name: 'Copy agent instruction' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Close dialog' }).click();
    await page.getByRole('button', { name: 'Agents', exact: true }).first().click();
    await expect(page.locator('.bay-strip')).toHaveCount(0);
    await page.getByRole('button', { name: 'Files', exact: true }).first().click();
    await expect(firstRow).toBeVisible();

    // Filtering: zero matches offer Clear filter, and one match pins the footer to the panel bottom.
    const filter = page.getByLabel('Search this folder');
    await filter.fill('zzz');
    await expect(page.getByRole('heading', { name: 'No files match “zzz”.' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(filter).toHaveValue('');
    await expect(filter).toBeFocused();
    await expect(page.locator('.file-panel tbody tr')).toHaveCount(14);
    await filter.fill('draft-13');
    await expect(page.locator('.file-panel tbody tr')).toHaveCount(1);
    const oneMatch = await page.evaluate(() => ({
      panel: document.querySelector('.file-panel')!.getBoundingClientRect().bottom,
      footer: document.querySelector('.file-panel .panel-footer')!.getBoundingClientRect().bottom,
    }));
    expect(oneMatch.panel - oneMatch.footer).toBeLessThanOrEqual(24);
    await filter.fill('');
    await expect(page.locator('.nav-count')).toHaveCount(0);

    // Trash: three useful columns, full dates, and Restore stays reachable on a tablet.
    for (const index of [0, 1])
      await post(`drives/${drive.id}/delete`, {
        path: `/notes/2026-q3-roadmap-and-planning-draft-${index}.md`,
      });
    for (const width of [1440, 768]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 1024 });
      await openFiles();
      await page.getByRole('button', { name: 'Trash', exact: true }).first().click();
      await expect(page.locator('.file-panel tbody tr')).toHaveCount(2);
      expect(
        await page.locator('.file-panel th').evaluateAll((a) => a.map((e) => e.textContent)),
      ).toEqual(['FILE PATH', 'DELETED', 'Actions']);
      await expect(page.getByText('Versions preserved')).toHaveCount(0);
      const clipped = await page
        .locator('.file-panel td:nth-child(2)')
        .evaluateAll((cells) => cells.filter((c) => c.scrollWidth > c.clientWidth).length);
      expect(clipped, `DELETED clipped at ${width}`).toBe(0);
      await expect(
        page.locator('.file-panel tbody tr').first().getByRole('button', { name: 'Restore' }),
      ).toBeVisible();
    }
    for (const index of [0, 1])
      await post(`drives/${drive.id}/restore`, {
        path: `/notes/2026-q3-roadmap-and-planning-draft-${index}.md`,
      });
    await page.setViewportSize({ width: 1440, height: 900 });

    // Phone: row actions are reachable without sideways scrolling.
    await page.setViewportSize({ width: 375, height: 812 });
    await openFiles();
    const more = await firstRow.getByRole('button', { name: /More actions/ }).boundingBox();
    expect(more!.x).toBeGreaterThanOrEqual(0);
    expect(more!.x + more!.width).toBeLessThanOrEqual(375);
    expect(more!.width).toBeGreaterThanOrEqual(44);
    expect(more!.height).toBeGreaterThanOrEqual(44);
    expect((await firstRow.boundingBox())!.height).toBeLessThanOrEqual(64);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );
    // Phone: at least 8 file rows fit on the first screen at 390x844.
    await page.setViewportSize({ width: 390, height: 844 });
    await openFiles();
    expect(
      await page
        .locator('.file-panel tbody tr')
        .evaluateAll(
          (rows) => rows.filter((row) => row.getBoundingClientRect().bottom <= 844).length,
        ),
    ).toBeGreaterThanOrEqual(8);
    await page.setViewportSize({ width: 375, height: 812 });

    // Phone: a short tab (Trash) still fills the viewport height.
    await page.locator('.nav-toggle').click();
    await page.locator('#console-nav .nav-item').filter({ hasText: 'Trash' }).click();
    await expect(page.getByRole('heading', { name: 'Nothing in the trash.' })).toBeVisible();
    const mainBottom = await page.evaluate(
      () => document.querySelector('.console-main')!.getBoundingClientRect().bottom,
    );
    expect(mainBottom).toBeGreaterThanOrEqual(812);
    await openFiles();

    // Phone: all eight sections are reachable from the section menu.
    const toggle = page.locator('.nav-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const items = page.locator('#console-nav .nav-item');
    await expect(items).toHaveCount(8);
    for (const name of [
      'Files',
      'Agents',
      'API keys',
      'Usage',
      'Trash',
      'Sandboxes',
      'Billing & limits',
      'Activity & deletion',
    ]) {
      const item = items.filter({ hasText: name });
      await expect(item).toBeVisible();
      expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await items.filter({ hasText: 'Usage' }).click();
    await expect(page.getByRole('heading', { name: 'Usage', exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toContainText('Usage');
  } finally {
    await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});

test('console unlock on demand: Download opens the key prompt and continues after the recovery file', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-unlock-'));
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
    const drive = await post<{ id: string }>('drives', { name: 'Unlock drive' });
    const agent = await post<{ id: string }>('agents', { name: 'Unlock agent' });
    const key = await post<{ token: string }>('keys', {
      label: 'Unlock key',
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
    const body = `UNLOCK-BODY-${randomUUID()}\n`;
    const localFile = join(root, 'today.md');
    await writeFile(localFile, body, { mode: 0o600 });
    const upload = await cli(
      ['put', localFile, '/notes/today.md', '--drive', drive.id],
      environment,
    );
    expect(upload.status, `CLI upload failed: ${upload.stderr.slice(0, 300)}`).toBe(0);
    const right = join(root, 'right.key.json');
    const wrong = join(root, 'wrong.key.json');
    await writeFile(
      right,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: driveKey }),
    );
    await writeFile(
      wrong,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId: randomUUID(), key: driveKey }),
    );
    const requests: string[] = [];
    page.on('request', (request) => requests.push(`${request.url()} ${request.postData() ?? ''}`));

    await page.clock.install();
    await page.goto('/console?path=/notes');
    const row = page.getByRole('row').filter({ hasText: 'today.md' });
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
    await row.getByRole('button', { name: 'Download', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Load the key for Unlock drive' });
    await expect(dialog).toBeVisible();
    // Copy-and-paste leads: the one command and the paste box are visible at once, the file is
    // the secondary route, and advanced CLI flags stay collapsed until "Other ways" opens.
    await expect(
      dialog.getByText(`agent-drive credentials export --drive ${drive.id} --to clipboard`),
    ).toBeVisible();
    await expect(dialog.getByLabel('Paste the key here')).toBeFocused();
    await expect(dialog.getByText('Choose recovery file').first()).toBeVisible();
    await expect(dialog.getByText('--fingerprint')).toBeHidden();
    await expect(dialog.getByText('unverified')).toBeHidden();
    await expect(dialog.getByRole('button', { name: 'Close dialog' })).toBeInViewport();
    // A slow read that finishes after the dialog closed must not load the key or download.
    let downloads = 0;
    page.on('download', () => (downloads += 1));
    await page.evaluate(() => {
      const w = window as unknown as { releaseRead: () => void };
      const original = File.prototype.text;
      const gate = new Promise<void>((resolve) => (w.releaseRead = resolve));
      File.prototype.text = async function () {
        const text = await original.call(this);
        await gate;
        File.prototype.text = original;
        return text;
      };
    });
    await dialog.getByLabel('Choose recovery file').setInputFiles(right);
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { releaseRead: () => void }).releaseRead());
    await page.waitForTimeout(500);
    await expect(page.getByTestId('key-chip')).toContainText('Key needed');
    expect(downloads).toBe(0);
    await row.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(dialog).toBeVisible();
    const before = await dialog.boundingBox();
    await dialog.getByLabel('Choose recovery file').setInputFiles(wrong);
    await expect(dialog.getByRole('alert')).toHaveText('That recovery file is not for this drive.');
    const after = await dialog.boundingBox();
    expect(after!.height).toBe(before!.height);
    expect(after!.y).toBe(before!.y);

    const download = page.waitForEvent('download');
    await dialog.getByLabel('Choose recovery file').setInputFiles(right);
    expect((await readFile((await (await download).path())!, 'utf8')) === body).toBe(true);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('key-chip')).toContainText('Key loaded');

    // The idle lock clears the key and says so; the chip returns to "Key needed".
    await page.clock.fastForward('31:00');
    await expect(page.getByTestId('key-chip')).toContainText('Key needed');
    await expect(page.getByText(/The key was cleared after 30 minutes without use/)).toBeVisible();

    await expectNoStoredSecrets(page, driveKey, ['agent-drive:last-drive']);
    expect(requests.some((entry) => entry.includes(driveKey))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await cleanupUser(userId);
  }
});

test('console trash: a failed load shows an error with Retry instead of loading forever', async ({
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
    let failing = true;
    await page.route('**/api/console/drives/*/trash*', (route) =>
      failing
        ? route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'Trash is unavailable.' } }),
          })
        : route.continue(),
    );
    await page.goto('/console');
    await page.getByRole('button', { name: 'Trash', exact: true }).first().click();
    await expect(page.getByText('Could not load files.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Loading files…')).toHaveCount(0);
    failing = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Nothing in the trash.' })).toBeVisible();
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: recovery download stays on an empty drive, and a failed reload shows Retry over cached files', async ({
  page,
  context,
}) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await page.goto('/console');
    await page.getByRole('button', { name: 'New drive', exact: true }).click({ timeout: 30_000 });
    // First drive: the name is prefilled; Enter creates it.
    await expect(page.getByLabel('Drive name')).toHaveValue('my-drive');
    await page.getByLabel('Drive name').press('Enter');
    // The backup POST fails once: the dialog still closes, the error is plain, and retry works.
    let failBackup = true;
    await page.route('**/key-backup', (route) =>
      failBackup
        ? route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'Backup unavailable.' } }),
          })
        : route.continue(),
    );
    await page.getByRole('button', { name: 'Download recovery file and continue' }).click();
    await page.getByRole('button', { name: 'I saved it' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(
      page.getByRole('alert').filter({ hasText: 'The backup was not recorded' }),
    ).toBeVisible();
    // No files, key loaded: the backup warning and recovery download remain available.
    await expect(page.getByRole('heading', { name: 'Ready for your first file.' })).toBeVisible();
    await expect(page.getByTestId('key-chip')).toContainText('Not backed up');
    failBackup = false;
    await (await keyMenu(page))
      .getByRole('button', { name: 'Download recovery file', exact: true })
      .click();
    // The key menu also records the backup only after "I saved it".
    await expect(page.getByTestId('key-chip')).toContainText('Not backed up');
    await page.getByRole('button', { name: 'I saved it' }).click();
    await expect(page.getByTestId('key-chip')).not.toContainText('Not backed up');
    await expect(await keyMenu(page)).toContainText('Key backed up');

    // The files list loaded once; a later reload of the cached scope fails.
    await page.route('**/api/console/drives/*/list*', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Listing is unavailable.' } }),
      }),
    );
    await page.getByRole('button', { name: 'Agents', exact: true }).first().click();
    await page.getByRole('button', { name: 'Files', exact: true }).first().click();
    await expect(page.getByText('Could not load files.')).toHaveCount(1);
    await expect(page.getByText('Listing is unavailable.')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: a failed refresh is reported in plain words and moves nothing', async ({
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
      data: { name: 'Refresh drive' },
      headers: { Origin: baseURL! },
    });
    await page.goto('/console');
    await expect(page.getByRole('heading', { name: 'Ready for your first file.' })).toBeVisible({
      timeout: 30_000,
    });
    const before = (await page.locator('.file-panel').boundingBox())!;
    await page.route('**/api/console/**', (route) => route.abort('failed'));
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    const refreshAlert = page.getByRole('alert').filter({ hasText: 'Could not reach Agent Drive' });
    await expect(refreshAlert).toBeVisible();
    await expect(page.getByText('Failed to fetch')).toHaveCount(0);
    // The last loaded list stays visible under the message.
    await expect(page.getByRole('heading', { name: 'Ready for your first file.' })).toBeVisible();
    const after = (await page.locator('.file-panel').boundingBox())!;
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(2);
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(refreshAlert).toHaveCount(0);
  } finally {
    await cleanupUser(userId);
  }
});

test('console load failure: Dismiss keeps the failure card and its Try again button', async ({
  page,
  context,
}) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await page.route('**/api/console/drives?*', (route) => route.abort('failed'));
    await page.goto('/console');
    await expect(page.getByRole('heading', { name: 'Workspace unavailable' })).toBeVisible({
      timeout: 30_000,
    });
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByRole('heading', { name: 'Workspace unavailable' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Opening your workspace…' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: a slow list shows skeleton, then Still loading with Retry', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await context.request.post('/api/console/drives', {
      data: { name: 'Slow drive' },
      headers: { Origin: baseURL! },
    });
    // Hold every list request: React strict mode may start more than one in development.
    let hold = true;
    await page.route('**/api/console/drives/*/list*', (route) =>
      hold ? undefined : route.continue(),
    );
    await page.goto('/console');
    await expect(page.locator('.list-state[data-state="loading"]')).toBeVisible({
      timeout: 30_000,
    });
    // The slow state appears after 10 s of real time (a fake clock made this test flaky in dev).
    await expect(page.getByRole('heading', { name: 'Still loading files…' })).toBeVisible({
      timeout: 20_000,
    });
    hold = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ready for your first file.' })).toBeVisible();
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: a stale refresh cannot hide a recorded backup', async ({ page, context }) => {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    await page.goto('/console');
    await page.getByRole('button', { name: 'New drive', exact: true }).click({ timeout: 30_000 });
    // Hold the drive list that createDrive() refreshes after creation, with its old contents.
    let armed = true;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/console/drives?limit=100', async (route) => {
      if (!armed) return route.continue();
      armed = false;
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
    });
    await page.getByLabel('Drive name').press('Enter');
    await page.getByRole('button', { name: 'Download recovery file and continue' }).click();
    await page.getByRole('button', { name: 'I saved it' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The backup was recorded; now the stale refresh lands.
    await page.waitForTimeout(500);
    release();
    await expect(page.getByTestId('key-chip')).not.toContainText('Not backed up');
    await page.waitForTimeout(500);
    await expect(page.getByTestId('key-chip')).not.toContainText('Not backed up');
    await expect(await keyMenu(page)).toContainText('Key backed up');
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: coming back to a drive restarts the slow-load timer', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    const create = async (name: string) =>
      (await (
        await context.request.post('/api/console/drives', {
          data: { name },
          headers: { Origin: baseURL! },
        })
      ).json()) as { id: string };
    const a = await create('a-slow');
    await create('b-fast');
    // Drive A's list never answers.
    await page.route(`**/api/console/drives/${a.id}/list*`, () => undefined);
    await page.goto('/console');
    await expect(page.getByRole('heading', { name: 'Still loading files…' })).toBeVisible({
      timeout: 25_000,
    });
    await page.getByTestId('drive-menu-button').click();
    await page.getByRole('button', { name: /b-fast/ }).click();
    await expect(page.getByRole('heading', { name: 'Ready for your first file.' })).toBeVisible();
    await page.getByTestId('drive-menu-button').click();
    await page.getByRole('button', { name: /a-slow/ }).click();
    await expect(page.locator('.list-state[data-state="loading"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Still loading files…' })).toHaveCount(0);
  } finally {
    await cleanupUser(userId);
  }
});

test('console files: browse folders like a drive', async ({ page, context, baseURL }) => {
  test.setTimeout(240_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-browse-'));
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
    const drive = await post<{ id: string }>('drives', { name: 'A drive' });
    const second = await post<{ id: string }>('drives', { name: 'B drive' });
    // A backed-up drive keeps the key chip short, which leaves room for the phone breadcrumb.
    for (const { id } of [drive, second]) await post(`drives/${id}/key-backup`, { method: 'file' });
    const agent = await post<{ id: string }>('agents', { name: 'Browse agent' });
    const key = await post<{ token: string }>('keys', {
      label: 'Browse key',
      agentId: agent.id,
      driveIds: [drive.id],
      scopes: ['read', 'write'],
    });
    const environment = {
      ...process.env,
      AGENT_DRIVE_API_URL: baseURL,
      AGENT_DRIVE_API_KEY: key.token,
      AGENT_DRIVE_KEY: randomBytes(32).toString('base64url'),
      AGENT_DRIVE_CONFIG: join(root, 'config.json'),
    };
    const localFile = join(root, 'note.txt');
    await writeFile(localFile, 'browse fixture', { mode: 0o600 });
    // Upload order is the modified order: the last file written is the newest.
    for (const path of [
      '/README.md',
      '/inbox/x/2026-11-01.jsonl',
      '/inbox/x/2026-11-02.jsonl',
      '/reports',
      '/reports/week 45 ünïcode.md',
      '/logs/a.log',
      '/.agent-drive/check.txt',
      '/projects/acme/2026/q4/notes.md',
    ]) {
      const upload = await cli(['put', localFile, path, '--drive', drive.id], environment);
      expect(upload.status, `CLI upload failed: ${upload.stderr.slice(0, 300)}`).toBe(0);
    }

    const rows = page.locator('.file-panel tbody tr');
    const crumbNav = page.getByRole('navigation', { name: 'Folder path' });
    const names = () => rows.locator('.file-row-name').allInnerTexts();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/console');
    await expect(rows).toHaveCount(7);
    // No row title shows a path.
    expect(
      await rows.evaluateAll(
        (all) => all.filter((row) => /\//.test(row.querySelector('td')!.textContent!)).length,
      ),
    ).toBe(0);
    expect((await names()).sort()).toEqual(
      ['.agent-drive', 'README.md', 'inbox', 'logs', 'projects', 'reports', 'reports'].sort(),
    );
    await expect(
      rows.filter({ has: page.getByRole('link', { name: 'reports', exact: true }) }),
    ).toHaveCount(1);
    await expect(
      rows.filter({ has: page.getByRole('button', { name: 'reports', exact: true }) }),
    ).toHaveCount(1);

    // Folders open, the URL keeps the place, reload and Back restore it.
    await page.getByRole('link', { name: 'inbox', exact: true }).click();
    await page.getByRole('link', { name: 'x', exact: true }).click();
    await expect(page).toHaveURL(/path=%2Finbox%2Fx/);
    await expect(rows).toHaveCount(2);
    await page.reload();
    await expect(rows).toHaveCount(2);
    // Back after a reload makes the Next router fetch the route again. Hold that fetch: the
    // list must still follow a folder click made while it is outstanding.
    const routeFetch = (url: URL) => url.searchParams.has('_rsc');
    let held = 0;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(routeFetch, async (route) => {
      held += 1;
      await released;
      await route.continue();
    });
    await page.goBack();
    await expect(rows).toHaveCount(1);
    await expect(crumbNav.locator('[aria-current="page"]')).toHaveText('inbox');
    await expect.poll(() => held).toBeGreaterThan(0);
    const rootList = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === `/api/console/drives/${encodeURIComponent(drive.id)}/list` &&
        url.searchParams.get('delimiter') === '/' &&
        !url.searchParams.has('prefix')
      );
    });
    await crumbNav.getByRole('link', { name: 'All files' }).click();
    await expect(page).not.toHaveURL(/path=/);
    const rootListResponse = await rootList;
    expect(rootListResponse.ok()).toBe(true);
    await expect(rows).toHaveCount(7);
    // The late answer is for /inbox. The router answers it by loading the document again,
    // which must still show the root.
    const reloaded = page.waitForEvent('load', { timeout: 30_000 });
    release();
    await reloaded;
    await page.unroute(routeFetch);
    await expect(page).not.toHaveURL(/path=/);
    await expect(rows).toHaveCount(7);
    await expect(crumbNav.getByRole('link', { name: 'All files' })).toHaveCount(0);
    await expect(crumbNav).not.toContainText('inbox');

    // A file and a folder share a name; the folder opens, and the Unicode name survives reload.
    await page.getByRole('link', { name: 'reports', exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: 'week 45 ünïcode.md', exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'week 45 ünïcode.md', exact: true }),
    ).toBeVisible();

    // Sorting by keyboard: folders stay first.
    await page.goto('/console');
    await expect(rows).toHaveCount(7);
    const nameHeader = page.locator('th').filter({ hasText: 'NAME' });
    await page.getByRole('button', { name: /^NAME/ }).focus();
    await page.keyboard.press('Enter');
    await expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    await expect(rows.first()).toHaveAttribute('data-kind', 'folder');
    await expect(rows.last()).toHaveAttribute('data-kind', 'file');
    await page.keyboard.press('Enter');
    await expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
    await expect(rows.first()).toHaveAttribute('data-kind', 'folder');

    // Recent: newest first across folders, no .agent-drive, survives reload.
    await page.goto('/console?view=recent');
    await expect(rows).toHaveCount(7);
    expect(await names()).toEqual([
      'notes.md',
      'a.log',
      'week 45 ünïcode.md',
      'reports',
      '2026-11-02.jsonl',
      '2026-11-01.jsonl',
      'README.md',
    ]);
    await expect(page.getByText('check.txt')).toHaveCount(0);
    await page.reload();
    await expect(rows).toHaveCount(7);
    await expect(page.getByRole('button', { name: 'Recent' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Search below the folder finds files at any depth and names their folder.
    await page.goto('/console?path=/inbox');
    await page.getByLabel('Search this folder').fill('11-02');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().getByRole('link', { name: '/inbox/x' })).toBeVisible();
    await expect(page.locator('.footer-count')).toHaveText('1 match');

    // A folder that is gone says so, and the button goes back to the drive.
    await page.goto('/console?path=/nope');
    await expect(page.getByRole('heading', { name: 'Nothing in this folder.' })).toBeVisible();
    await page.getByRole('button', { name: 'Back to A drive' }).click();
    await expect(rows).toHaveCount(7);

    // Phone: only the drive, an up link and the current folder show, none of them truncated.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/console?path=/projects/acme/2026/q4');
    await expect(rows).toHaveCount(1);
    const up = crumbNav.getByRole('link', { name: /^Up to/ });
    await expect(up).toBeVisible();
    await expect(up).toHaveAttribute('href', /path=%2Fprojects%2Facme%2F2026$/);
    expect((await up.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await expect(crumbNav.locator('[aria-current="page"]')).toBeVisible();
    // Phone touch targets are at least 44 px tall.
    await rows
      .first()
      .getByRole('button', { name: /More actions/ })
      .click();
    for (const target of [
      page.getByTestId('drive-menu-button'),
      page.getByRole('button', { name: 'Browse', exact: true }),
      page.getByRole('button', { name: 'Recent', exact: true }),
      page.getByLabel('Sort by'),
      rowMenu(page).getByRole('button', { name: 'Versions' }),
      rowMenu(page).getByRole('button', { name: 'Trash' }),
    ])
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');
    for (const part of [
      crumbNav.locator('[aria-current="page"]'),
      page.getByTestId('drive-menu-button'),
    ])
      expect(await part.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(crumbNav.getByRole('link', { name: '2026', exact: true })).toBeHidden();
    // Phone, drive not backed up (long key chip): the chip wraps below and nothing is cut off.
    const bare = await post<{ id: string }>('drives', { name: 'C drive' });
    await page.route('**/api/console/drives/*/list*', (route) =>
      !route.request().url().includes(bare.id)
        ? route.continue()
        : route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
              items: [{ id: 'f1', path: '/projects/acme/2026/q4/n.md', ciphertext_size: 9 }],
              nextCursor: null,
            }),
          }),
    );
    await page.goto(`/console?drive=${bare.id}&path=/projects/acme/2026/q4`);
    await expect(page.getByTestId('key-chip')).toContainText('Not backed up');
    await expect(rows).toHaveCount(1);
    for (const part of [
      crumbNav.locator('[aria-current="page"]'),
      page.getByTestId('drive-menu-button'),
    ])
      expect(await part.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(
      await crumbNav.locator('[aria-current="page"]').evaluate((el) => el.clientWidth),
    ).toBeGreaterThanOrEqual(20);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Switching drive drops the folder from the URL.
    await page.goto(`/console?drive=${drive.id}&path=/inbox`);
    await expect(rows).toHaveCount(1);
    await page.getByTestId('drive-menu-button').click();
    await page.getByRole('button', { name: /B drive/ }).click();
    await expect(page).not.toHaveURL(/path=/);
    await expect(page).toHaveURL(new RegExp(`drive=${second.id}`));
    await expect(page.getByRole('heading', { name: 'Ready for your first file.' })).toBeVisible();
    // Back restores the drive and its folder together.
    await page.goBack();
    await expect(crumbNav).toContainText('A drive');
    await expect(rows).toHaveCount(1);
    await page.goForward();
    await expect(crumbNav).toContainText('B drive');
    // The last-used drive is remembered when the URL has none.
    await page.goto('/console');
    await expect(crumbNav).toContainText('B drive');

    // Back restores the first drive even after a folder open and a drive switch.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/console');
    await page.evaluate((id) => localStorage.setItem('agent-drive:last-drive', id), drive.id);
    await page.goto('/console');
    await expect(rows).toHaveCount(7);
    // Keyboard: opening a folder moves focus to the current folder in the breadcrumb.
    await page.getByRole('link', { name: 'inbox', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(crumbNav.locator('[aria-current="page"]')).toBeFocused();
    await page.getByTestId('drive-menu-button').click();
    await page.getByRole('button', { name: /B drive/ }).click();
    // An unlock dialog opened for B does not survive going Back to A.
    await page.getByTestId('key-chip').click();
    await page.getByRole('button', { name: 'Load key', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(crumbNav).toContainText('A drive');
    await page.goBack();
    await expect(crumbNav).toContainText('A drive');
    await expect(rows).toHaveCount(7);

    // Storage that throws must not break the console: it opens the first drive with no error.
    await page.addInitScript(() => {
      Storage.prototype.getItem = () => {
        throw new Error('blocked');
      };
      Storage.prototype.setItem = () => {
        throw new Error('blocked');
      };
    });
    await page.goto('/console');
    await expect(crumbNav).toContainText('A drive');
    await expect(rows).toHaveCount(7);
    await expect(page.locator('.banner.error, .notice-slot.error')).toHaveCount(0);
  } finally {
    await cleanupUser(userId);
    await rm(root, { recursive: true, force: true });
  }
});

// UI only: the list API is mocked, to test what the console asks for and shows.
