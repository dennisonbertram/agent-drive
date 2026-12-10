import { test, expect } from '@playwright/test';

const volume = 250;

function page<T>(kind: string, cursor: string | null, values: T[]) {
  const offset = cursor ? Number(cursor.split(':')[1]) : 0;
  const items = values.slice(offset, offset + 100);
  const next = offset + items.length;
  return {
    items,
    nextCursor: next < values.length ? `${kind}:${next}` : null,
  };
}

test('console pages large synthetic lists after first paint and recovers from a failed page', async ({
  page: browser,
  context,
}) => {
  const drives = Array.from({ length: volume }, (_, index) => ({
    id: `drive-${String(index).padStart(3, '0')}`,
    name: `Synthetic drive ${String(index).padStart(3, '0')}`,
    quota_bytes: '1000000',
    key_backup_at: null,
    key_backup_method: null,
  }));
  let availableDrives = drives;
  const agents = Array.from({ length: volume }, (_, index) => ({
    id: `agent-${String(index).padStart(3, '0')}`,
    name: `Synthetic agent ${String(index).padStart(3, '0')}`,
  }));
  const keys = Array.from({ length: volume }, (_, index) => ({
    id: `key-${String(index).padStart(3, '0')}`,
    label: `Synthetic key ${String(index).padStart(3, '0')}`,
    agent_id: agents[index]!.id,
    drive_ids: [drives[index]!.id],
    scopes: ['read'],
    revoked_at: null,
  }));
  const shares = Array.from({ length: volume }, (_, index) => ({
    id: `share-${String(index).padStart(3, '0')}`,
    path: `/volume/file-${String(index).padStart(3, '0')}.txt`,
    createdAt: new Date(0).toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    status: 'active',
    revokedAt: null,
    versionId: `version-${String(index).padStart(3, '0')}`,
  }));
  const searchResults = Array.from({ length: volume }, (_, index) => ({
    id: `search-file-${String(index).padStart(3, '0')}`,
    path: `/matches/match-search-${String(index).padStart(3, '0')}.txt`,
    ciphertext_size: 12,
    created_at: new Date(0).toISOString(),
    kind: 'file',
  }));
  const deleted = Array.from({ length: volume }, (_, index) => ({
    id: `deleted-file-${String(index).padStart(3, '0')}`,
    path: `/archive/deleted-${String(index).padStart(3, '0')}.txt`,
    ciphertext_size: 12,
    deletedAt: new Date(0).toISOString(),
    kind: 'file',
  }));
  const browseItems = [
    {
      id: 'browse-file',
      path: '/browse.txt',
      ciphertext_size: 8,
      created_at: new Date(0).toISOString(),
      kind: 'file',
    },
  ];
  const calls = new Map<string, number>();
  let firstSearchQuery = '';
  let firstSearchPrefix: string | null = null;
  const record = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);
  let releaseUsage!: () => void;
  const heldUsage = new Promise<void>((resolve) => {
    releaseUsage = resolve;
  });
  let releaseHeldKeys!: () => void;
  const heldKeysPage = new Promise<void>((resolve) => {
    releaseHeldKeys = resolve;
  });
  let holdKeysPage = false;
  let failFirstPages = false;

  await browser.route('**/api/console/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/api/console/', '');
    const collection = path === 'drives' || path === 'agents' || path === 'keys' ? path : null;
    if (collection) {
      const cursor = url.searchParams.get('cursor');
      record(`${collection}:${cursor ?? 'first'}`);
      if (!cursor && failFirstPages) {
        await route.fulfill({
          status: 503,
          json: { error: { message: 'Synthetic refresh failure. Try again.' } },
        });
        return;
      }
      if (collection === 'keys' && cursor === 'keys:200' && holdKeysPage) {
        holdKeysPage = false;
        await heldKeysPage;
      }
      const entries: Array<
        (typeof drives)[number] | (typeof agents)[number] | (typeof keys)[number]
      > = collection === 'drives' ? availableDrives : collection === 'agents' ? agents : keys;
      await route.fulfill({ json: page(collection, cursor, entries) });
      return;
    }
    if (path === 'usage') {
      record('usage');
      await heldUsage;
      await route.fulfill({
        status: 503,
        json: { error: { message: 'Synthetic usage failure. Try again.' } },
      });
      return;
    }
    if (path === 'device/BCDF-GHJK') {
      await route.fulfill({
        json: {
          user_code: 'BCDF-GHJK',
          client_name: 'Synthetic agent',
          machine: null,
          created_at: new Date(0).toISOString(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          creates_drive: true,
          public_key: 'synthetic-public-key',
        },
      });
      return;
    }
    if (/^drives\/[^/]+\/shares$/.test(path)) {
      record(`shares:${url.searchParams.get('cursor') ?? 'first'}`);
      await route.fulfill({ json: page('shares', url.searchParams.get('cursor'), shares) });
      return;
    }
    if (/^drives\/[^/]+\/trash$/.test(path)) {
      const cursor = url.searchParams.get('cursor');
      const requestName = `trash:${cursor ?? 'first'}`;
      record(requestName);
      if (cursor && calls.get(requestName) === 1) {
        await route.fulfill({
          status: 503,
          json: { error: { message: 'Synthetic page failure. Try again.' } },
        });
        return;
      }
      await route.fulfill({ json: page('trash', cursor, deleted) });
      return;
    }
    if (/^drives\/[^/]+\/list$/.test(path)) {
      if (url.searchParams.has('q')) {
        const cursor = url.searchParams.get('cursor');
        record(`search:${cursor ?? 'first'}`);
        const continuedQuery = new URLSearchParams(url.searchParams);
        continuedQuery.delete('cursor');
        const normalizedQuery = [...continuedQuery.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, value]) => `${key}=${value}`)
          .join('&');
        const invalidSearchQuery = cursor
          ? cursor !== 'search:100' || normalizedQuery !== firstSearchQuery
          : url.searchParams.get('q') !== 'match' || url.searchParams.has('sort');
        if (!cursor) {
          firstSearchQuery = normalizedQuery;
          firstSearchPrefix = url.searchParams.get('prefix');
        }
        if (invalidSearchQuery) {
          await route.fulfill({ status: 400, json: { error: { message: 'Invalid cursor.' } } });
          return;
        }
        await route.fulfill({
          json: page('search', cursor, searchResults),
        });
        return;
      }
      record('file-list');
      await route.fulfill({ json: { items: browseItems, nextCursor: null } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: `Unexpected ${path}` } } });
  });

  const authSecret = process.env.AGENT_DRIVE_TEST_AUTH_SECRET;
  if (!authSecret) throw new Error('The isolated pagination test auth secret is missing.');
  const session = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${authSecret}` },
    data: { userId: 'e2e_pagination_volume_test' },
  });
  expect(session.status()).toBe(200);
  await browser.goto('/console');
  await expect(browser.getByTestId('drive-menu-button')).toBeVisible();
  await expect(browser.getByTestId('drive-menu-button')).toContainText('Synthetic drive 000');
  await expect(browser.getByText('browse.txt', { exact: true })).toBeVisible();
  expect(calls.get('drives:first')).toBe(1);
  expect(calls.get('agents:first')).toBe(1);
  expect(calls.get('keys:first')).toBe(1);
  expect(calls.has('usage')).toBe(false);
  expect(calls.has('drives:drives:100')).toBe(false);
  expect(calls.has('agents:agents:100')).toBe(false);
  expect(calls.has('keys:keys:100')).toBe(false);

  await browser.getByTestId('drive-menu-button').click();
  await expect.poll(() => calls.get('usage')).toBe(1);
  await expect(browser.getByText('browse.txt', { exact: true })).toBeVisible();
  await browser.getByRole('button', { name: 'Load more drives' }).click();
  await expect(browser.getByRole('button', { name: /Synthetic drive 149/ })).toBeVisible();
  expect(calls.get('drives:drives:100')).toBe(1);
  releaseUsage();
  await browser.getByRole('button', { name: /Synthetic drive 149/ }).click();
  await expect(browser.getByTestId('drive-menu-button')).toContainText('Synthetic drive 149');
  await browser.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(browser.getByTestId('drive-menu-button')).toContainText('Synthetic drive 149');
  await browser.getByTestId('drive-menu-button').click();
  await expect(
    browser.getByRole('button', { name: 'Synthetic drive 149', exact: true }),
  ).toBeAttached();

  await browser.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(browser.getByText('Synthetic agent 000', { exact: true })).toBeVisible();
  await browser.getByRole('button', { name: 'Load more agents' }).click();
  await expect(browser.getByText('Synthetic agent 149', { exact: true })).toBeVisible();

  await browser.getByRole('button', { name: 'API keys', exact: true }).click();
  await expect(browser.getByText('Synthetic key 000', { exact: true })).toBeVisible();
  await browser.getByRole('button', { name: 'Load more API keys' }).click();
  await expect(browser.getByText('Synthetic key 149', { exact: true })).toBeVisible();

  // A refresh that fails after retiring an in-flight load-more must clear the orphaned
  // spinner itself: the stale request's finally no longer owns the loading flag. The held
  // page request keeps the race deterministic — interception is observed before refreshing.
  holdKeysPage = true;
  failFirstPages = true;
  await browser.getByRole('button', { name: 'Load more API keys' }).click();
  await expect.poll(() => calls.get('keys:keys:200')).toBe(1);
  await browser.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(browser.getByRole('button', { name: 'Load more API keys' })).toBeEnabled();
  releaseHeldKeys();
  failFirstPages = false;

  await browser.getByRole('button', { name: 'Files', exact: true }).click();
  await browser.getByRole('button', { name: 'Shared', exact: true }).click();
  await expect(browser.getByText('file-000.txt', { exact: true })).toBeVisible();
  await browser.getByRole('button', { name: 'Load more links' }).click();
  await expect(browser.getByText('file-149.txt', { exact: true })).toBeVisible();
  expect(calls.get('shares:shares:100')).toBe(1);

  await browser.getByRole('button', { name: 'Browse', exact: true }).click();
  await browser.goto('/console?drive=drive-000&path=%2Fmatches');
  await browser.getByLabel('Search this folder').fill('match');
  await expect(browser.getByText('match-search-000.txt', { exact: true })).toBeVisible();
  expect(calls.get('search:first')).toBe(1);
  expect(firstSearchPrefix).toBe('/matches');
  await browser.getByRole('button', { name: 'Load more' }).click();
  await expect(browser.getByText('match-search-149.txt', { exact: true })).toBeVisible();
  expect(calls.get('search:search:100')).toBe(1);

  // A refresh replaces the cached first page so a drive removed from the server disappears.
  availableDrives = drives.slice(0, 100);
  await browser.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(browser.getByTestId('drive-menu-button')).toContainText('Synthetic drive 000');
  await browser.getByTestId('drive-menu-button').click();
  await expect(
    browser.getByRole('button', { name: 'Synthetic drive 149', exact: true }),
  ).toHaveCount(0);
  availableDrives = drives;
  drives[149]!.name = 'Updated synthetic drive 149';
  await browser.goto('/console?drive=drive-149&path=%2Fdeep&view=recent');
  await expect(browser.getByTestId('drive-menu-button')).toContainText(
    'Updated synthetic drive 149',
  );
  expect(new URL(browser.url()).searchParams.get('path')).toBe('/deep');
  expect(new URL(browser.url()).searchParams.get('view')).toBe('recent');

  await browser.evaluate(() => localStorage.setItem('agent-drive:last-drive', 'drive-249'));
  await browser.goto('/console?path=%2Fremembered&view=recent');
  await expect(browser.getByTestId('drive-menu-button')).toContainText('Synthetic drive 249');
  expect(new URL(browser.url()).searchParams.get('path')).toBe('/remembered');
  expect(new URL(browser.url()).searchParams.get('view')).toBe('recent');

  await browser.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(browser.locator('.file-name').getByText('deleted-000.txt')).toBeVisible();
  expect(calls.get('trash:first')).toBe(1);
  await browser.getByRole('button', { name: 'Load more' }).click();
  await expect(browser.locator('.list-more [role="alert"]')).toContainText(
    'Synthetic page failure. Try again.',
  );
  expect(calls.get('trash:trash:100')).toBe(1);
  await browser.getByRole('button', { name: 'Load more' }).click();
  await expect(browser.locator('.file-name').getByText('deleted-149.txt')).toBeVisible();
  expect(calls.get('trash:trash:100')).toBe(2);

  await browser.getByRole('button', { name: 'API keys', exact: true }).click();
  await browser.getByRole('button', { name: '+ New API key' }).click();
  const dialog = browser.getByRole('dialog');
  const create = dialog.getByRole('button', { name: 'Create API key', exact: true });
  await expect(create).toBeDisabled();
  await dialog.getByRole('button', { name: 'Load all agents and drives' }).click();
  await expect(
    dialog.getByText('Load every agent and drive before choosing where this key can connect.'),
  ).toHaveCount(0);
  await expect(create).toBeEnabled();
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  expect(calls.get('drives:drives:100')).toBe(4);
  expect(calls.get('drives:drives:200')).toBe(1);
  expect(calls.get('agents:agents:100')).toBe(2);
  expect(calls.get('agents:agents:200')).toBe(1);

  await browser.getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(browser.getByRole('heading', { name: 'Usage could not be loaded.' })).toBeVisible();
  await expect(
    browser.getByText('Synthetic usage failure. Try again.', { exact: true }),
  ).toBeVisible();
  const usageBeforeRetry = calls.get('usage') ?? 0;
  await browser.getByRole('button', { name: 'Retry usage' }).click();
  await expect.poll(() => calls.get('usage')).toBe(usageBeforeRetry + 1);
  await expect(browser.getByRole('heading', { name: 'Usage could not be loaded.' })).toBeVisible();

  await browser.goto('/connect?code=BCDF-GHJK');
  await browser.getByText('Details', { exact: true }).click();
  await browser
    .getByRole('button', { name: 'Use one of my drives instead (needs its recovery file)' })
    .waitFor({ state: 'visible' });
  expect(calls.get('drives:first')).toBeGreaterThanOrEqual(5);
  expect(calls.get('drives:drives:100')).toBe(4);
  await browser
    .getByRole('button', { name: 'Use one of my drives instead (needs its recovery file)' })
    .click();
  await browser.getByRole('button', { name: 'Load more drives' }).click();
  await expect(browser.getByRole('option', { name: 'Synthetic drive 149' })).toBeAttached();
  expect(calls.get('drives:drives:100')).toBe(5);
});

test('settings audit ignores an obsolete first page after a newer reload', async ({
  page: browser,
  context,
}) => {
  const authSecret = process.env.AGENT_DRIVE_TEST_AUTH_SECRET;
  if (!authSecret) throw new Error('The isolated pagination test auth secret is missing.');
  const session = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${authSecret}` },
    data: { userId: 'e2e_pagination_volume_test' },
  });
  expect(session.status()).toBe(200);

  // Each reload installs a distinguishable first page. "Show my page views" sends the audit
  // request without consoleReads while the default filter sends consoleReads=0, so the mock
  // selects requests by filter semantics — React Strict Mode can repeat the initial load in
  // dev, so absolute audit call counts are meaningless. The page-views reload's response is
  // held so the toggle-off reload supersedes it before it lands.
  const auditItem = (id: string, action: string) => ({
    id,
    action,
    outcome: 'success',
    httpStatus: 200,
    errorCode: null,
    createdAt: new Date(0).toISOString(),
    agentName: null,
    keyLabel: null,
    userId: 'e2e_pagination_volume_test',
  });
  const initialMarker = { id: 'audit-first', action: 'drive.get' };
  const staleMarker = { id: 'audit-stale', action: 'drive.search' };
  const freshMarker = { id: 'audit-fresh', action: 'drive.list' };
  let showViewsAuditSeen = false;
  let showViewsAuditHeld = false;
  let releaseShowViewsAudit!: () => void;
  const showViewsAuditGate = new Promise<void>((resolve) => {
    releaseShowViewsAudit = resolve;
  });
  let showViewsAuditArrived!: () => void;
  const arrived = new Promise<void>((resolve) => {
    showViewsAuditArrived = resolve;
  });
  await browser.route('**/api/console/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/api/console/', '');
    if (path === 'audit') {
      const showsViews = !url.searchParams.has('consoleReads');
      if (showsViews) {
        showViewsAuditSeen = true;
        if (!showViewsAuditHeld) {
          showViewsAuditHeld = true;
          showViewsAuditArrived();
          await showViewsAuditGate;
        }
      }
      let marker = initialMarker;
      if (showsViews) marker = staleMarker;
      else if (showViewsAuditSeen) marker = freshMarker;
      await route.fulfill({
        json: { items: [auditItem(marker.id, marker.action)], nextCursor: null },
      });
      return;
    }
    if (path === 'deletions') {
      await route.fulfill({ json: { items: [], nextCursor: null } });
      return;
    }
    if (path === 'drives') {
      await route.fulfill({ json: { items: [], nextCursor: null } });
      return;
    }
    if (path === 'account-key') {
      await route.fulfill({ json: { accountKey: null } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: `Unexpected ${path}` } } });
  });

  await browser.goto('/console/settings');
  await expect(browser.getByText('Downloaded a file', { exact: true })).toBeVisible();
  // "Show my page views" starts the page-views reload; its audit response stays in flight.
  await browser.getByLabel('Show my page views').click();
  await arrived;
  // Toggling back starts a newer default-filter reload while the page-views one still waits.
  await browser.getByLabel('Show my page views').click();
  await expect(browser.getByText('Listed files', { exact: true })).toBeVisible();
  // The obsolete response lands last and must not overwrite the newer first page.
  const staleResponsePromise = browser.waitForResponse(
    (response) =>
      response.url().includes('/api/console/audit') && !response.url().includes('consoleReads'),
  );
  releaseShowViewsAudit();
  const staleResponse = await staleResponsePromise;
  await staleResponse.finished();
  // Let the page run the guarded continuation before asserting the table kept the newer page.
  await browser.evaluate(() => Promise.resolve());
  await expect(browser.getByText('Listed files', { exact: true })).toBeVisible();
  await expect(browser.getByText('Searched files', { exact: true })).toHaveCount(0);
  await expect(browser.getByText('Downloaded a file', { exact: true })).toHaveCount(0);
});
