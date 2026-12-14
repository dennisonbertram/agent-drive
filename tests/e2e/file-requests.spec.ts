import { test, expect } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

test('file request link: a sender drops files, the owner reads them with the drive key', async ({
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
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-requests-e2e-'));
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
  // A fresh context: the sender has no session, cookies or account.
  const context = await browser.newContext();
  const sent: string[] = [];
  context.on('request', (request) =>
    sent.push(`${request.url()} ${JSON.stringify(request.headers())} ${request.postData() ?? ''}`),
  );
  const page = await context.newPage();
  try {
    await database.query('INSERT INTO accounts (id, name) VALUES ($1, $2)', [
      accountId,
      `requests-e2e-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO agents (id,account_id,name) VALUES ($1,$2,$3)', [
      agentId,
      accountId,
      `requests-agent-${randomUUID()}`,
    ]);
    await database.query('INSERT INTO drives (id,account_id,name) VALUES ($1,$2,$3)', [
      driveId,
      accountId,
      `requests-drive-${randomUUID()}`,
    ]);
    await database.query(
      `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
       VALUES ($1,$2,'requests-e2e',$3,$4::uuid[],ARRAY['read','write','share']::text[])`,
      [accountId, agentId, createHash('sha256').update(token).digest('hex'), [driveId]],
    );

    const created = await cli(
      ['request', 'create', '--drive', driveId, '--path', '/inbox/e2e', '--max-size', '1M'],
      environment,
    );
    expect(created.stderr).not.toContain('Error');
    expect(created.status).toBe(0);
    const link = JSON.parse(created.stdout) as { id: string; url: string };
    const publicKey = new URL(link.url).hash.slice(3);

    // Step 1: open the link.
    const response = await page.goto(link.url);
    expect(response?.headers()['referrer-policy']).toBe('no-referrer');
    expect(response?.headers()['cache-control']).toContain('no-store');
    expect(response?.headers()['x-robots-tag']).toBe('noindex');
    await expect(page.getByRole('heading', { name: 'Send files' })).toBeVisible();

    // Step 2: drop (choose) files.
    const notes = Buffer.from(`notes ${randomUUID()}\n`);
    await page.getByTestId('request-input').setInputFiles([
      { name: 'notes.txt', mimeType: 'text/plain', buffer: notes },
      { name: 'too-big.bin', mimeType: 'application/octet-stream', buffer: randomBytes(1_100_000) },
    ]);
    await expect(page.getByTestId('request-status')).toHaveText('1 of 2 files sent.', {
      timeout: 60_000,
    });
    await expect(page.getByTestId('request-list')).toContainText('larger than the 1 MB');

    // The owner reads it with the normal drive key and no extra step.
    const got = await cli(
      ['get', '/inbox/e2e/notes.txt', join(root, 'notes.txt'), '--drive', driveId],
      environment,
    );
    expect(got.status).toBe(0);
    expect((await readFile(join(root, 'notes.txt'))).equals(notes)).toBe(true);

    // Plaintext and the drive key never left; the fragment key never reached the server.
    for (const record of sent) {
      expect(record).not.toContain(notes.toString().trim());
      expect(record).not.toContain(driveKey);
      expect(record).not.toContain(`p=${publicKey}`);
    }

    const revoked = await cli(['request', 'revoke', link.id, '--drive', driveId], environment);
    expect(revoked.status).toBe(0);
    await page.reload();
    await expect(page.getByTestId('request-error-request_revoked')).toBeVisible();
  } finally {
    await context.close();
    for (const prefix of [`objects/${accountId}/`, `staging/${accountId}/`]) {
      const listed = await storage.send(
        new ListObjectsV2Command({
          Bucket: process.env.S3_BUCKET ?? 'agent-drive-local',
          Prefix: prefix,
        }),
      );
      for (const item of listed.Contents ?? [])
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
