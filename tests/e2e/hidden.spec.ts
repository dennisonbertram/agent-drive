import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { cleanupUser } from './console-helpers';

test('sandboxes are hidden when Fly is not configured', async ({ page, context, baseURL }) => {
  test.setTimeout(180_000);
  const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  try {
    const login = await context.request.post('/api/test-session', {
      headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
      data: { userId },
    });
    expect(login.status()).toBe(200);
    const created = await context.request.post('/api/console/drives', {
      data: { name: 'Research drive' },
      headers: { Origin: baseURL! },
    });
    expect(created.ok()).toBe(true);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/console');
      const drive = page.getByTestId('drive-menu-button');
      await expect(drive).toContainText('Research drive', { timeout: 60_000 });
      await expect(page.locator('#console-nav .nav-item')).toHaveCount(7);
      await drive.click();
      await expect(page.locator('.drive-list-menu')).toBeVisible();
      await expect(page.getByText('Launch sandbox')).toHaveCount(0);
      await expect(page.locator('a[href*="/console/sandboxes"]')).toHaveCount(0);
      for (const path of ['/console/billing', '/console/settings']) {
        await page.goto(path);
        const nav = page.getByRole('navigation', { name: 'Account' });
        await expect(nav.getByRole('link')).toHaveCount(3);
        await expect(page.locator('a[href*="/console/sandboxes"]')).toHaveCount(0);
      }
    }
    for (const path of ['', '?new=1', '/11111111-1111-4111-8111-111111111111']) {
      await page.goto(`/console/sandboxes${path}`);
      await expect(page).toHaveURL(/\/console(\?.*)?$/);
    }
    console.log('HIDDEN-CHECK browser errors:', JSON.stringify(errors));
    expect(errors).toEqual([]);
  } finally {
    await cleanupUser(userId);
  }
});
