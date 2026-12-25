import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { S3Client, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { sealDriveKey } from '../../apps/web/src/device/seal';

function cli(args: string[], environment: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(process.execPath, [resolve('packages/agent-drive/dist/cli.js'), ...args], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });
}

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

type Seeded = {
  userId: string;
  a: { id: string; key: string };
  b: { id: string; key: string };
  sentinel: string;
};

// Two drives with real encrypted files, written through the CLI. Only authentication is stubbed.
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
  const a = await post<{ id: string }>('drives', { name: 'Vault drive A' });
  const b = await post<{ id: string }>('drives', { name: 'Vault drive B' });
  const agent = await post<{ id: string }>('agents', { name: 'Vault agent' });
  const apiKey = await post<{ token: string }>('keys', {
    label: 'Vault key',
    agentId: agent.id,
    driveIds: [a.id, b.id],
    scopes: ['read', 'write'],
  });
  const keys = {
    a: randomBytes(32).toString('base64url'),
    b: randomBytes(32).toString('base64url'),
  };
  const sentinel = `SENTINEL-${randomUUID()}`;
  const upload = async (drive: { id: string }, key: string, name: string, text: string) => {
    await writeFile(join(root, name), text, { mode: 0o600 });
    const result = await cli(['put', join(root, name), `/${name}`, '--drive', drive.id], {
      ...process.env,
      AGENT_DRIVE_API_URL: baseURL,
      AGENT_DRIVE_API_KEY: apiKey.token,
      AGENT_DRIVE_KEY: key,
      AGENT_DRIVE_CONFIG: join(root, `config-${drive.id}.json`),
    });
    expect(result.status, result.stderr).toBe(0);
  };
  await upload(a, keys.a, 'note.txt', `NOTE ${sentinel}\n`);
  await upload(a, keys.a, 'second.txt', `SECOND ${sentinel}\n`);
  await upload(b, keys.b, 'other.txt', `OTHER ${sentinel}\n`);
  return { userId, a: { id: a.id, key: keys.a }, b: { id: b.id, key: keys.b }, sentinel };
}

const recoveryFile = (drive: { id: string; key: string }) => ({
  name: 'recovery.key.json',
  mimeType: 'application/json',
  buffer: Buffer.from(
    JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: drive.key }),
  ),
});
const nameButton = (page: Page, name: string) =>
  page.getByTitle(`Preview ${name}`, { exact: true });
const chip = (page: Page) => page.getByTestId('key-chip');
const openMenu = async (page: Page) => {
  if (!(await page.getByTestId('key-menu').isVisible())) await chip(page).click();
  return page.getByTestId('key-menu');
};
// Two animation frames: the page has run the continuation of a response it just received.
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
const dialogPassphrase = (page: Page) => page.getByLabel('Passphrase', { exact: true });

// "Lock this browser" from the key menu. The vault only shows Locked once the IndexedDB
// delete has committed, so the chip flipping is the wait — no separate IndexedDB poll.
async function lockBrowser(page: Page) {
  await (await openMenu(page))
    .getByRole('button', { name: 'Lock this browser', exact: true })
    .click();
  await expect(chip(page)).toContainText('Locked');
}

// Loads drive A's key from its recovery file, then sets up a generated passphrase.
async function setUpPassphrase(page: Page, seeded: Seeded) {
  await page.goto(`/console?drive=${seeded.a.id}`);
  await nameButton(page, 'note.txt').click();
  await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.a));
  await expect(page.getByRole('dialog', { name: 'note.txt' })).toContainText(
    `NOTE ${seeded.sentinel}`,
  );
  await page.keyboard.press('Escape');
  await (await openMenu(page)).getByRole('button', { name: 'Set up passphrase unlock' }).click();
  const grouped = (await page.getByTestId('generated-passphrase').innerText()).trim();
  expect(grouped).toMatch(/^([0-9A-Z]{4} ){4}[0-9A-Z]{4}$/);
  await page.getByLabel('I saved it').check();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByText('Passphrase set up. 1 drive added to your account.')).toBeVisible({
    timeout: 60_000,
  });
  await expect(chip(page)).toContainText('Unlocked');
  return { grouped, raw: grouped.replaceAll(' ', '') };
}

async function withSeed(
  context: BrowserContext,
  baseURL: string,
  run: (seeded: Seeded, root: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-vault-'));
  let userId = '';
  try {
    const seeded = await seed(context, baseURL, root);
    userId = seeded.userId;
    await run(seeded, root);
  } finally {
    await rm(root, { recursive: true, force: true });
    if (userId) await cleanupUser(userId);
  }
}

test('passphrase setup, reload, unlock, preview and download without the recovery file', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const sent: string[] = [];
  const logged: string[] = [];
  page.on('request', (request) =>
    sent.push(`${request.method()} ${request.url()} ${request.postData() ?? ''}`),
  );
  page.on('console', (message) => logged.push(message.text()));
  page.on('pageerror', (error) => logged.push(String(error)));
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw, grouped } = await setUpPassphrase(page, seeded);
    await page.reload();
    // "Keep this browser unlocked" is the default: the reload opens with no prompt at all.
    await expect(chip(page)).toContainText('Unlocked');
    await nameButton(page, 'note.txt').click();
    const preview = page.getByRole('dialog', { name: 'note.txt' });
    await expect(preview.locator('pre.preview-text')).toHaveText(`NOTE ${seeded.sentinel}\n`);
    await page.keyboard.press('Escape');

    // "Lock this browser" deletes the stored key: the next visit asks for the passphrase again.
    await lockBrowser(page);
    await expect(chip(page)).toContainText('Locked');
    await page.reload();
    await expect(chip(page)).toContainText('Locked');
    // Preview asks for the passphrase, and says what happens next.
    await nameButton(page, 'note.txt').click();
    await expect(page.getByText('After you unlock, note.txt opens.')).toBeVisible();
    // Typed the way people copy it: lower case, with dashes and spaces.
    await dialogPassphrase(page).fill(grouped.toLowerCase().replaceAll(' ', '- '));
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(preview.locator('pre.preview-text')).toHaveText(`NOTE ${seeded.sentinel}\n`);
    await expect(chip(page)).toContainText('Unlocked');
    await page.keyboard.press('Escape');
    // A second file opens without asking again, and downloads decrypt.
    const download = page.waitForEvent('download');
    await page
      .getByRole('row')
      .filter({ hasText: 'second.txt' })
      .getByRole('button', { name: 'Download', exact: true })
      .click();
    expect(await readFile((await (await download).path())!, 'utf8')).toBe(
      `SECOND ${seeded.sentinel}\n`,
    );
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // Share opens too.
    await page.getByRole('button', { name: 'More actions for note.txt' }).click();
    await page
      .locator('[data-testid="row-menu"]:visible')
      .getByRole('button', { name: 'Share' })
      .click();
    await expect(page.getByRole('dialog', { name: 'Share note.txt' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Settings shows the status and a link back to Files, nothing else.
    await page.goto('/console/settings');
    await expect(page.getByTestId('passphrase-status')).toContainText(
      /Passphrase set up .*fingerprint [0-9a-f]{4}( [0-9a-f]{4}){3}, 1 drive added\./,
    );
    await expect(page.getByRole('link', { name: 'Manage in Files' })).toHaveAttribute(
      'href',
      '/console',
    );

    // The only browser storage is the non-extractable CryptoKey in IndexedDB — a handle, never
    // bytes — and no secret left it.
    await page.goto(`/console?drive=${seeded.a.id}`);
    const stored = await page.evaluate(async () => ({
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
      databases: (await indexedDB.databases()).map((database) => database.name),
      persisted: await (async () => {
        const db = await new Promise<IDBDatabase>((resolveDb, rejectDb) => {
          const open = indexedDB.open('agent-drive', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('console');
          open.onsuccess = () => resolveDb(open.result);
          open.onerror = () => rejectDb(open.error);
        });
        try {
          const record = await new Promise<unknown>((resolveGet, rejectGet) => {
            const get = db.transaction('console').objectStore('console').get('account-private-key');
            get.onsuccess = () => resolveGet(get.result);
            get.onerror = () => rejectGet(get.error);
          });
          if (!record || typeof record !== 'object') return null;
          const { keyId, owner, key } = record as {
            keyId?: unknown;
            owner?: unknown;
            key?: CryptoKey;
          };
          // A CryptoKey cannot cross evaluate's serialization, so its properties are read here
          // in the page and returned as plain values.
          return {
            keyId,
            owner: owner ?? null,
            extractable: key?.extractable ?? null,
            algorithm: key ? { ...key.algorithm } : null,
            usages: key ? [...key.usages] : null,
          };
        } finally {
          db.close();
        }
      })(),
    }));
    expect(stored.session).toEqual([]);
    expect(stored.databases).toEqual(['agent-drive']);
    const persisted = stored.persisted as {
      keyId?: unknown;
      owner?: unknown;
      extractable?: unknown;
      algorithm?: unknown;
      usages?: unknown;
    } | null;
    expect(typeof persisted?.keyId).toBe('string');
    // The stored CryptoKey stays non-extractable and ECDH-only.
    expect(persisted?.extractable).toBe(false);
    expect(persisted?.algorithm).toMatchObject({ name: 'ECDH' });
    expect(persisted?.usages).toEqual(['deriveBits']);
    expect(stored.local.map(([name]) => name)).not.toContain(seeded.a.key);
    const everything = [...sent, ...logged, JSON.stringify(stored)];
    const secrets = [
      raw,
      grouped,
      raw.toLowerCase(),
      seeded.a.key,
      seeded.b.key,
      seeded.sentinel,
      'adcred1.',
    ];
    for (const secret of secrets)
      expect(
        everything.some((text) => text.includes(secret)),
        'a secret appeared in a request, URL, console message or storage',
      ).toBe(false);
    expect(logged.filter((text) => /error/i.test(text))).toEqual([]);
  });
});

test('a wrong passphrase is refused and nothing opens', async ({ page, context, baseURL }) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    // The passphrase prompt only returns after the browser key is locked.
    await lockBrowser(page);
    await page.reload();
    await nameButton(page, 'note.txt').click();
    await dialogPassphrase(page).fill('this is not the passphrase');
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'That passphrase is not correct.' }),
    ).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close dialog' }).click();
    await expect(chip(page)).toContainText('Locked');
  });
});

test('ux round 07: failed status loading retries without losing the pending preview', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => (releaseInitial = resolve));
    let reachedInitial!: () => void;
    const initialRequest = new Promise<void>((resolve) => (reachedInitial = resolve));
    let firstLoad = true;
    let setupPosts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/console/account-key'))
        setupPosts += 1;
    });
    await page.route('**/api/console/account-key', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      if (!firstLoad) return route.continue();
      firstLoad = false;
      reachedInitial();
      await initialGate;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'synthetic status failure' } }),
      });
    });
    // The retry must reach the passphrase prompt, so this browser does not restore the key.
    await lockBrowser(page);
    await page.reload();
    await initialRequest;
    const menu = await openMenu(page);
    await expect(menu.getByRole('button', { name: 'Set up passphrase unlock' })).toHaveCount(0);
    await expect(menu).toContainText(/Checking/i);
    releaseInitial();
    await expect(menu).toContainText(
      'Couldn’t check passphrase status. Retry or use a recovery file.',
    );
    await expect(menu.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();

    await nameButton(page, 'note.txt').click();
    const recoveryDialog = page.getByRole('dialog');
    await expect(recoveryDialog).toBeVisible();
    await expect(recoveryDialog.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    const retryResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().endsWith('/api/console/account-key'),
    );
    await recoveryDialog.getByRole('button', { name: 'Retry', exact: true }).click();
    expect((await retryResponse).ok()).toBe(true);
    await expect(
      recoveryDialog.getByRole('button', { name: 'Use my passphrase instead' }),
    ).toBeVisible();
    await recoveryDialog.getByRole('button', { name: 'Use my passphrase instead' }).click();
    await dialogPassphrase(page).fill(raw);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    const preview = page.getByRole('dialog', { name: 'note.txt' });
    await expect(preview).toContainText(`NOTE ${seeded.sentinel}`);
    await expect(preview).toHaveCount(1);
    expect(setupPosts).toBe(0);
  });
});

test('a drive without a slot: load its recovery file once, then the passphrase opens it', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    await page.reload();
    // Drive B is not in the account yet; the vault is already unlocked, so the dialog goes
    // straight to the recovery file.
    await page.goto(`/console?drive=${seeded.b.id}`);
    await page.getByTestId('lock-browser').waitFor({ state: 'attached' });
    await expect(chip(page)).toContainText('Key needed');
    await nameButton(page, 'other.txt').click();
    await expect(page.getByLabel('Choose recovery file')).toBeVisible();
    await expect(
      page.getByText(
        'Load this drive’s recovery file to open it. We’ll try to save its key for passphrase unlock.',
        { exact: true },
      ),
    ).toBeVisible();
    // The fallback asks for this drive's key only, never the agent's API key or other drives:
    // first the clipboard copy, then, under "Other ways", the recovery file.
    await expect(
      page.getByText(`agent-drive credentials export --drive ${seeded.b.id} --to clipboard`, {
        exact: true,
      }),
    ).toBeVisible();
    await page.getByText('Other ways').click();
    await expect(
      page.getByText(
        `agent-drive credentials export --drive ${seeded.b.id} --recovery-file agent-drive-${seeded.b.id}.key.json`,
        { exact: true },
      ),
    ).toBeVisible();
    await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.b));
    await expect(page.getByRole('dialog', { name: 'other.txt' })).toContainText(
      `OTHER ${seeded.sentinel}`,
    );
    await expect(
      page.getByText('Added to your account. Next time your passphrase opens it.'),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(chip(page)).toContainText('Unlocked');
    await nameButton(page, 'other.txt').click();
    await expect(page.getByRole('dialog', { name: 'other.txt' })).toContainText(
      `OTHER ${seeded.sentinel}`,
    );
  });
});

test('ux round 08: closing the preview does not cancel recovery-key persistence', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    await page.reload();
    await page.goto(`/console?drive=${seeded.b.id}`);
    // The vault is already unlocked; the missing slot goes straight to the recovery file.
    await page.getByTestId('lock-browser').waitFor({ state: 'attached' });
    await expect(chip(page)).toContainText('Key needed');
    await nameButton(page, 'other.txt').click();
    await expect(page.getByLabel('Choose recovery file')).toBeVisible();

    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => (releaseVerification = resolve));
    let verificationSeen = false;
    const verificationRoute = `**/api/console/drives/${seeded.b.id}/versions?*`;
    await page.route(verificationRoute, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (
        request.method() !== 'GET' ||
        url.searchParams.get('path') !== '/other.txt' ||
        url.searchParams.get('limit') !== '1'
      ) {
        await route.continue();
        return;
      }
      verificationSeen = true;
      await verificationGate;
      await route.continue();
    });

    try {
      const slotResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/drives/${seeded.b.id}/account-key`),
        { timeout: 15_000 },
      );
      await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.b));
      await expect.poll(() => verificationSeen).toBe(true);
      const preview = page.getByRole('dialog', { name: 'other.txt' });
      await expect(preview).toContainText(`OTHER ${seeded.sentinel}`);
      await page.keyboard.press('Escape');
      await expect(preview).toHaveCount(0);

      releaseVerification();
      expect((await slotResponse).ok()).toBe(true);
      await settle(page);
      await expect(
        page.getByText('Added to your account. Next time your passphrase opens it.', {
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(
        page.getByText(
          'We couldn’t confirm this key was saved for passphrase unlock. Keep your recovery file.',
          { exact: true },
        ),
      ).toHaveCount(0);
    } finally {
      releaseVerification();
      await page.unroute(verificationRoute);
    }

    await (await openMenu(page))
      .getByRole('button', { name: 'Lock this tab', exact: true })
      .click();
    await expect(chip(page)).toContainText('Locked');
    await nameButton(page, 'other.txt').click();
    await dialogPassphrase(page).fill(raw);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByLabel('Choose recovery file')).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'other.txt' })).toContainText(
      `OTHER ${seeded.sentinel}`,
    );
  });
});

test('ux round 08: failed slot save still opens preview and reports uncertainty after close', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    await page.reload();
    await page.goto(`/console?drive=${seeded.b.id}`);
    await page.route(`**/api/console/drives/${seeded.b.id}/account-key`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'synthetic slot-save failure' } }),
      });
    });
    // The vault is already unlocked; the missing slot goes straight to the recovery file.
    await page.getByTestId('lock-browser').waitFor({ state: 'attached' });
    await expect(chip(page)).toContainText('Key needed');
    await nameButton(page, 'other.txt').click();
    await expect(page.getByLabel('Choose recovery file')).toBeVisible();
    const slotResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().includes(`/drives/${seeded.b.id}/account-key`),
    );
    await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.b));
    expect((await slotResponse).status()).toBe(503);
    const preview = page.getByRole('dialog', { name: 'other.txt' });
    await expect(preview).toContainText(`OTHER ${seeded.sentinel}`);
    await expect(
      page.getByText('Added to your account. Next time your passphrase opens it.', { exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    const notice = page.getByText(
      'We couldn’t confirm this key was saved for passphrase unlock. Keep your recovery file.',
      { exact: true },
    );
    await expect(notice).toBeVisible();

    await (await openMenu(page))
      .getByRole('button', { name: 'Lock this tab', exact: true })
      .click();
    await nameButton(page, 'other.txt').click();
    await dialogPassphrase(page).fill(raw);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByLabel('Choose recovery file')).toBeVisible();
  });
});

test('ux round 08: late slot-save completion after a drive switch stays silent', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    await page.reload();
    await page.goto(`/console?drive=${seeded.b.id}`);
    // The vault is already unlocked; the missing slot goes straight to the recovery file.
    await page.getByTestId('lock-browser').waitFor({ state: 'attached' });
    await expect(chip(page)).toContainText('Key needed');
    await nameButton(page, 'other.txt').click();
    await expect(page.getByLabel('Choose recovery file')).toBeVisible();
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => (releaseSave = resolve));
    let reachedSave!: () => void;
    const saveReached = new Promise<void>((resolve) => (reachedSave = resolve));
    await page.route(`**/api/console/drives/${seeded.b.id}/account-key`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      reachedSave();
      await saveGate;
      await route.continue();
    });
    const slotResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().includes(`/drives/${seeded.b.id}/account-key`),
    );
    await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.b));
    await saveReached;
    await expect(page.getByRole('dialog', { name: 'other.txt' })).toContainText(
      `OTHER ${seeded.sentinel}`,
    );
    await page.keyboard.press('Escape');
    const trigger = page.getByTestId('drive-menu-button');
    await trigger.click();
    const menuId = await trigger.getAttribute('aria-controls');
    await page.locator(`[id="${menuId}"]`).getByRole('button', { name: 'Vault drive A' }).click();
    releaseSave();
    expect((await slotResponse).ok()).toBe(true);
    await expect(
      page.getByText(
        'We couldn’t confirm this key was saved for passphrase unlock. Keep your recovery file.',
        { exact: true },
      ),
    ).toHaveCount(0);
    await expect(
      page.getByText('Added to your account. Next time your passphrase opens it.', { exact: true }),
    ).toHaveCount(0);
  });
});

test('change passphrase: the old one stops working, the new one works; reset removes the vault', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(300_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    await (await openMenu(page)).getByRole('button', { name: 'Change passphrase' }).click();
    await page.getByLabel('Current passphrase').fill(raw);
    await page.getByRole('button', { name: 'Use my own passphrase' }).click();
    // The weak-pattern check explains itself.
    await page.getByLabel('New passphrase (at least 14 characters)').fill('aaaaaaaaaaaaaaaa');
    await page.getByLabel('Type it again').fill('aaaaaaaaaaaaaaaa');
    await page.getByRole('button', { name: 'Change passphrase', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'too easy to guess' })).toBeVisible();
    const next = 'purple-giraffe-cinnamon-77';
    await page.getByLabel('New passphrase (at least 14 characters)').fill(next);
    await page.getByLabel('Type it again').fill(`${next}x`);
    await page.getByRole('button', { name: 'Change passphrase', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'don’t match' })).toBeVisible();
    await page.getByLabel('Type it again').fill(next);
    await page.getByRole('button', { name: 'Change passphrase', exact: true }).click();
    await expect(page.getByText('Passphrase changed. Use the new one from now on.')).toBeVisible({
      timeout: 60_000,
    });

    // The same private key stays valid; lock this browser so the passphrase prompt returns.
    await lockBrowser(page);
    await page.reload();
    await nameButton(page, 'note.txt').click();
    await dialogPassphrase(page).fill(raw);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'That passphrase is not correct.' }),
    ).toBeVisible();
    await dialogPassphrase(page).fill(next);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toContainText(
      `NOTE ${seeded.sentinel}`,
    );
    await page.keyboard.press('Escape');

    // Reset needs the typed word, then leads straight to setup.
    await (await openMenu(page))
      .getByRole('button', { name: 'Forgot or exposed passphrase?' })
      .click();
    const reset = page.getByRole('button', { name: 'Reset passphrase' });
    await expect(reset).toBeDisabled();
    await page.getByLabel('Type RESET to continue').fill('RESET');
    await reset.click();
    await expect(page.getByRole('dialog', { name: 'Set up passphrase unlock' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Set up passphrase unlock' })).toContainText(
      'Drives from before the reset need their recovery file once (or an agent re-pins them); after that this passphrase opens them.',
    );
    await expect(page.getByText(/Passphrase set up\. /)).toHaveCount(0);
    await page.getByRole('button', { name: 'Close dialog' }).click();
    await page.reload();
    await expect(chip(page)).toContainText('Key needed');
  });
});

test('Escape and lock while a file key is being verified: no key, no preview', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    await page.reload();
    // The browser key restores the vault; install the hold only after reload is complete.
    await expect(chip(page)).toContainText('Unlocked');
    // The vault checks the drive key against one bounded file-version result before preview.
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => (release = resolveGate));
    let verificationHeld = false;
    let finishVerification!: (result: { items: { id: string; path: string }[] }) => void;
    const verifiedVersion = new Promise<{ items: { id: string; path: string }[] }>(
      (resolve) => (finishVerification = resolve),
    );
    const verificationRoute = `**/api/console/drives/${seeded.a.id}/versions?*`;
    await page.route(verificationRoute, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (
        request.method() !== 'GET' ||
        url.searchParams.get('path') !== '/note.txt' ||
        url.searchParams.get('limit') !== '1'
      ) {
        await route.continue();
        return;
      }
      const pinnedResponse = await route.fetch();
      const pinnedResult = (await pinnedResponse.json()) as {
        items: { id: string; path: string }[];
      };
      verificationHeld = true;
      await gate;
      await route.fulfill({ response: pinnedResponse });
      finishVerification(pinnedResult);
    });
    try {
      await nameButton(page, 'note.txt').click();
      await expect.poll(() => verificationHeld).toBe(true);
      await expect(chip(page)).toContainText('Unlocked');
      // The preview dialog owns focus, so close it before opening the key menu. Verification
      // remains paused in the route while the vault is locked.
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: 'note.txt' })).toHaveCount(0);
      await lockBrowser(page);
      release();
      const pageOfVersions = await verifiedVersion;
      expect(pageOfVersions.items).toHaveLength(1);
      expect(pageOfVersions.items[0]).toMatchObject({ path: '/note.txt' });
      expect(pageOfVersions.items[0]?.id).toBeTruthy();
      await expect(page.getByRole('dialog', { name: 'note.txt' })).toHaveCount(0);
      await expect(chip(page)).toContainText('Locked');
    } finally {
      release();
      await page.unroute(verificationRoute);
    }
    // Nothing was cached: the next action asks for the passphrase again.
    await nameButton(page, 'note.txt').click();
    await expect(page.getByRole('dialog', { name: 'Unlock with your passphrase' })).toBeVisible();
  });
});

test('leaving while the slots are loading installs nothing and resumes nothing', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    // A restored browser key would skip the passphrase prompt this test cancels mid-flight.
    await lockBrowser(page);
    await page.reload();
    await page.evaluate(() => history.pushState(null, '', location.href));
    await nameButton(page, 'note.txt').click();
    await dialogPassphrase(page).fill(raw);
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => (release = resolveGate));
    let held!: () => void;
    const reached = new Promise<void>((resolveReached) => (held = resolveReached));
    await page.route('**/api/console/account-key/slots*', async (route) => {
      held();
      await gate;
      await route.continue();
    });
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await reached;
    // Browser Back closes the prompt and cancels the pending file.
    await page.evaluate(() => history.back());
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const stale = page.waitForResponse((r) => /account-key\/slots/.test(r.url()));
    release();
    await stale;
    await settle(page);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(chip(page)).toContainText('Locked');
  });
});

test('30 minutes idle locks the vault and closes the preview', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    await page.clock.install();
    await page.reload();
    // The stored browser key restores the vault; the click opens the preview directly.
    await expect(chip(page)).toContainText('Unlocked');
    await nameButton(page, 'note.txt').click();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toBeVisible({ timeout: 30_000 });
    await page.clock.fastForward('31:00');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(chip(page)).toContainText('Locked');
    await expect(
      page.getByText('Locked after 30 minutes without use. Enter your passphrase to continue.'),
    ).toBeVisible();
  });
});

test('idle closes the unlock dialog and drops what was typed', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    // This test needs the passphrase dialog open during idle, so lock the browser key first.
    await lockBrowser(page);
    await page.clock.install();
    await page.reload();
    await nameButton(page, 'note.txt').click();
    await dialogPassphrase(page).fill(raw);
    await page.clock.fastForward('31:00');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(chip(page)).toContainText('Locked');
    await nameButton(page, 'note.txt').click();
    await expect(dialogPassphrase(page)).toHaveValue('');
  });
});

test('setup seals only keys that open a real file, and closing cancels it', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await page.goto(`/console?drive=${seeded.a.id}`);
    // A recovery key that is wrong for the drive.
    await nameButton(page, 'note.txt').click();
    await page.getByLabel('Paste the key here').fill(randomBytes(32).toString('base64url'));
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.keyboard.press('Escape');
    // Setup, cancelled while the account key is being saved.
    await (await openMenu(page)).getByRole('button', { name: 'Set up passphrase unlock' }).click();
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    let held!: () => void;
    const reached = new Promise<void>((done) => (held = done));
    await page.route('**/api/console/account-key', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      held();
      await gate;
      await route.continue();
    });
    await page.getByLabel('I saved it').check();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await reached;
    await page.getByRole('button', { name: 'Close dialog' }).click();
    const created = page.waitForResponse(
      (r) => r.request().method() === 'POST' && /account-key$/.test(r.url()),
    );
    release();
    await created;
    await settle(page);
    await expect(chip(page)).not.toContainText('Unlocked');
    await page.unroute('**/api/console/account-key');
  });
});

test('setup skips a loaded key that fails its file', async ({ page, context, baseURL }) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await page.goto(`/console?drive=${seeded.a.id}`);
    await nameButton(page, 'note.txt').click();
    await page.getByLabel('Paste the key here').fill(randomBytes(32).toString('base64url'));
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.keyboard.press('Escape');
    await (await openMenu(page)).getByRole('button', { name: 'Set up passphrase unlock' }).click();
    await page.getByLabel('I saved it').check();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByText('Passphrase set up. 0 drives added to your account.')).toBeVisible({
      timeout: 60_000,
    });
  });
});

test('a key loaded from a recovery file while locked shows Key loaded, and Lock clears it', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    // The chip must show a loaded key beside a locked vault, so the browser key is removed.
    await lockBrowser(page);
    await page.reload();
    await (await openMenu(page)).getByRole('button', { name: 'Load key' }).click();
    await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.a));
    await expect(chip(page)).toContainText('Key loaded');
    const menu = await openMenu(page);
    await expect(menu.getByRole('button', { name: 'Forget key' })).toBeVisible();
    await menu.getByRole('button', { name: 'Lock this tab', exact: true }).click();
    await expect(chip(page)).toContainText('Locked');
  });
});

test('a slot that holds the wrong key never opens a preview or share', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await setUpPassphrase(page, seeded);
    // Plant a validly sealed slot that holds a different drive key.
    const database = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const key = await database.query<{ id: string; public_key: string }>(
        `SELECT k.id, k.public_key FROM account_keys k JOIN accounts a ON a.id = k.account_id
          WHERE a.external_clerk_user_id = $1`,
        [seeded.userId],
      );
      // The account seal is the device seal with its own salt and a `keyId:driveId` label.
      const sealed = await sealDriveKey(
        key.rows[0]!.public_key,
        seeded.a.id,
        randomBytes(32).toString('base64url'),
        { salt: 'agent-drive-account-v1', label: `${key.rows[0]!.id}:${seeded.a.id}` },
      );
      await database.query('UPDATE account_key_slots SET sealed = $2::jsonb WHERE drive_id = $1', [
        seeded.a.id,
        JSON.stringify(sealed),
      ]);
    } finally {
      await database.end();
    }
    await page.reload();
    // The browser key restores the vault: the click reaches the bad slot without a prompt.
    await expect(chip(page)).toContainText('Unlocked');
    await nameButton(page, 'note.txt').click();
    const mismatch = 'This drive’s account copy is invalid — load its recovery file to repair it.';
    await expect(page.getByText(mismatch)).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close dialog' }).click();
    // Share does not open either.
    await page.getByRole('button', { name: 'More actions for note.txt' }).click();
    await page
      .locator('[data-testid="row-menu"]:visible')
      .getByRole('button', { name: 'Share' })
      .click();
    await expect(page.getByText(mismatch)).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Share note.txt' })).toHaveCount(0);
    // Loading the real recovery file replaces the bad slot.
    await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.a));
    await expect(page.getByRole('dialog', { name: 'Share note.txt' })).toBeVisible();
    await expect(
      page.getByText('Added to your account. Next time your passphrase opens it.'),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(chip(page)).toContainText('Unlocked');
    await nameButton(page, 'note.txt').click();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toContainText(
      `NOTE ${seeded.sentinel}`,
    );
  });
});

test('a fresh recovery file downloads from the key menu — account slot and locked tab', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    // A reload drops the tab-held drive key; the persisted account key restores the vault.
    await page.reload();
    await page.goto(`/console?drive=${seeded.a.id}`);

    // Metadata browses with no drive key loaded: the row renders before any key or file open.
    await expect(nameButton(page, 'note.txt')).toBeVisible();
    await expect(chip(page)).toContainText('Unlocked');
    await expect(await openMenu(page)).not.toContainText('key is loaded in this tab');

    // The account slot writes the same key into a fresh recovery file — no file asked for,
    // and no file had to be opened first.
    let recoveryDownload = page.waitForEvent('download');
    await (await openMenu(page))
      .getByRole('button', { name: /^Download recovery file(?: again)?$/ })
      .click();
    let written = JSON.parse(await readFile((await (await recoveryDownload).path())!, 'utf8')) as {
      format?: string;
      driveId: string;
      key: string;
    };
    expect(written.format).toBe('agent-drive-key-v1');
    expect(written.driveId).toBe(seeded.a.id);
    expect(written.key === seeded.a.key).toBe(true);
    // The usual "did it save?" confirmation records the backup.
    await (await openMenu(page)).getByRole('button', { name: 'I saved it' }).click();
    await expect(chip(page)).not.toContainText('Not backed up');
    // The slot's key is now cached in this tab.
    await expect(await openMenu(page)).toContainText('key is loaded in this tab');

    // A locked tab: the same menu action asks for the passphrase, then downloads.
    await lockBrowser(page);
    await (await openMenu(page))
      .getByRole('button', { name: /^Download recovery file(?: again)?$/ })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Unlock with your passphrase' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('a fresh recovery file downloads');
    recoveryDownload = page.waitForEvent('download');
    await dialogPassphrase(page).fill(raw);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    written = JSON.parse(await readFile((await (await recoveryDownload).path())!, 'utf8'));
    expect(written.driveId).toBe(seeded.a.id);
    expect(written.key === seeded.a.key).toBe(true);
    await expect(chip(page)).toContainText('Unlocked');

    // A drive with no usable account copy says so honestly instead of writing nothing.
    await page.goto(`/console?drive=${seeded.b.id}`);
    let wrongDownloads = 0;
    page.on('download', () => (wrongDownloads += 1));
    await (await openMenu(page))
      .getByRole('button', { name: /^Download recovery file(?: again)?$/ })
      .click();
    await expect(
      page.getByText('No usable copy of this key is in your account.', { exact: false }),
    ).toBeVisible();
    expect(wrongDownloads).toBe(0);
    // The recovery dialog includes the scoped command for the agent that holds this drive.
    await page.getByText('Other ways').click();
    await expect(page.getByText('agent-drive account seal')).toBeVisible();
    await page.keyboard.press('Escape');

    // An agent-only drive has no account copy: the menu cannot offer a fresh file.
    const agentOnly = (await (
      await context.request.post('/api/console/drives', {
        data: { name: 'Sealed drive', agentOnly: true },
        headers: { Origin: baseURL! },
      })
    ).json()) as { id: string };
    await page.goto(`/console?drive=${agentOnly.id}`);
    const sealedMenu = await openMenu(page);
    await expect(sealedMenu.getByRole('button', { name: /Download recovery file/ })).toHaveCount(0);
    await expect(sealedMenu).toContainText('agent-only');
  });
});

test('no passphrase yet: the key prompt offers the automatic account handoff', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withSeed(context, baseURL!, async (seeded) => {
    await page.goto(`/console?drive=${seeded.a.id}`);
    // Metadata shows with no key; opening a file asks for the key.
    await expect(nameButton(page, 'note.txt')).toBeVisible();
    await nameButton(page, 'note.txt').click();
    const dialog = page.getByRole('dialog', { name: 'Load the key for Vault drive A' });
    await expect(dialog).toBeVisible();
    // The handoff is offered before any file: an agent can seal this drive to the account,
    // and passphrase setup is one click inside the same prompt.
    await dialog.getByText('Other ways').click();
    await expect(dialog.getByText('agent-drive account seal')).toBeVisible();
    await dialog.getByRole('button', { name: 'Set up a passphrase' }).click();
    await expect(page.getByTestId('generated-passphrase')).toBeVisible();
  });
});

// Screenshots for review; only when VAULT_SHOTS names a folder.
test('screenshots of setup, unlock, unlocked chip, change and reset', async ({
  page,
  context,
  baseURL,
}) => {
  test.skip(!process.env.VAULT_SHOTS, 'set VAULT_SHOTS to a folder to take screenshots');
  test.setTimeout(300_000);
  const folder = process.env.VAULT_SHOTS!;
  await mkdir(folder, { recursive: true });
  await withSeed(context, baseURL!, async (seeded) => {
    for (const [label, size] of [
      ['1440', { width: 1440, height: 900 }],
      ['390', { width: 390, height: 844 }],
    ] as const) {
      await page.setViewportSize(size);
      await page.goto(`/console?drive=${seeded.a.id}`);
      await nameButton(page, 'note.txt').click();
      await page.getByLabel('Choose recovery file').setInputFiles(recoveryFile(seeded.a));
      await expect(page.getByRole('dialog', { name: 'note.txt' })).toBeVisible();
      await page.keyboard.press('Escape');
      await (await openMenu(page))
        .getByRole('button', { name: 'Set up passphrase unlock' })
        .click();
      await page.screenshot({ path: join(folder, `${label}-setup-generated.png`) });
      await page.getByRole('button', { name: 'Use my own passphrase' }).click();
      await page.screenshot({ path: join(folder, `${label}-setup-own.png`) });
      await page.getByRole('button', { name: 'Use a generated passphrase' }).click();
      const raw = (await page.getByTestId('generated-passphrase').innerText()).replaceAll(' ', '');
      await page.getByLabel('I saved it').check();
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(chip(page)).toContainText('Unlocked', { timeout: 60_000 });
      await page.screenshot({ path: join(folder, `${label}-unlocked-chip.png`) });
      await (await openMenu(page)).waitFor();
      await page.screenshot({ path: join(folder, `${label}-unlocked-menu.png`) });
      await page.keyboard.press('Escape');
      // Lock this browser so the unlock prompt appears for the screenshot.
      await lockBrowser(page);
      await page.reload();
      await nameButton(page, 'note.txt').click();
      await page.screenshot({ path: join(folder, `${label}-unlock.png`) });
      await dialogPassphrase(page).fill(raw);
      await page.getByRole('button', { name: 'Unlock', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'note.txt' })).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press('Escape');
      await (await openMenu(page)).getByRole('button', { name: 'Change passphrase' }).click();
      await page.screenshot({ path: join(folder, `${label}-change.png`) });
      await page.getByRole('button', { name: 'Close dialog' }).click();
      await (await openMenu(page))
        .getByRole('button', { name: 'Forgot or exposed passphrase?' })
        .click();
      await page.screenshot({ path: join(folder, `${label}-reset.png`) });
      await page.getByLabel('Type RESET to continue').fill('RESET');
      await page.getByRole('button', { name: 'Reset passphrase' }).click();
      await expect(page.getByRole('dialog', { name: 'Set up passphrase unlock' })).toBeVisible();
      await page.getByRole('button', { name: 'Close dialog' }).click();
    }
  });
});

test('device unlock opens a file and downloads a fresh recovery copy from a locked dashboard', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const session = await context.newCDPSession(page);
  await session.send('WebAuthn.enable');
  await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  });
  await withSeed(context, baseURL!, async (seeded) => {
    const { raw } = await setUpPassphrase(page, seeded);
    await page.getByTestId('passkey-offer').click();
    const add = page.getByRole('dialog', { name: 'Add a passkey' });
    await add.getByLabel('Confirm with your passphrase').fill(raw);
    await add.getByRole('button', { name: 'Add a passkey', exact: true }).click();
    await expect(
      page.getByText('Passkey added. Use it to unlock this account on this device.'),
    ).toBeVisible();
    await lockBrowser(page);
    await page.reload();
    await nameButton(page, 'note.txt').click();
    const unlock = page.getByRole('dialog', { name: 'Unlock with your passkey' });
    await unlock.getByLabel('Keep this browser unlocked').uncheck();
    await unlock.getByRole('button', { name: 'Unlock with passkey' }).click();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toContainText(
      `NOTE ${seeded.sentinel}`,
    );
    await page.reload();
    await expect(chip(page)).toContainText('Locked');
    await (await openMenu(page))
      .getByRole('button', { name: /^Download recovery file(?: again)?$/ })
      .click();
    const downloading = page.waitForEvent('download');
    await unlock.getByRole('button', { name: 'Unlock with passkey' }).click();
    const copy = JSON.parse(await readFile((await (await downloading).path())!, 'utf8'));
    expect(copy.driveId === seeded.a.id && copy.key === seeded.a.key).toBe(true);
    await page.getByRole('button', { name: 'I saved it' }).click();
    await lockBrowser(page);
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'credentials', { value: undefined }),
    );
    await page.reload();
    await nameButton(page, 'note.txt').click();
    await dialogPassphrase(page).fill(raw);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toContainText(
      `NOTE ${seeded.sentinel}`,
    );
  });
});

// GitHub issue 47: a wrong key loaded into the console must never let "Download recovery file"
// record the drive as backed up. The drive here has a real file, so the key can be checked.
test('issue 47: a wrong pasted key is refused before the drive is marked backed up', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await withSeed(context, baseURL!, async (seeded) => {
    const backups: string[] = [];
    let downloads = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/key-backup'))
        backups.push(request.postData() ?? '');
    });
    page.on('download', () => {
      downloads += 1;
    });
    await page.goto(`/console?drive=${seeded.a.id}`);
    const row = page.getByRole('row').filter({ hasText: 'note.txt' });
    await row.getByRole('button', { name: /More actions/ }).click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const unlock = page.getByRole('dialog');
    // A well-formed 32-byte key that is not this drive's: the console caches it for the pending
    // action (the share then fails to decrypt), which is exactly the state issue 47 described.
    await unlock.getByLabel('Paste the key here').fill(randomBytes(32).toString('base64url'));
    await unlock.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Share note.txt' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // Download recovery file now: it must verify the cached key against a real file and refuse.
    await (await openMenu(page))
      .getByRole('button', { name: /^Download recovery file(?: again)?$/ })
      .click();
    await expect(page.getByRole('dialog')).toContainText('This drive’s account copy is invalid');
    expect(downloads).toBe(0);
    expect(backups).toEqual([]);
    await expect(chip(page)).not.toContainText('Key backed up');
  });
});
