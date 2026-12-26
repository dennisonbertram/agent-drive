import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { randomBytes, randomUUID, webcrypto } from 'node:crypto';
import { Pool } from 'pg';
import type { Sandbox } from '../../apps/web/src/console/sandboxes';
import { cleanupUser, expectNoStoredSecrets } from './console-helpers';

const API = '/api/console/sandboxes';

// The sandbox's half of the Device Seal, docs/agent-login.md section 4. Written out here because
// the CLI's own copy does not compile under tsconfig.tools.json.
const { subtle } = webcrypto;
const curve = { name: 'ECDH', namedCurve: 'P-256' };
async function bootKeyPair() {
  const pair = (await subtle.generateKey(curve, true, ['deriveBits'])) as webcrypto.CryptoKeyPair;
  const raw = await subtle.exportKey('raw', pair.publicKey);
  return { privateKey: pair.privateKey, publicKey: Buffer.from(raw).toString('base64url') };
}
type Sealed = { epk: string; iv: string; ct: string };
async function unseal(privateKey: webcrypto.CryptoKey, driveId: string, sealed: Sealed) {
  const bytes = (value: string) => Buffer.from(value, 'base64url');
  const sender = await subtle.importKey('raw', bytes(sealed.epk), curve, false, []);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: sender }, privateKey, 256);
  const aes = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: Buffer.from('agent-drive-device-v1'),
      info: Buffer.from(driveId),
    },
    await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: bytes(sealed.iv), additionalData: Buffer.from(driveId) },
    aes,
    bytes(sealed.ct),
  );
  return Buffer.from(plain).toString();
}

/** Signs a new user in and creates one real drive. Only authentication is stubbed. */
async function signIn(
  context: BrowserContext,
  baseURL: string,
  userId: string,
  plan?: 'developer',
) {
  const login = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
    data: { userId },
  });
  expect(login.status()).toBe(200);
  const created = await context.request.post('/api/console/drives', {
    data: { name: 'Research drive' },
    headers: { Origin: baseURL },
  });
  const drive = (await created.json()) as { id: string };
  if (plan) {
    const database = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await database.query(
        `INSERT INTO billing_accounts (account_id, plan, subscription_status)
         SELECT id, $2, 'active' FROM accounts WHERE external_clerk_user_id=$1
         ON CONFLICT (account_id) DO UPDATE SET plan=$2, subscription_status='active'`,
        [userId, plan],
      );
    } finally {
      await database.end();
    }
  }
  return { id: drive.id, name: 'Research drive' };
}

const sandbox = (over: Partial<Sandbox> & Pick<Sandbox, 'name'>): Sandbox => ({
  id: randomUUID(),
  status: 'running',
  errorCode: null,
  errorMessage: null,
  drive: null,
  readOnly: false,
  writePaths: [`/sandboxes/${over.name}`],
  dedicatedDrive: false,
  keyMode: 'ephemeral_seal',
  mountHealth: 'mounted',
  pendingUploads: 0,
  conflicts: [],
  idleTimeoutSec: 1800,
  expiresAt: null,
  runningSince: new Date().toISOString(),
  ...over,
});

/**
 * Stands in for the machines, which e2e has no provider for. It keeps the API's shapes and its boot
 * order, and generates a real boot key pair, so the test can open what the browser sealed.
 */
async function fakeSandboxes(page: Page, items: Sandbox[], drive: { id: string; name: string }) {
  const seen = {
    creates: [] as { body: Record<string, unknown>; key: string | undefined }[],
    seals: [] as Sealed[],
    deletes: [] as string[],
  };
  const boots = new Map<string, Awaited<ReturnType<typeof bootKeyPair>>>();
  const boot = async (item: Sandbox) => {
    const pair = await bootKeyPair();
    boots.set(item.id, pair);
    Object.assign(item, {
      status: 'awaiting_seal',
      mountHealth: 'unmounted',
      bootPublicKey: pair.publicKey,
    });
  };
  await page.route(
    (url) => url.pathname === API || url.pathname.startsWith(`${API}/`),
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const [id, action] = url.pathname.slice(API.length + 1).split('/');
      const method = request.method();
      const usage = {
        periodMonth: '2026-12',
        hoursUsed: 12.5,
        hoursLimit: 100,
        concurrent: items.filter((item) => item.status === 'running').length,
        maxConcurrent: 5,
      };
      const reply = (status: number, json: unknown) => route.fulfill({ status, json });
      if (!id) {
        if (method === 'GET') return reply(200, { items, nextCursor: null, usage });
        const body = request.postDataJSON() as Record<string, unknown>;
        seen.creates.push({ body, key: request.headers()['idempotency-key'] });
        const item = sandbox({
          name: body.name as string,
          status: 'creating',
          mountHealth: 'unmounted',
          drive,
        });
        items.unshift(item);
        return reply(201, { sandbox: item });
      }
      const item = items.find((entry) => entry.id === id);
      if (!item) return reply(404, { error: { code: 'not_found', message: 'Sandbox not found.' } });
      if (method === 'DELETE') {
        seen.deletes.push(url.search);
        if (url.search !== '?force=true' && (item.pendingUploads || item.conflicts.length))
          return reply(409, {
            error: {
              code: 'conflict',
              message: 'The sandbox has files that are not saved to the drive yet.',
              detail: 'unsaved_uploads',
              pendingUploads: item.pendingUploads,
              conflicts: item.conflicts,
            },
          });
        items.splice(items.indexOf(item), 1);
        return reply(200, { deleted: true });
      }
      if (method === 'GET') {
        if (item.status === 'creating') await boot(item);
        return reply(200, { sandbox: item, usage });
      }
      if (action === 'connect')
        return reply(200, { url: 'wss://sandbox.test/connect', token: 'ticket-1' });
      if (action === 'seal') {
        seen.seals.push(request.postDataJSON() as Sealed);
        Object.assign(item, {
          status: 'running',
          mountHealth: 'mounted',
          bootPublicKey: null,
          runningSince: new Date().toISOString(),
        });
      }
      if (action === 'stop')
        Object.assign(item, { status: 'stopped', mountHealth: 'unmounted', runningSince: null });
      if (action === 'wake') await boot(item);
      if (action === 'revoke')
        Object.assign(item, { status: 'revoked', mountHealth: 'unmounted', runningSince: null });
      return reply(action === 'revoke' ? 200 : 202, { sandbox: item });
    },
  );
  return { ...seen, boots };
}

const noSidewaysScroll = async (page: Page) =>
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);

async function withUser(run: (userId: string) => Promise<void>) {
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  try {
    await run(userId);
  } finally {
    await cleanupUser(userId);
  }
}

test('sandboxes: the Free plan sees the plans that include them', async ({
  page,
  context,
  baseURL,
}) => {
  await withUser(async (userId) => {
    const drive = await signIn(context, baseURL!, userId);
    // The deep link must not open the dialog on a plan that cannot create one.
    await page.goto(`/console/sandboxes?new=1&drive=${drive.id}`);
    const gate = page.getByTestId('sandbox-upgrade');
    await expect(gate).toContainText('Developer');
    await expect(gate).toContainText('100 sandbox hours included, 5 running at once');
    await expect(gate.getByRole('link', { name: 'Upgrade to run sandboxes' })).toHaveAttribute(
      'href',
      '/console/billing',
    );
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '+ New sandbox' })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await noSidewaysScroll(page);
  });
});

test('sandboxes: create from a Drive, seal its key, use the shell, stop, wake, revoke', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await withUser(async (userId) => {
    const drive = await signIn(context, baseURL!, userId, 'developer');
    const driveKey = randomBytes(32).toString('base64url');
    const api = await fakeSandboxes(page, [], drive);
    const shell = { protocols: [] as string[], text: [] as string[], typed: '' };
    await page.routeWebSocket('wss://sandbox.test/connect', (socket) => {
      shell.protocols = socket.protocols();
      socket.onMessage((message) => {
        if (typeof message !== 'string') {
          shell.typed += message.toString();
          return;
        }
        shell.text.push(message);
        if (message.includes('"exec"')) socket.send(Buffer.from('shell is ready\r\n$ '));
      });
    });
    const loadKey = () =>
      page.getByLabel('Choose recovery file').setInputFiles({
        name: 'recovery.key.json',
        mimeType: 'application/json',
        buffer: Buffer.from(
          JSON.stringify({ format: 'agent-drive-key-v1', driveId: drive.id, key: driveKey }),
        ),
      });

    // The Files view leads here with its Drive already chosen.
    await page.goto(`/console?drive=${drive.id}`);
    await page.locator('a.launch-sandbox').click();
    const dialog = page.getByRole('dialog', { name: 'New sandbox' });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/console\/sandboxes$/);
    await expect(
      dialog.getByRole('combobox', { name: 'Drive' }).locator('option:checked'),
    ).toHaveText(drive.name);
    await expect(dialog.getByTestId('sandbox-scope')).toHaveText(
      'Can read all files in Research drive; can write only under /sandboxes/agent-box.',
    );

    // Names are checked before anything is sent; Escape closes and the empty state is behind it.
    await dialog.getByLabel('Sandbox name').fill('a');
    await dialog.getByRole('button', { name: 'Create sandbox' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Use 3 to 48');
    expect(api.creates).toHaveLength(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: '+ New sandbox' }).click();
    await dialog.getByLabel('Sandbox name').fill('research-box');
    await dialog.getByRole('button', { name: 'Create sandbox' }).click();

    // First use: set up the Account Key, then load this Drive's key once.
    const setup = page.getByRole('dialog', { name: 'Set up your Account Key' });
    await setup.getByLabel('I saved it').check();
    await setup.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByRole('dialog', { name: `Load the key for ${drive.name}` })).toBeVisible({
      timeout: 60_000,
    });
    await loadKey();

    await expect(page).toHaveURL(/\/console\/sandboxes\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    await expect(page.getByTestId('sandbox-status')).toHaveText('running');
    const id = page.url().split('/').at(-1)!;
    expect(api.creates).toHaveLength(1);
    expect(api.creates[0]!.key).toBeTruthy();
    expect(api.creates[0]!.body).toMatchObject({
      name: 'research-box',
      driveId: drive.id,
      readOnly: false,
    });
    expect(JSON.stringify([api.creates, api.seals])).not.toContain(driveKey);
    expect(await unseal(api.boots.get(id)!.privateKey, drive.id, api.seals[0]!)).toBe(driveKey);
    await expectNoStoredSecrets(page, driveKey, ['agent-drive:last-drive']);

    // The terminal: ticket in the subprotocol, size first, then keys as bytes, then resizes.
    // It opens only when asked, so a forgotten tab never keeps the machine awake.
    const terminal = page.getByTestId('web-terminal');
    const openTerminal = page.getByRole('button', { name: 'Open terminal' });
    await expect(openTerminal).toBeVisible();
    expect(shell.protocols).toEqual([]);
    await openTerminal.click();
    await expect(terminal).toContainText('shell is ready');
    expect(shell.protocols).toEqual(['ad-ticket.ticket-1']);
    expect(JSON.parse(shell.text[0]!)).toEqual({
      type: 'exec',
      cols: expect.any(Number),
      rows: expect.any(Number),
    });
    await page.keyboard.type('ls');
    await expect.poll(() => shell.typed).toContain('ls');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => shell.text.some((frame) => frame.includes('"resize"'))).toBe(true);
    await noSidewaysScroll(page);
    await page.keyboard.press('Control+.');
    await expect(page.getByRole('button', { name: 'Reconnect the terminal' })).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Disconnect the terminal' }).click();
    await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Disconnect the terminal' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Stop ($0 idle)' }).click();
    await expect(page.getByTestId('sandbox-status')).toHaveText('stopped');
    await expect(terminal).toHaveCount(0);

    // Waking boots a new machine with a new key pair, so the key is sealed again.
    await page.getByRole('button', { name: 'Wake & re-seal' }).click();
    await expect(
      page.getByRole('dialog', { name: `Load the key for ${drive.name}` }),
    ).toBeVisible();
    await loadKey();
    await expect(page.getByTestId('sandbox-status')).toHaveText('running', { timeout: 30_000 });
    expect(api.seals).toHaveLength(2);
    expect(await unseal(api.boots.get(id)!.privateKey, drive.id, api.seals[1]!)).toBe(driveKey);

    await page.getByRole('button', { name: 'Revoke & stop' }).click();
    const revoke = page.getByRole('dialog', { name: 'Revoke research-box?' });
    await expect(revoke).toContainText('files already copied out of the sandbox');
    await expect(revoke.getByRole('link', { name: 'Open Files to move them' })).toHaveAttribute(
      'href',
      `/console?drive=${drive.id}`,
    );
    await revoke.getByRole('button', { name: 'Revoke & stop' }).click();
    await expect(page.getByTestId('sandbox-status')).toHaveText('revoked');
    await expect(page.getByTestId('sandbox-revoked')).toBeVisible();
  });
});

test('sandboxes: an unused terminal disconnects, and a late poll cannot undo a stop', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await withUser(async (userId) => {
    const drive = await signIn(context, baseURL!, userId, 'developer');
    const item = sandbox({ name: 'quiet-box', drive });
    await fakeSandboxes(page, [item], drive);
    await page.routeWebSocket('wss://sandbox.test/connect', (socket) => {
      socket.onMessage(() => undefined);
    });
    await page.clock.install();
    await page.goto(`/console/sandboxes/${item.id}`);
    await page.getByRole('button', { name: 'Open terminal' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();

    // Input restarts the 30 minutes.
    await page.clock.fastForward('20:00');
    await page.keyboard.type('l');
    await page.clock.fastForward('20:00');
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.clock.fastForward('11:00');
    await expect(page.getByText('Disconnected after 30 min of inactivity')).toBeVisible();

    // Hold one poll that still says "running", stop the sandbox, then let the poll answer.
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const stale = structuredClone(item);
    let held = false;
    await page.route(
      (url) => url.pathname === `${API}/${item.id}`,
      async (route) => {
        if (held) return route.fallback();
        held = true;
        await released;
        await route.fulfill({ json: { sandbox: stale } });
      },
    );
    await page.clock.fastForward('00:16');
    await expect.poll(() => held).toBe(true);
    await page.getByRole('button', { name: 'Stop ($0 idle)' }).click();
    const status = page.getByTestId('sandbox-status');
    await expect(status).toHaveText('stopped');
    // Every status the page shows from here on, so a brief wrong one is caught too.
    await status.evaluate((element) => {
      const shown: string[] = [];
      Object.assign(window, { shown });
      new MutationObserver(() => shown.push(element.textContent)).observe(element, {
        characterData: true,
        childList: true,
        subtree: true,
      });
    });
    const answered = page.waitForResponse((response) => response.url().endsWith(item.id));
    release();
    await (await answered).finished();
    // The next poll has been answered and applied after the stale one.
    const next = page.waitForResponse((response) => response.url().endsWith(item.id));
    await page.clock.fastForward('00:16');
    await (await next).finished();
    await expect(status).toHaveText('stopped');
    expect(await page.evaluate(() => (window as unknown as { shown: string[] }).shown)).toEqual([]);
  });
});

test('sandboxes: the list shows trouble, and delete protects unsaved work', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await withUser(async (userId) => {
    const drive = await signIn(context, baseURL!, userId, 'developer');
    const long = 'a-very-long-sandbox-name-that-fills-the-whole-48';
    const items = [
      sandbox({
        name: 'broken-box',
        drive,
        mountHealth: 'degraded',
        pendingUploads: 2,
        conflicts: ['/sandboxes/broken-box/report.md'],
      }),
      sandbox({ name: long, drive, status: 'stopped', mountHealth: 'unmounted' }),
    ];
    const brokenId = items[0]!.id;
    const api = await fakeSandboxes(page, items, drive);
    await page.goto('/console/sandboxes');

    const row = (name: string) => page.getByTestId('sandbox-row').filter({ hasText: name });
    await expect(row('broken-box')).toContainText('Degraded (EIO)');
    await expect(row('broken-box')).toContainText('2 pending · 1 conflict');
    await expect(page.getByTitle(long, { exact: true })).toBeVisible();
    await expect(page.getByTestId('account-key-locked')).toBeVisible();
    await expect(page.getByText('12.5 / 100h')).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await noSidewaysScroll(page);
    }

    // A saved sandbox deletes in one step.
    await page.getByRole('button', { name: `Delete ${long}` }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete sandbox' }).click();
    await expect(row(long)).toHaveCount(0);
    expect(api.deletes).toEqual(['']);

    await page.getByRole('link', { name: 'Inspect broken-box' }).click();
    await expect(page).toHaveURL(new RegExp(`/console/sandboxes/${brokenId}$`));
    await expect(page.getByTestId('sandbox-alert')).toHaveCount(2);

    // Unsaved work: force is offered only after the server refused a plain delete, and Escape
    // backs out.
    const opener = page.getByRole('button', { name: 'Delete', exact: true });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Delete broken-box?' });
    await expect(dialog.getByRole('button', { name: 'Force delete anyway' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Delete sandbox' }).click();
    await expect(dialog).toContainText('2 pending uploads and 1 conflict');
    await expect(dialog).toContainText('/sandboxes/broken-box/report.md');
    await expect(dialog.getByRole('button', { name: 'Delete sandbox' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(api.deletes).toEqual(['', '']);
    // Reopening starts over: what the page remembers never forces a delete.
    await opener.click();
    await dialog.getByRole('button', { name: 'Delete sandbox' }).click();
    await dialog.getByRole('button', { name: 'Force delete anyway' }).click();
    await expect(page).toHaveURL(/\/console\/sandboxes$/);
    expect(api.deletes).toEqual(['', '', '', '?force=true']);
    await expect(page.getByRole('heading', { name: /its own machine/ })).toBeVisible();
  });
});
