import { test, expect } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

function cli(args: string[], environment: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveResult) => {
    const child = spawn(process.execPath, [resolve('packages/agent-drive/dist/cli.js'), ...args], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('close', (status) => resolveResult({ status, stdout, stderr }));
  });
}

async function fileDigest(path: string) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.byteLength;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

test('CLI share links download, expire, revoke, and never send fragment keys', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const database = new Pool({
    connectionString:
      process.env.DATABASE_URL ??
      'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
  });
  const storage = new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000',
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? 'agent_drive_local',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? 'agent_drive_local_secret',
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-sharing-e2e-'));
  const accountId = randomUUID();
  const agentId = randomUUID();
  const driveId = randomUUID();
  const token = `adk_${randomBytes(32).toString('base64url')}`;
  const driveKey = randomBytes(32).toString('base64url');
  const environment = {
    ...process.env,
    AGENT_DRIVE_API_URL: baseURL!,
    AGENT_DRIVE_API_KEY: token,
    AGENT_DRIVE_KEY: driveKey,
    AGENT_DRIVE_CONFIG: join(root, 'config.json'),
  };
  const requestRecords: string[] = [];
  const context = await browser.newContext();
  context.on('request', (request) => {
    requestRecords.push(
      JSON.stringify({
        url: request.url(),
        headers: request.headers(),
        postData: request.postData(),
      }),
    );
  });
  const page = await context.newPage();
  try {
    const account = await database.query('INSERT INTO accounts (id, name) VALUES ($1, $2)', [
      accountId,
      `sharing-e2e-${randomUUID()}`,
    ]);
    void account;
    await database.query('INSERT INTO agents (id,account_id,name) VALUES ($1,$2,$3)', [
      agentId,
      accountId,
      `sharing-agent-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO drives (id,account_id,name) VALUES ($1,$2,$3)', [
      driveId,
      accountId,
      `sharing-drive-${randomUUID()}`,
    ]);
    await database.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'sharing-e2e',$3,$4::uuid[],ARRAY['read','write','share']::text[])`,
      [accountId, agentId, createHash('sha256').update(token).digest('hex'), [driveId]],
    );

    const fileA = Buffer.concat([randomBytes(37), randomBytes(1024)]);
    const fileB = Buffer.concat([randomBytes(37), randomBytes(257)]);
    await writeFile(join(root, 'a.bin'), fileA, { mode: 0o600 });
    await writeFile(join(root, 'b.bin'), fileB, { mode: 0o600 });
    const uploadA = await cli(
      ['put', join(root, 'a.bin'), '/sharing/a.bin', '--drive', driveId],
      environment,
    );
    expect(uploadA.status).toBe(0);
    const uploadB = await cli(
      ['put', join(root, 'b.bin'), '/sharing/b.bin', '--drive', driveId],
      environment,
    );
    expect(uploadB.status).toBe(0);
    const createShare = async (path: string) => {
      const result = await cli(['share', path, '--drive', driveId], environment);
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout) as { id: string; url: string };
    };
    const shareA = await createShare('/sharing/a.bin');
    const fileKeyA = new URL(shareA.url).hash.slice(3);
    const shareKeys = [fileKeyA];
    const sharePageResponse = await page.goto(shareA.url);
    expect(sharePageResponse?.headers()['referrer-policy']).toBe('no-referrer');
    expect(sharePageResponse?.headers()['cache-control']).toContain('no-store');
    expect(sharePageResponse?.headers()['x-robots-tag']).toBe('noindex');
    await expect(page.getByTestId('share-page')).toBeVisible();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).click();
    expect((await readFile((await (await download).path())!)).equals(fileA)).toBe(true);

    const revoked = await cli(['share', 'revoke', shareA.id, '--drive', driveId], environment);
    expect(revoked.status).toBe(0);
    await page.getByRole('button', { name: 'Download' }).click();
    await expect(page.getByTestId('share-error-share_revoked')).toBeVisible();

    // A revoked link that lost its key still says it was revoked.
    await page.goto(`${baseURL}/s/${shareA.id}`);
    await expect(page.getByTestId('share-error-share_revoked')).toBeVisible();
    await expect(page.getByTestId('share-error-missing-key')).toHaveCount(0);
    await page.goto(`${baseURL}/s/AAAAAAAAAAAAAAAAAAAAAA`);
    await expect(page.getByTestId('share-error-not_found')).toBeVisible();
    await page.goto(`${baseURL}/s/AAAAAAAAAAAAAAAAAAAAAA#k=${fileKeyA}`);
    await expect(page.getByTestId('share-error-not_found')).toBeVisible();

    const shareExpired = await createShare('/sharing/a.bin');
    const fileKeyExpired = new URL(shareExpired.url).hash.slice(3);
    shareKeys.push(fileKeyExpired);
    await database.query(
      `UPDATE shares SET created_at = now() - interval '2 seconds',
                         expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [shareExpired.id],
    );
    await page.goto(shareExpired.url);
    await expect(page.getByTestId('share-error-share_expired')).toBeVisible();

    const shareB = await createShare('/sharing/b.bin');
    const fileKeyB = new URL(shareB.url).hash.slice(3);
    shareKeys.push(fileKeyB);
    await page.goto(`${baseURL}/s/${shareB.id}#k=${fileKeyA}`);
    await page.getByRole('button', { name: 'Download' }).click();
    await expect(page.getByTestId('share-error-decryption-failed')).toBeVisible();
    await page.evaluate((key) => {
      window.location.hash = `k=${key}`;
    }, fileKeyB);
    await expect(page.getByRole('button', { name: 'Download' })).toBeVisible();
    const downloadB = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).click();
    const downloadedPathB = await (await downloadB).path();
    expect(downloadedPathB).not.toBeNull();
    expect((await readFile(downloadedPathB!)).equals(fileB)).toBe(true);

    // Recovery: key removed from the link -> paste field -> full link works.
    const metadataRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes(`/api/shares/${shareB.id}`)) metadataRequests.push(request.url());
    });
    await page.goto(`${baseURL}/s/${shareB.id}`);
    await expect(page.getByTestId('share-error-missing-key')).toBeVisible();
    // An active keyless link reveals no name, size or download, and sent only the metadata request.
    await expect(page.getByText('b.bin')).toHaveCount(0);
    await expect(page.getByText('SIZE')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Download' })).toHaveCount(0);
    expect(metadataRequests).toHaveLength(1);
    expect(metadataRequests[0]).toContain('metadataOnly=1');
    expect(metadataRequests.join()).not.toContain(fileKeyB);
    const paste = page.getByLabel('Paste the full share link');
    // A malformed percent-escape is a validation error, not a thrown URIError.
    await paste.fill('https://example.test/s/%ZZ#k=abc');
    await page.getByRole('button', { name: 'Use link' }).click();
    await expect(page.getByText('different share')).toBeVisible();
    await paste.fill(shareA.url);
    await page.getByRole('button', { name: 'Use link' }).click();
    await expect(page.getByText('different share')).toBeVisible();
    await paste.fill(shareB.url);
    await page.getByRole('button', { name: 'Use link' }).click();
    await expect(page.getByRole('button', { name: 'Download' })).toBeVisible();
    expect(page.url()).toContain(`#k=${fileKeyB}`);
    // Pasting the full link reuses the metadata already loaded: no second audited request.
    expect(metadataRequests).toHaveLength(1);
    // A failed object download keeps the card and offers Try again.
    const s3Origin = new URL(process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000').origin;
    let aborted = false;
    await page.route(`${s3Origin}/**`, (route) => {
      if (aborted) return route.continue();
      aborted = true;
      return route.abort();
    });
    await page.getByRole('button', { name: 'Download' }).click();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    const retried = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Try again' }).click();
    expect((await readFile((await (await retried).path())!)).equals(fileB)).toBe(true);

    const origins = new Set(
      requestRecords.map((item) => new URL((JSON.parse(item) as { url: string }).url).origin),
    );
    expect(
      [...origins].every(
        (origin) =>
          origin === new URL(baseURL!).origin ||
          origin === new URL(process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000').origin,
      ),
    ).toBe(true);
    expect(shareKeys.every((key) => requestRecords.every((record) => !record.includes(key)))).toBe(
      true,
    );
    expect(requestRecords.some((record) => record.includes('#k='))).toBe(false);

    const serverLog = await readFile('test-results/web-server.log', 'utf8');
    expect(serverLog).toContain(`/s/${shareA.id}`);
    expect(serverLog).toContain(`/s/${shareExpired.id}`);
    expect(serverLog).toContain(`/s/${shareB.id}`);
    expect(shareKeys.every((key) => !serverLog.includes(key))).toBe(true);
    expect(serverLog.includes('#k=')).toBe(false);
  } finally {
    await context.close();
    for (const prefix of [`objects/${accountId}/`, `staging/${accountId}/`]) {
      let continuationToken: string | undefined;
      do {
        const result = await storage.send(
          new ListObjectsV2Command({
            Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const item of result.Contents ?? [])
          if (item.Key)
            await storage.send(
              new DeleteObjectCommand({
                Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
                Key: item.Key,
              }),
            );
        continuationToken = result.NextContinuationToken;
      } while (continuationToken);
    }
    await database.query('DELETE FROM audit_events WHERE account_id=$1', [accountId]);
    await database.query('DELETE FROM file_events WHERE drive_id=$1', [driveId]);
    await database.query('DELETE FROM versions WHERE drive_id=$1', [driveId]);
    await database.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    storage.destroy();
    await database.end();
    await rm(root, { recursive: true, force: true });
  }
});

test('share page: file card, progress, saved state, wrong-key copy, way out of errors', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
  });
  const database = new Pool({
    connectionString:
      process.env.DATABASE_URL ??
      'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
  });
  const storage = new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000',
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? 'agent_drive_local',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? 'agent_drive_local_secret',
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-share-card-e2e-'));
  const accountId = randomUUID();
  const agentId = randomUUID();
  const driveId = randomUUID();
  const token = `adk_${randomBytes(32).toString('base64url')}`;
  const environment = {
    ...process.env,
    AGENT_DRIVE_API_URL: baseURL!,
    AGENT_DRIVE_API_KEY: token,
    AGENT_DRIVE_KEY: randomBytes(32).toString('base64url'),
    AGENT_DRIVE_CONFIG: join(root, 'config.json'),
  };
  try {
    await database.query('INSERT INTO accounts (id, name) VALUES ($1, $2)', [
      accountId,
      `share-card-e2e-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO agents (id,account_id,name) VALUES ($1,$2,$3)', [
      agentId,
      accountId,
      `share-card-agent-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO drives (id,account_id,name) VALUES ($1,$2,$3)', [
      driveId,
      accountId,
      `share-card-drive-${randomUUID()}`,
    ]);
    await database.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'share-card-e2e',$3,$4::uuid[],ARRAY['read','write','share']::text[])`,
      [accountId, agentId, createHash('sha256').update(token).digest('hex'), [driveId]],
    );
    // Plaintext 1,994,990 B reads 1.99 MB; its ciphertext (+57 B = 1,995,047) would read 2 MB.
    const big = randomBytes(1_994_990);
    const hostile = '<img src=x onerror=__pwned=1>.txt';
    const small = randomBytes(300);
    await writeFile(join(root, 'report.txt'), big, { mode: 0o600 });
    await writeFile(join(root, 'other.bin'), small, { mode: 0o600 });
    for (const [file, path] of [
      ['report.txt', `/card/${hostile}`],
      ['other.bin', '/card/other.bin'],
    ] as const) {
      const put = await cli(['put', join(root, file), path, '--drive', driveId], environment);
      expect(put.status).toBe(0);
    }
    const createShare = async (path: string) => {
      const result = await cli(['share', path, '--drive', driveId], environment);
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout) as { id: string; url: string };
    };
    const shareBig = await createShare(`/card/${hostile}`);
    const shareOther = await createShare('/card/other.bin');

    // 5. Loading and ready cards have the same height (hold the metadata request).
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolveHeld) => (release = resolveHeld));
    await page.route('**/api/shares/*?metadataOnly=1', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(shareBig.url);
    await expect(page.getByRole('heading', { name: 'Opening link…' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download' })).toBeDisabled();
    const card = page.locator('.share-card');
    const loadingHeight = (await card.boundingBox())!.height;
    release();
    // 1. Ready: icon, name (as text, never markup) and the real (decrypted) size.
    await expect(page.getByRole('heading', { name: hostile })).toBeVisible();
    await expect(page.locator('.share-label img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    );
    await expect(page.locator('.share-label svg')).toBeVisible();
    await expect(page.locator('.share-details')).toContainText('SIZE');
    await expect(page.locator('.share-details')).toContainText('1.99 MB');
    await expect(page.locator('.share-details')).not.toContainText('2 MB');
    await expect(page.locator('.share-details')).not.toContainText('encrypted');
    expect(Math.abs((await card.boundingBox())!.height - loadingHeight)).toBeLessThanOrEqual(2);
    await page.unroute('**/api/shares/*?metadataOnly=1');

    // 2. Slow object download: progress label, then the saved line; bytes equal the source.
    const s3Origin = new URL(process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000').origin;
    // Deliver the object in four parts, 400 ms apart, and record every button label.
    await page.evaluate((origin) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        if (!String(input).startsWith(origin)) return original(input, init);
        const whole = new Uint8Array(await response.arrayBuffer());
        const step = Math.ceil(whole.length / 4);
        let offset = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (offset >= whole.length) return controller.close();
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
            controller.enqueue(whole.slice(offset, offset + step));
            offset += step;
          },
        });
        return new Response(body, { status: response.status });
      };
      const labels: string[] = [];
      (window as unknown as { __labels: string[] }).__labels = labels;
      new MutationObserver(() => {
        const text = document.querySelector('.share-download')?.textContent ?? '';
        if (labels.at(-1) !== text) labels.push(text);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    }, s3Origin);
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).click();
    await expect(page.getByRole('button', { name: /^Downloading [1-9]\d*%$/u })).toBeVisible();
    const downloadedFile = await downloaded;
    expect(await downloadedFile.failure()).toBeNull();
    expect((await readFile((await downloadedFile.path())!)).equals(big)).toBe(true);
    await expect(page.getByRole('status')).toHaveText(
      `Download started: ${hostile}. Check your downloads.`,
    );
    const labels = await page.evaluate(
      () => (window as unknown as { __labels: string[] }).__labels,
    );
    expect(labels.some((label) => /^Downloading \d+%$/u.test(label))).toBe(true);
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();

    const scratchCount = () =>
      page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        let count = 0;
        for await (const [name] of root.entries()) {
          if (name.startsWith('agent-drive-download-')) count += 1;
        }
        return count;
      });
    // The 1.99 MiB file is below the 32 MiB Blob cutoff and leaves no OPFS scratch file.
    expect(await scratchCount()).toBe(0);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();

    // 3. Wrong key: new heading and body, paste field has a placeholder.
    const keyBig = new URL(shareBig.url).hash;
    await page.goto(`${baseURL}/s/${shareOther.id}${keyBig}`);
    await page.getByRole('button', { name: 'Download' }).click();
    await expect(
      page.getByRole('heading', { name: "This link's key doesn't match this file" }),
    ).toBeVisible();
    await expect(page.getByTestId('share-error')).toContainText('Ask the sender to copy the link');
    const paste = page.getByLabel('Paste the full share link');
    await expect(paste).toHaveAttribute('placeholder', 'https://…/s/…#k=…');
    const inputBox = (await paste.boundingBox())!;
    const buttonBox = (await page.getByRole('button', { name: 'Use link' }).boundingBox())!;
    expect(inputBox.height).toBe(buttonBox.height);
    await expect(page.getByText('Your browser decrypts')).toHaveCount(0);

    // 4. Revoked: a way out, no encryption footer.
    const revoke = await cli(['share', 'revoke', shareOther.id, '--drive', driveId], environment);
    expect(revoke.status).toBe(0);
    await page.goto(shareOther.url);
    await expect(page.getByTestId('share-error-share_revoked')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to Agent Drive' })).toHaveAttribute(
      'href',
      '/',
    );
    await expect(page.getByText('Your browser decrypts')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('other.bin');

    // Expired cards also carry no file name.
    await database.query(
      `UPDATE shares SET created_at = now() - interval '2 seconds',
                         expires_at = now() - interval '1 second' WHERE id = $1`,
      [shareBig.id],
    );
    await page.goto(shareBig.url);
    await expect(page.getByTestId('share-error-share_expired')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('.txt');
  } finally {
    for (const prefix of [`objects/${accountId}/`, `staging/${accountId}/`]) {
      const result = await storage.send(
        new ListObjectsV2Command({
          Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
          Prefix: prefix,
        }),
      );
      for (const item of result.Contents ?? [])
        if (item.Key)
          await storage.send(
            new DeleteObjectCommand({
              Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
              Key: item.Key,
            }),
          );
    }
    await database.query('DELETE FROM audit_events WHERE account_id=$1', [accountId]);
    await database.query('DELETE FROM file_events WHERE drive_id=$1', [driveId]);
    await database.query('DELETE FROM versions WHERE drive_id=$1', [driveId]);
    await database.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    storage.destroy();
    await database.end();
    await rm(root, { recursive: true, force: true });
  }
});

test('share page: streams and verifies a 34 MiB download through OPFS', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const database = new Pool({
    connectionString:
      process.env.DATABASE_URL ??
      'postgresql://agent_drive:agent_drive_local_only@127.0.0.1:5432/agent_drive',
  });
  const storage = new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000',
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? 'agent_drive_local',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? 'agent_drive_local_secret',
    },
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
  });
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-share-34m-e2e-'));
  const accountId = randomUUID();
  const agentId = randomUUID();
  const driveId = randomUUID();
  const token = `adk_${randomBytes(32).toString('base64url')}`;
  const environment = {
    ...process.env,
    AGENT_DRIVE_API_URL: baseURL!,
    AGENT_DRIVE_API_KEY: token,
    AGENT_DRIVE_KEY: randomBytes(32).toString('base64url'),
    AGENT_DRIVE_CONFIG: join(root, 'config.json'),
  };
  const mark = (label: string, started: number) =>
    console.log(`[share-34m] ${label}: ${Date.now() - started}ms`);
  try {
    await database.query('INSERT INTO accounts (id, name) VALUES ($1, $2)', [
      accountId,
      `share-34m-e2e-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO agents (id,account_id,name) VALUES ($1,$2,$3)', [
      agentId,
      accountId,
      `share-34m-agent-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO drives (id,account_id,name) VALUES ($1,$2,$3)', [
      driveId,
      accountId,
      `share-34m-drive-${randomUUID()}`,
    ]);
    await database.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'share-34m-e2e',$3,$4::uuid[],ARRAY['read','write','share']::text[])`,
      [accountId, agentId, createHash('sha256').update(token).digest('hex'), [driveId]],
    );

    const source = Buffer.alloc(34 * 1024 * 1024);
    for (let index = 0; index < source.length; index += 1) source[index] = index % 251;
    const sourcePath = join(root, '34m.bin');
    await writeFile(sourcePath, source, { mode: 0o600 });
    const uploadStarted = Date.now();
    const upload = await cli(
      ['put', sourcePath, '/large/34m.bin', '--drive', driveId],
      environment,
    );
    expect(upload.status).toBe(0);
    mark('upload', uploadStarted);
    const shareResult = await cli(['share', '/large/34m.bin', '--drive', driveId], environment);
    expect(shareResult.status).toBe(0);
    const share = JSON.parse(shareResult.stdout) as { id: string; url: string };
    const s3Origin = new URL(process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000').origin;
    const scratchCount = () =>
      page.evaluate(async () => {
        const directory = await navigator.storage.getDirectory();
        let count = 0;
        for await (const [name] of directory.entries())
          if (name.startsWith('agent-drive-download-')) count += 1;
        return count;
      });
    await page.goto(share.url);
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();

    // The held route is bounded and awaited after cancel, so teardown cannot retain a handler.
    let resolveRequest!: () => void;
    let resolveRoute!: () => void;
    const requestSeen = new Promise<void>((resolve) => (resolveRequest = resolve));
    const routeFinished = new Promise<void>((resolve) => (resolveRoute = resolve));
    let routeStarted = false;
    let releaseRoute = () => {};
    await page.route(`${s3Origin}/**`, async (route) => {
      routeStarted = true;
      resolveRequest();
      try {
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 10_000);
          releaseRoute = () => {
            clearTimeout(timeout);
            resolve();
          };
        });
        await route.abort().catch(() => undefined);
      } finally {
        resolveRoute();
      }
    });
    let downloads = 0;
    page.on('download', () => (downloads += 1));
    const cancelStarted = Date.now();
    try {
      await page.getByRole('button', { name: 'Download', exact: true }).click();
      await requestSeen;
      await page.getByRole('button', { name: 'Cancel download' }).click();
      releaseRoute();
      await expect.poll(scratchCount).toBe(0);
      await routeFinished;
      await expect(page.getByTestId('share-error-download-canceled')).toBeVisible();
      await expect(page.getByTestId('share-error')).toContainText('No file was saved');
      await expect(page.getByTestId('share-error-decryption-failed')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Download again' })).toBeVisible();
    } finally {
      releaseRoute();
      if (routeStarted) await routeFinished;
      await page.unroute(`${s3Origin}/**`);
    }
    expect(downloads).toBe(0);
    mark('cancel and scratch cleanup', cancelStarted);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();

    // Corrupt the last authenticated frame only after the response is fully available.
    // Decryption must fail before a browser download starts and remove staged plaintext.
    await page.evaluate((origin) => {
      const original = window.fetch.bind(window);
      (window as unknown as { __originalFetch: typeof fetch }).__originalFetch = original;
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        if (!String(input).startsWith(origin)) return response;
        const ciphertext = new Uint8Array(await response.arrayBuffer());
        ciphertext[ciphertext.length - 1] = (ciphertext.at(-1) ?? 0) ^ 1;
        return new Response(ciphertext, { status: response.status });
      };
    }, s3Origin);
    const corruptionStarted = Date.now();
    await page.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(page.getByTestId('share-error-decryption-failed')).toBeVisible();
    await expect.poll(scratchCount).toBe(0);
    expect(downloads).toBe(0);
    mark('corrupt-frame rejection', corruptionStarted);
    await page.evaluate(() => {
      const windowWithFetch = window as unknown as { __originalFetch?: typeof fetch };
      if (windowWithFetch.__originalFetch) window.fetch = windowWithFetch.__originalFetch;
      delete windowWithFetch.__originalFetch;
    });
    await page.reload();
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();

    const downloadStarted = Date.now();
    const downloadPromise = page.waitForEvent('download', { timeout: 90_000 });
    await page.getByRole('button', { name: 'Download', exact: true }).click();
    const download = await downloadPromise;
    const downloadedPath = await download.path();
    expect(downloadedPath).not.toBeNull();
    expect(await download.failure()).toBeNull();
    expect(await fileDigest(downloadedPath!)).toEqual({
      size: source.length,
      sha256: createHash('sha256').update(source).digest('hex'),
    });
    expect(await scratchCount()).toBe(1);
    mark('34 MiB browser download and SHA-256', downloadStarted);

    // A later share visit removes only files with our scratch prefix after the download settles.
    await page.evaluate(async () => {
      const directory = await navigator.storage.getDirectory();
      const stale = await directory.getFileHandle('agent-drive-download-1-stale.tmp', {
        create: true,
      });
      const writer = await stale.createWritable();
      await writer.write(new Uint8Array([1, 2, 3]));
      await writer.close();
      localStorage.setItem('agent-drive-download-scratch', '1');
    });
    await page.reload();
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
    await expect.poll(scratchCount).toBe(0);
    expect(
      await page.evaluate(async () => {
        const directory = await navigator.storage.getDirectory();
        let found = false;
        for await (const [name] of directory.entries())
          if (name === 'agent-drive-download-1-stale.tmp') found = true;
        return found;
      }),
    ).toBe(false);
  } finally {
    await context.close();
    for (const prefix of [`objects/${accountId}/`, `staging/${accountId}/`]) {
      let continuationToken: string | undefined;
      do {
        const result = await storage.send(
          new ListObjectsV2Command({
            Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const item of result.Contents ?? [])
          if (item.Key)
            await storage.send(
              new DeleteObjectCommand({
                Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
                Key: item.Key,
              }),
            );
        continuationToken = result.NextContinuationToken;
      } while (continuationToken);
    }
    await database.query('DELETE FROM audit_events WHERE account_id=$1', [accountId]);
    await database.query('DELETE FROM file_events WHERE drive_id=$1', [driveId]);
    await database.query('DELETE FROM versions WHERE drive_id=$1', [driveId]);
    await database.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    storage.destroy();
    await database.end();
    await rm(root, { recursive: true, force: true });
  }
});
