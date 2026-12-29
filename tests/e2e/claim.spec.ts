import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { Pool } from 'pg';

// /claim#t=<token>: a FreePi-created account is connected to a signed-in login. The link is
// written straight to the database here; the partner API that mints it has integration tests.

const shots = process.env.CLAIM_SHOTS_DIR ?? 'test-results/claim-shots';
const widths = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
];

const authSecret = () => {
  const secret = process.env.AGENT_DRIVE_TEST_AUTH_SECRET;
  if (!secret) throw new Error('The claim test auth secret is missing.');
  return secret;
};

const database = new Pool({ connectionString: process.env.DATABASE_URL });
const accountIds: string[] = [];

// Keep this file in one worker: with fullyParallel a worker can run afterAll, close the shared pool,
// then be given another test from this file.
test.describe.configure({ mode: 'default' });

test.afterAll(async () => {
  await database.query('DELETE FROM audit_events WHERE account_id = ANY($1::uuid[])', [accountIds]);
  await database.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accountIds]);
  await database.end();
});

async function partnerAccountWithLink() {
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO accounts (name, external_partner, external_partner_user_id)
     VALUES ('FreePi workspace', 'freepi', $1) RETURNING id`,
    [`fp_${randomUUID().replaceAll('-', '')}`],
  );
  const accountId = rows[0]!.id;
  accountIds.push(accountId);
  await database.query(
    `WITH d AS (INSERT INTO drives (account_id, name) VALUES ($1, 'freepi') RETURNING id)
     UPDATE accounts SET partner_drive_id = (SELECT id FROM d) WHERE id = $1`,
    [accountId],
  );
  const token = randomBytes(32).toString('base64url');
  await database.query(
    `INSERT INTO partner_claim_links (account_id, token_hash, display_name, expires_at)
     VALUES ($1, $2, 'octocat', now() + interval '15 minutes')`,
    [accountId, createHash('sha256').update(token).digest('hex')],
  );
  return { accountId, token };
}

async function signIn(context: BrowserContext, userId: string) {
  const session = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${authSecret()}` },
    data: { userId },
  });
  expect(session.status()).toBe(200);
}

async function shoot(page: Page, name: string) {
  for (const size of widths) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await page.screenshot({ path: `${shots}/${name}-${size.name}.png`, fullPage: true });
  }
  await page.setViewportSize(widths[0]!);
}

test('claim: confirm connects the FreePi account and the console explains the key', async ({
  page,
  context,
}) => {
  const { accountId, token } = await partnerAccountWithLink();
  const userId = `e2e_claim_${randomUUID().replaceAll('-', '')}`;

  // Signed out: the page saves the token from the fragment, strips it, and sends the user to
  // sign in with a plain /claim return URL.
  await page.goto(`/claim#t=${token}`);
  await page.waitForURL((url) => url.pathname === '/sign-in');
  expect(new URL(page.url()).searchParams.get('redirect_url')).toBe('/claim');
  expect(page.url()).not.toContain(token);

  // Back from sign-in without the fragment: the token comes from sessionStorage.
  await signIn(context, userId);
  await page.goto('/claim');
  await expect(
    page.getByRole('heading', {
      name: 'Connect your FreePi Agent Drive to this Agent Drive login',
    }),
  ).toBeVisible();
  await expect(page.getByText('FreePi account octocat')).toBeVisible();
  expect(page.url()).not.toContain(token);
  await expect(page.getByText('freepi', { exact: true })).toBeVisible();
  await expect(page.getByText('0 B', { exact: true })).toBeVisible();
  await shoot(page, 'confirm');

  await page.getByRole('button', { name: 'Confirm' }).click();
  await page.waitForURL((url) => url.pathname === '/console');
  const note = page.getByTestId('claimed-note');
  await expect(note).toContainText('Your FreePi Agent Drive is connected to this login.');
  await expect(note).toContainText('/drive backup');
  // The flag is removed from the URL so the note shows only once.
  expect(new URL(page.url()).searchParams.has('claimed')).toBe(false);
  await expect(page.getByTestId('drive-menu-button')).toContainText('freepi');
  await shoot(page, 'success-note');

  const { rows } = await database.query<{ external_clerk_user_id: string }>(
    'SELECT external_clerk_user_id FROM accounts WHERE id = $1',
    [accountId],
  );
  expect(rows[0]!.external_clerk_user_id).toBe(userId);

  // The link is spent; the owner following it again just lands in the console.
  await page.goto(`/claim#t=${token}`);
  await page.waitForURL((url) => url.pathname === '/console');
  await expect(page.getByTestId('claimed-note')).toHaveCount(0);
});

test('claim: a login with its own Agent Drive gets the FreePi drive added to it', async ({
  page,
  context,
}) => {
  const { accountId, token } = await partnerAccountWithLink();
  const userId = `e2e_claim_own_${randomUUID().replaceAll('-', '')}`;
  const own = await database.query<{ id: string }>(
    "INSERT INTO accounts (name, external_clerk_user_id) VALUES ('Personal workspace', $1) RETURNING id",
    [userId],
  );
  const ownId = own.rows[0]!.id;
  accountIds.push(ownId);
  // Not empty: it has an agent of its own.
  await database.query("INSERT INTO agents (account_id, name) VALUES ($1, 'laptop')", [ownId]);
  await signIn(context, userId);

  await page.goto(`/claim#t=${token}`);
  await expect(page.getByTestId('merges')).toContainText(
    'Confirming adds your FreePi drive to it as a separate drive named freepi',
  );
  await shoot(page, 'merge');
  await page.getByRole('button', { name: 'Confirm' }).click();
  await page.waitForURL((url) => url.pathname === '/console');
  await expect(page.getByTestId('drive-menu-button')).toContainText('freepi');
  // The partner account row is gone; its drive and mapping now belong to the login's account.
  const { rows } = await database.query<{ id: string; external_partner: string | null }>(
    'SELECT id, external_partner FROM accounts WHERE id = ANY($1::uuid[])',
    [[accountId, ownId]],
  );
  expect(rows).toEqual([{ id: ownId, external_partner: 'freepi' }]);
});

test('claim: an unknown or expired link says to open Agent Drive from FreePi again', async ({
  page,
  context,
}) => {
  await signIn(context, `e2e_claim_expired_${randomUUID().replaceAll('-', '')}`);
  await page.goto(`/claim#t=${randomBytes(32).toString('base64url')}`);
  await expect(
    page.getByText('This link has expired. Open Agent Drive again from your FreePi dashboard.'),
  ).toBeVisible();
  await shoot(page, 'expired');
});

test('claim: an empty console workspace is replaced after a clear warning', async ({
  page,
  context,
}) => {
  const { accountId, token } = await partnerAccountWithLink();
  const userId = `e2e_claim_empty_${randomUUID().replaceAll('-', '')}`;
  const own = await database.query<{ id: string }>(
    "INSERT INTO accounts (name, external_clerk_user_id) VALUES ('Personal workspace', $1) RETURNING id",
    [userId],
  );
  const emptyId = own.rows[0]!.id;
  accountIds.push(emptyId);
  await database.query("INSERT INTO agents (account_id, name) VALUES ($1, '__console__')", [
    emptyId,
  ]);
  await signIn(context, userId);

  await page.goto(`/claim#t=${token}`);
  await expect(page.getByTestId('replaces-empty')).toContainText(
    'Confirming replaces it with your FreePi drive',
  );
  await shoot(page, 'replace-empty');
  await page.getByRole('button', { name: 'Confirm' }).click();
  await page.waitForURL((url) => url.pathname === '/console');
  await expect(page.getByTestId('drive-menu-button')).toContainText('freepi');
  const { rows } = await database.query<{ id: string; external_clerk_user_id: string | null }>(
    'SELECT id, external_clerk_user_id FROM accounts WHERE id = ANY($1::uuid[])',
    [[accountId, emptyId]],
  );
  const by = Object.fromEntries(rows.map((row) => [row.id, row.external_clerk_user_id]));
  expect(by[accountId]).toBe(userId);
  expect(by[emptyId]).toBeNull();
});
