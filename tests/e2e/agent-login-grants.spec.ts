import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { S3Client, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';

type Result = { status: number | null; stdout: string; stderr: string };

function cliEnv(baseURL: string, root: string, name: string, machine: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AGENT_DRIVE_API_KEY;
  delete env.AGENT_DRIVE_KEY;
  return {
    ...env,
    AGENT_DRIVE_API_URL: `${baseURL}/api`,
    AGENT_DRIVE_CONFIG: join(root, `${name}.json`),
    AGENT_DRIVE_MACHINE: machine,
    CI: '1',
  };
}

function proxyApiEnv(env: NodeJS.ProcessEnv, proxyUrl: string, apiKey: string): NodeJS.ProcessEnv {
  return {
    ...env,
    AGENT_DRIVE_API_URL: `${proxyUrl}/api`,
    // Explicit test credentials let the CLI use this same-service capture proxy without
    // weakening the origin binding applied to credentials saved for the base API URL.
    AGENT_DRIVE_API_KEY: apiKey,
  };
}

function proxyCliEnv(
  env: NodeJS.ProcessEnv,
  proxyUrl: string,
  apiKey: string,
  driveKey: string,
): NodeJS.ProcessEnv {
  return { ...proxyApiEnv(env, proxyUrl, apiKey), AGENT_DRIVE_KEY: driveKey };
}

/**
 * A loopback HTTP proxy that records every request (method, path, body) and forwards it to
 * `target`. Point a CLI at `url` with AGENT_DRIVE_API_URL to assert what it sends. Shared by
 * the specs that check secrets never leave the machine.
 */
async function startCaptureProxy(target: string) {
  const requests: { method: string; path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        requests.push({ method: req.method!, path: req.url!, body: body.toString('utf8') });
        const headers = { ...req.headers } as Record<string, string>;
        delete headers.host;
        delete headers['content-length'];
        try {
          const upstream = await fetch(`${target}${req.url}`, {
            method: req.method!,
            headers,
            ...(body.length ? { body } : {}),
            redirect: 'manual',
          });
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          });
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch {
          res.writeHead(502).end();
        }
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

function cli(args: string[], env: NodeJS.ProcessEnv): Promise<Result> {
  return startCli(args, env).done;
}

function startCli(args: string[], env: NodeJS.ProcessEnv) {
  const child: ChildProcess = spawn(
    process.execPath,
    [resolve('packages/agent-drive/dist/cli.js'), ...args],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const out = { stdout: '', stderr: '' };
  const waiters: (() => void)[] = [];
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    out.stdout += chunk;
    waiters.splice(0).forEach((wake) => wake());
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    out.stderr += chunk;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  const done = new Promise<Result>((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveResult({ status, ...out });
    });
  });
  // Resolves with the match once stdout contains the pattern.
  async function waitFor(pattern: RegExp): Promise<RegExpMatchArray> {
    for (;;) {
      const match = out.stdout.match(pattern);
      if (match) return match;
      await new Promise<void>((wake) => {
        waiters.push(wake);
        setTimeout(wake, 500);
      });
    }
  }
  return { child, done, waitFor, out };
}

async function startLogin(env: NodeJS.ProcessEnv, name: string) {
  const login = startCli(['login', '--name', name, '--no-browser'], env);
  const [, link] = await login.waitFor(/Open this link to approve: (\S+)/);
  const [, code] = await login.waitFor(/matches: ([A-Z]{4}-[A-Z]{4})/);
  const [, verify] = await login.waitFor(/Verification code: ([0-9a-f ]+)/);
  // The server builds the link from its public origin; open it on the test server.
  const url = new URL(link!);
  return { login, code: code!, verify: verify!.trim(), path: `${url.pathname}${url.search}` };
}

async function signIn(context: BrowserContext, userId: string) {
  const response = await context.request.post('/api/test-session', {
    headers: { Authorization: `Bearer ${process.env.AGENT_DRIVE_TEST_AUTH_SECRET}` },
    data: { userId },
  });
  expect(response.status()).toBe(200);
}

async function openDetails(page: Page) {
  const details = page.locator('.connect-details');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
}

async function chooseExistingDrive(page: Page) {
  await openDetails(page);
  await page.getByRole('button', { name: /Use one of my drives instead/ }).click();
}

test.describe('agent device login: grants and UI', () => {
  const userIds: string[] = [];
  let root: string;
  let database: Pool;

  test.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agent-drive-login-'));
    database = new Pool({ connectionString: process.env.DATABASE_URL });
  });

  test.afterEach(async () => {
    const storage = new S3Client({
      endpoint: process.env.S3_ENDPOINT!,
      region: process.env.S3_REGION!,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
      },
    });
    for (const userId of userIds.splice(0)) {
      const accounts = await database.query<{ id: string }>(
        'SELECT id FROM accounts WHERE external_clerk_user_id=$1',
        [userId],
      );
      for (const { id } of accounts.rows) {
        for (const prefix of [`objects/${id}/`, `staging/${id}/`]) {
          let continuation: string | undefined;
          do {
            const objects = await storage.send(
              new ListObjectsV2Command({
                Bucket: process.env.S3_BUCKET,
                Prefix: prefix,
                ContinuationToken: continuation,
              }),
            );
            for (const object of objects.Contents ?? [])
              await storage.send(
                new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: object.Key }),
              );
            continuation = objects.NextContinuationToken;
          } while (continuation);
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
        await database.query('DELETE FROM device_authorizations WHERE account_id=$1', [id]);
        await database.query('DELETE FROM accounts WHERE id=$1', [id]);
      }
    }
    storage.destroy();
    await database.end();
    await rm(root, { recursive: true, force: true });
  });

  async function newUser(context: BrowserContext) {
    const userId = `e2e_${randomUUID().replaceAll('-', '')}`;
    userIds.push(userId);
    await signIn(context, userId);
    return userId;
  }

  async function approve(
    page: Page,
    path: string,
    name: string,
    code: string,
    verify: string,
    delegate = false,
  ) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: `Connect ${name}?` })).toBeVisible();
    await expect(page.locator('.connect-code')).toHaveText(code);
    // One click: no drive or key choices; one unchecked box for the delegate permission.
    await expect(page.locator('select, input[type="password"]')).toHaveCount(0);
    await expect(page.locator('input[type="checkbox"]')).toHaveCount(1);
    await expect(page.locator('input[type="checkbox"]')).not.toBeChecked();
    // The human types the code printed by the agent's own terminal.
    await page.locator('#connect-verify').fill(verify);
    if (delegate) {
      await openDetails(page);
      await page.getByLabel('Let this agent add other agents to its drives').check();
      await expect(page.locator('.connect-summary')).toContainText('can add other agents');
    }
    await page.getByRole('button', { name: 'Approve agent' }).click();
    await expect(page.getByRole('status')).toContainText('Approval saved');
  }

  // Records every request (method, URL, all headers including Cookie, body) and every response's
  // headers (including Set-Cookie) of a browser context, plus snapshots of its cookies,
  // localStorage, sessionStorage and IndexedDB values, so tests can prove secrets never left it.
  function recordContext(context: BrowserContext) {
    const seen: Promise<string>[] = [];
    context.on('request', (r) => {
      const line = `${r.method()} ${r.url()}\n${r.postData() ?? ''}`;
      seen.push(
        r
          .allHeaders()
          .then((headers) => `${line}\n${JSON.stringify(headers)}`)
          .catch(() => line),
      );
    });
    context.on('response', (r) => {
      seen.push(
        r
          .allHeaders()
          .then((headers) => `${r.url()}\n${JSON.stringify(headers)}`)
          .catch(() => r.url()),
      );
    });
    const snapshots: string[] = [];
    async function sample(page: Page) {
      snapshots.push(
        await page.evaluate(async () => {
          const stores: unknown[] = [];
          for (const info of await indexedDB.databases()) {
            if (!info.name) continue;
            const db = await new Promise<IDBDatabase>((done, fail) => {
              const open = indexedDB.open(info.name!);
              open.onsuccess = () => done(open.result);
              open.onerror = () => fail(open.error);
            });
            for (const name of Array.from(db.objectStoreNames)) {
              const values = await new Promise<unknown[]>((done, fail) => {
                const all = db.transaction(name).objectStore(name).getAll();
                all.onsuccess = () => done(all.result);
                all.onerror = () => fail(all.error);
              });
              stores.push({ db: info.name, name, values });
            }
            db.close();
          }
          return JSON.stringify([
            { ...localStorage },
            { ...sessionStorage },
            document.cookie,
            stores,
          ]);
        }),
        JSON.stringify(await context.cookies()),
      );
    }
    async function assertNone(secrets: string[]) {
      const texts = [...(await Promise.all(seen)), ...snapshots];
      expect(seen.length).toBeGreaterThan(0);
      expect(snapshots.length).toBeGreaterThan(0);
      for (const secret of secrets) for (const text of texts) expect(text).not.toContain(secret);
    }
    return { sample, assertNone };
  }

  type Config = {
    apiKey: string;
    driveKeys: Record<string, string>;
    driveKeyOrigins?: Record<string, string>;
    driveKeySources?: Record<string, string>;
  };
  const readConfig = async (env: NodeJS.ProcessEnv) =>
    JSON.parse(await readFile(env.AGENT_DRIVE_CONFIG!, 'utf8')) as Config;

  test('grant: the first agent seals the key for a second login and the human approves the offer it saw', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    await newUser(context);
    const envA = cliEnv(baseURL!, root, 'granter', `m-${randomBytes(3).toString('hex')}`);
    // Unique per run: the offers query below counts rows by agent name in a shared database.
    const granter = `granter-${Date.now().toString(36)}`;
    const a = await startLogin(envA, granter);
    await approve(page, a.path, granter, a.code, a.verify, true);
    expect((await a.login.done).status).toBe(0);
    const configA = await readConfig(envA);
    const [driveId, driveKey] = Object.entries(configA.driveKeys)[0]!;
    expect(configA.driveKeyOrigins?.[driveId]).toBe(new URL(baseURL!).origin);
    const secret = `FIRST-${randomUUID()}`;
    const local = join(root, 'x.txt');
    await writeFile(local, secret);
    expect((await cli(['put', local, '/notes/x', '--drive', driveId], envA)).status).toBe(0);

    const envB = cliEnv(baseURL!, root, 'grantee', 'm-grantee');
    const b = await startLogin(envB, 'grantee-bot');
    const proxy = await startCaptureProxy(baseURL!);
    const grantArgs = ['grant', b.code, '--write-path', '/inbox/b', '--verify', b.verify];
    const refused = await cli(grantArgs, {
      ...envA,
      AGENT_DRIVE_API_URL: `${proxy.url}/api`,
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('API configuration is missing');
    expect(proxy.requests).toHaveLength(0);
    const missingDriveKey = await cli(grantArgs, proxyApiEnv(envA, proxy.url, configA.apiKey!));
    expect(missingDriveKey.status).not.toBe(0);
    expect(missingDriveKey.stderr).toContain('this machine holds no single default drive key');
    expect(proxy.requests).toHaveLength(0);

    // `grant` only seals saved keys. Bind a cloned synthetic fixture to the proxy origin rather
    // than changing the issuer's config or teaching grant to accept an unbound env key.
    const proxyApiUrl = `${proxy.url}/api`;
    const proxyConfigPath = join(root, 'granter-proxy.json');
    await writeFile(
      proxyConfigPath,
      JSON.stringify({
        ...configA,
        apiUrl: proxyApiUrl,
        driveKeyOrigins: {
          ...(configA.driveKeyOrigins ?? {}),
          [driveId]: new URL(proxyApiUrl).origin,
        },
      }),
      { mode: 0o600 },
    );
    const proxyEnv = {
      ...proxyApiEnv(envA, proxy.url, configA.apiKey!),
      AGENT_DRIVE_CONFIG: proxyConfigPath,
    };

    const granted = await cli(grantArgs, proxyEnv);
    await proxy.close();
    expect(granted.status, granted.stderr).toBe(0);
    expect(await readConfig(envA)).toEqual(configA);
    expect(granted.stdout).toContain('Request from grantee-bot on m-grantee');
    expect(granted.stdout).toContain(
      `Offered drive ${driveId} to grantee-bot (read write; writes under /inbox/b)`,
    );
    expect(granted.stdout).toContain(`/connect?code=${b.code}`);

    // The human sees who offered what, and approves once.
    await page.goto(b.path);
    await expect(page.locator('.connect-summary')).toContainText(
      `writes only in /inbox/b · offered by ${granter}`,
    );
    await openDetails(page);
    await expect(page.locator('.connect-details .connect-facts')).toContainText('Offered by');
    await expect(page.locator('.connect-details .connect-facts')).toContainText(granter);
    await expect(page.locator('.connect-details .connect-facts')).toContainText('/inbox/b');
    await expect(page.getByRole('button', { name: /Use one of my drives instead/ })).toHaveCount(0);
    await mkdir('test-results/spec-connect-share', { recursive: true });
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({
        path: `test-results/spec-connect-share/offer-${width}.png`,
        fullPage: true,
      });
    }
    await page.locator('#connect-verify').fill(b.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    await expect(page.getByRole('status')).toContainText('Approval saved');
    const resultB = await b.login.done;
    expect(resultB.status, resultB.stderr).toBe(0);

    const out = join(root, 'x.out');
    const got = await cli(['get', '/notes/x', '--drive', driveId, '--output', out], envB);
    expect(got.status, got.stderr).toBe(0);
    expect(await readFile(out, 'utf8')).toBe(secret);
    const denied = await cli(['put', local, '/notes/y', '--drive', driveId], envB);
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toContain('/inbox/b');
    expect((await cli(['put', local, '/inbox/b/x', '--drive', driveId], envB)).status).toBe(0);
    expect(await cli(['whoami'], envB)).toMatchObject({ status: 0 });

    // The drive key and the granter's token never left the machine, appeared in output, or reached the DB.
    const grantPost = proxy.requests.find((r) => r.path.endsWith('/grant'))!;
    expect(grantPost.body).toContain('sealedDriveKey');
    for (const text of [
      ...proxy.requests.map((r) => r.body),
      granted.stdout,
      granted.stderr,
      resultB.stdout,
      resultB.stderr,
    ]) {
      expect(text).not.toContain(driveKey);
      expect(text).not.toContain(configA.apiKey);
    }
    const stored = await database.query<{ row: string }>(
      'SELECT o.sealed_key::text || o.scopes::text AS row FROM device_offers o JOIN agents g ON g.id = o.offered_by_agent_id WHERE g.name = $1',
      [granter],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]!.row).not.toContain(driveKey);
    const configB = await readConfig(envB);
    expect(configB.driveKeys[driveId]).toBe(driveKey);
    expect(configB.driveKeySources?.[driveId]).toBe('grant');
    expect(resultB.stdout + resultB.stderr).not.toContain(configB.apiKey);

    // The granted key already exists off this machine, so check passes without a local export.
    const grantedCheck = await cli(['check'], envB);
    expect(grantedCheck.status, grantedCheck.stderr).toBe(0);
    expect(grantedCheck.stderr).toContain(
      `The key for drive ${driveId} came from the approval (another agent or the browser sent it). Keep that copy; it is this key's backup.`,
    );
  });

  test('grant: a page loaded before the offer gets a 409 notice, reloads, and approves the offer', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    await newUser(context);
    const envA = cliEnv(baseURL!, root, 'granter2', `m-${randomBytes(3).toString('hex')}`);
    const a = await startLogin(envA, 'granter2-bot');
    await approve(page, a.path, 'granter2-bot', a.code, a.verify, true);
    expect((await a.login.done).status).toBe(0);
    const [driveId] = Object.keys((await readConfig(envA)).driveKeys);

    const envB = cliEnv(baseURL!, root, 'grantee2', 'm-grantee2');
    const b = await startLogin(envB, 'grantee2-bot');
    await page.goto(b.path);
    await expect(
      page.getByText(/Approving creates a new, empty drive for this agent\./),
    ).toBeVisible();
    const granted = await cli(['grant', b.code, '--read-only', '--verify', b.verify], envA);
    expect(granted.status, granted.stderr).toBe(0);
    await page.locator('#connect-verify').fill(b.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    await expect(page.getByText('The request changed; review it again.')).toBeVisible();
    await expect(page.locator('.connect-summary')).toHaveText(
      / · read only · offered by granter2-bot$/,
    );
    await openDetails(page);
    await expect(page.locator('.connect-details .connect-facts')).toContainText('granter2-bot');
    await expect(page.locator('.connect-details .connect-facts')).toContainText('No writes');
    await page.locator('#connect-verify').fill(b.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    await expect(page.getByRole('status')).toContainText('Approval saved');
    const receipt = page.getByRole('status').locator('p');
    await expect(receipt).toContainText('You approved grantee2-bot to read the drive');
    await expect(receipt).toContainText(
      'Return to your agent to finish setup and confirm it is ready.',
    );
    const resultB = await b.login.done;
    expect(resultB.status, resultB.stderr).toBe(0);
    const who = JSON.parse((await cli(['whoami'], envB)).stdout) as {
      scopes: string[];
      driveIds: string[];
    };
    expect(who.scopes).toEqual(['read']);
    expect(who.driveIds).toEqual([driveId]);
  });

  test('Deny refuses the request and ends the agent wait without a verification code', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await newUser(context);
    const env = cliEnv(baseURL!, root, 'denied', 'deny-box');
    const { login, path } = await startLogin(env, 'denied-bot');
    await page.goto(path);
    await expect(page.getByRole('heading', { name: 'Connect denied-bot?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve agent' })).toBeVisible();
    // No verification code typed: refusing is always safe, so it never needs one.
    await expect(page.locator('#connect-verify')).toHaveValue('');
    await page.getByRole('button', { name: 'Deny' }).click();
    const status = page.getByRole('status');
    await expect(status).toContainText('Request denied');
    await expect(status).toContainText('The agent got no access. You can close this page.');
    const result = await login.done;
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('The request was denied in the browser');
    expect(result.stderr).toContain('No access was granted');
    await expect(readFile(env.AGENT_DRIVE_CONFIG!)).rejects.toThrow();
  });

  test('Deny on a request that is no longer pending does not claim the agent got no access', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await newUser(context);
    const env = cliEnv(baseURL!, root, 'deny-gone', 'deny-gone-box');
    const { login, code, path } = await startLogin(env, 'deny-gone-bot');
    await page.goto(path);
    await expect(page.getByRole('heading', { name: 'Connect deny-gone-bot?' })).toBeVisible();
    // The request expires (or is decided elsewhere) while the page is open.
    await database.query(
      "UPDATE device_authorizations SET expires_at = now() - interval '1 second' WHERE user_code = $1",
      [code],
    );
    await page.getByRole('button', { name: 'Deny' }).click();
    await expect(page.locator('.banner.error')).toContainText(
      'This request is no longer pending, so it may already have been approved or expired. Check Agents in the console.',
    );
    await expect(page.getByText('The agent got no access')).toHaveCount(0);
    login.child.kill();
  });

  test('an agent that holds a drive key but has no API key is connected to that drive, not a new one', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    await newUser(context);
    const envA = cliEnv(baseURL!, root, 'held-a', 'm-held-a');
    const first = await startLogin(envA, 'held-a-bot');
    await approve(page, first.path, 'held-a-bot', first.code, first.verify);
    expect((await first.login.done).status).toBe(0);
    const [driveId, driveKey] = Object.entries((await readConfig(envA)).driveKeys)[0]!;

    // A fresh machine that restored only the drive key (a recovery file): no API key to prove it.
    const envB = cliEnv(baseURL!, root, 'held-b', 'm-held-b');
    const recoveryFile = join(root, 'held-recovery.key.json');
    await writeFile(
      recoveryFile,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId, key: driveKey }),
      { mode: 0o600 },
    );
    const imported = await cli(['credentials', 'import', '--from', recoveryFile], envB);
    expect(imported.status, imported.stderr).toBe(0);
    const second = await startLogin(envB, 'held-b-bot');
    await page.goto(second.path);
    await expect(
      page.getByText(
        "This agent says it has the key for your drive held-a-bot. Approve only if you gave it that drive's recovery file or key.",
      ),
    ).toBeVisible();
    await expect(page.getByText(/Approving creates a new, empty drive/)).toHaveCount(0);
    const approveRequest = page.waitForRequest(
      (r) => r.method() === 'POST' && /\/api\/console\/device\/[^/]+\/approve$/.test(r.url()),
    );
    await page.locator('#connect-verify').fill(second.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    const sent = JSON.parse((await approveRequest).postData() ?? '{}') as Record<string, unknown>;
    expect(sent.driveIds).toEqual([driveId]);
    expect(sent).not.toHaveProperty('sealedDriveKeys');
    await expect(page.getByRole('status')).toContainText('Approval saved');
    await expect(page.getByRole('status')).toContainText('held-a-bot');

    const result = await second.login.done;
    expect(result.status, result.stderr).toBe(0);
    const configB = await readConfig(envB);
    expect(Object.keys(configB.driveKeys)).toEqual([driveId]);
    expect(configB.driveKeys[driveId]).toBe(driveKey);
    const count = await database.query<{ n: string }>(
      'SELECT count(*) AS n FROM drives WHERE account_id = (SELECT account_id FROM drives WHERE id=$1)',
      [driveId],
    );
    expect(Number(count.rows[0]!.n)).toBe(1);
  });

  // A second Mac: the account vault already holds the drive key, so approving needs no paste.
  test('use my drive: a new login gets an existing drive from the account vault, and no plaintext key leaves the browser', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    test.setTimeout(300_000);
    const userId = await newUser(context);
    const envA = cliEnv(baseURL!, root, 'vault-a', 'm-vault-a');
    const first = await startLogin(envA, 'vault-a-bot');
    await approve(page, first.path, 'vault-a-bot', first.code, first.verify);
    expect((await first.login.done).status).toBe(0);
    const [driveId, driveKey] = Object.entries((await readConfig(envA)).driveKeys)[0]!;
    const secret = `VAULT-${randomUUID()}`;
    const local = join(root, 'v.txt');
    await writeFile(local, secret);
    expect((await cli(['put', local, '/note.txt', '--drive', driveId], envA)).status).toBe(0);

    // Passphrase unlock, set up in the console with the drive's recovery file; "Keep this
    // browser unlocked" (the default) leaves this browser unlocked.
    await page.goto(`/console?drive=${driveId}`);
    await page.getByTitle('Preview note.txt', { exact: true }).click();
    await page.getByLabel('Choose recovery file').setInputFiles({
      name: 'recovery.key.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ format: 'agent-drive-key-v1', driveId, key: driveKey })),
    });
    await expect(page.getByRole('dialog', { name: 'note.txt' })).toContainText(secret);
    await page.keyboard.press('Escape');
    await page.getByTestId('key-chip').click();
    await page
      .getByTestId('key-menu')
      .getByRole('button', { name: 'Set up passphrase unlock' })
      .click();
    const passphrase = (await page.getByTestId('generated-passphrase').innerText()).trim();
    await page.getByLabel('I saved it').check();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByText('Passphrase set up. 1 drive added to your account.')).toBeVisible({
      timeout: 60_000,
    });

    // One click: the existing drive is the default, with no key field and no new-drive banner.
    const envB = cliEnv(baseURL!, root, 'vault-b', 'm-vault-b');
    const second = await startLogin(envB, 'vault-b-bot');
    const recordB = recordContext(context);
    const response = await page.goto(second.path);
    // The page that can release a drive key cannot be framed by another site.
    expect(response!.headers()['x-frame-options']).toBe('DENY');
    expect(response!.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
    await expect(page.locator('.connect-summary')).toContainText('vault-a-bot · full access');
    await recordB.sample(page);
    await expect(page.getByText(/opens this drive’s key with your account/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use a new drive instead' })).toBeVisible();
    await expect(page.locator('input[type="password"], input[type="file"], select')).toHaveCount(0);
    await expect(page.getByText(/Approving creates a new, empty drive/)).toHaveCount(0);
    await mkdir('test-results/spec-connect-vault', { recursive: true });
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({
        path: `test-results/spec-connect-vault/use-my-drive-${width}.png`,
        fullPage: true,
      });
    }
    const approveRequest = page.waitForRequest(
      (r) => r.method() === 'POST' && /\/api\/console\/device\/[^/]+\/approve$/.test(r.url()),
    );
    await page.locator('#connect-verify').fill(second.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    const sent = JSON.parse((await approveRequest).postData() ?? '{}') as {
      driveIds?: string[];
      sealedDriveKeys?: Record<string, { epk: string; iv: string; ct: string }>;
    };
    expect(sent.driveIds).toEqual([driveId]);
    expect(Object.keys(sent.sealedDriveKeys ?? {})).toEqual([driveId]);
    await expect(page.getByRole('status')).toContainText('Approval saved');
    await expect(page.getByRole('status')).toContainText('vault-a-bot');
    // No request or response seen, and no sampled cookie or storage, carried the drive key or
    // the passphrase.
    await recordB.sample(page);
    await recordB.assertNone([driveKey, passphrase, passphrase.replaceAll(' ', '')]);

    const resultB = await second.login.done;
    expect(resultB.status, resultB.stderr).toBe(0);
    expect((await readConfig(envB)).driveKeys).toEqual({ [driveId]: driveKey });
    const out = join(root, 'v.out');
    expect(
      (await cli(['get', '/note.txt', '--drive', driveId, '--output', out], envB)).status,
    ).toBe(0);
    expect(await readFile(out, 'utf8')).toBe(secret);
    const drives = await database.query<{ n: string }>(
      'SELECT count(*) AS n FROM drives WHERE account_id = (SELECT account_id FROM drives WHERE id=$1)',
      [driveId],
    );
    expect(Number(drives.rows[0]!.n)).toBe(1);

    // A browser without the kept key: Approve waits for the unlock, then the same drive is used.
    const fresh = await browser.newContext({ baseURL: baseURL! });
    try {
      const recordC = recordContext(fresh);
      await signIn(fresh, userId);
      const other = await fresh.newPage();
      const envC = cliEnv(baseURL!, root, 'vault-c', 'm-vault-c');
      const third = await startLogin(envC, 'vault-c-bot');
      await other.goto(third.path);
      // The account key is never unwrapped before the request's code is verified: no unlock form
      // until the typed code matches, and a wrong code keeps it hidden.
      await expect(
        other.getByText(
          'Type the verification code below, then unlock your account to connect this agent to one of your drives.',
        ),
      ).toBeVisible();
      await expect(other.getByLabel('Passphrase', { exact: true })).toHaveCount(0);
      await other.locator('#connect-verify').fill('0000 0000 0000 0000');
      await expect(other.getByLabel('Passphrase', { exact: true })).toHaveCount(0);
      await other.locator('#connect-verify').fill(third.verify);
      await expect(
        other.getByText('Unlock your account to connect this agent to one of your drives.', {
          exact: true,
        }),
      ).toBeVisible();
      for (const [width, height] of [
        [1440, 900],
        [390, 844],
      ] as const) {
        await other.setViewportSize({ width, height });
        await other.screenshot({
          path: `test-results/spec-connect-vault/unlock-${width}.png`,
          fullPage: true,
        });
      }
      await expect(other.getByRole('button', { name: 'Approve agent' })).toBeDisabled();
      await other.getByLabel('Passphrase', { exact: true }).fill(passphrase);
      // On /connect the browser is not kept unlocked unless the user asks.
      await expect(other.getByLabel('Keep this browser unlocked')).not.toBeChecked();
      await other.getByRole('button', { name: 'Unlock', exact: true }).click();
      await expect(other.locator('.connect-summary')).toContainText('vault-a-bot', {
        timeout: 60_000,
      });
      await recordC.sample(other);
      await other.getByRole('button', { name: 'Approve agent' }).click();
      await expect(other.getByRole('status')).toContainText('Approval saved');
      await recordC.sample(other);
      await recordC.assertNone([driveKey, passphrase, passphrase.replaceAll(' ', '')]);
      const resultC = await third.login.done;
      expect(resultC.status, resultC.stderr).toBe(0);
      expect((await readConfig(envC)).driveKeys).toEqual({ [driveId]: driveKey });
    } finally {
      await fresh.close();
    }
  });

  test('choosing a new drive after opening the existing-drive picker creates a new drive for an agent that holds a key', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    await newUser(context);
    const envA = cliEnv(baseURL!, root, 'held-n-a', 'm-held-n-a');
    const first = await startLogin(envA, 'held-n-a-bot');
    await approve(page, first.path, 'held-n-a-bot', first.code, first.verify);
    expect((await first.login.done).status).toBe(0);
    const [driveId, driveKey] = Object.entries((await readConfig(envA)).driveKeys)[0]!;
    const envB = cliEnv(baseURL!, root, 'held-n-b', 'm-held-n-b');
    const recoveryFile = join(root, 'held-n-recovery.key.json');
    await writeFile(
      recoveryFile,
      JSON.stringify({ format: 'agent-drive-key-v1', driveId, key: driveKey }),
      { mode: 0o600 },
    );
    expect((await cli(['credentials', 'import', '--from', recoveryFile], envB)).status).toBe(0);
    const second = await startLogin(envB, 'held-n-b-bot');
    await page.goto(second.path);
    await expect(page.getByText(/This agent says it has the key for your drive/)).toBeVisible();
    await openDetails(page);
    await page.getByRole('button', { name: /Use one of my drives instead/ }).click();
    await page.getByRole('button', { name: 'Use a new drive instead' }).click();
    await expect(page.getByText(/Approving creates a new, empty drive/)).toBeVisible();
    const approveRequest = page.waitForRequest(
      (r) => r.method() === 'POST' && /\/api\/console\/device\/[^/]+\/approve$/.test(r.url()),
    );
    await page.locator('#connect-verify').fill(second.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    const sent = JSON.parse((await approveRequest).postData() ?? '{}') as Record<string, unknown>;
    expect(sent).not.toHaveProperty('driveIds');
    await expect(page.getByRole('status')).toContainText('Approval saved');
    second.login.child.kill();
  });

  test('connect card presentation: banner, note, account, login command', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await newUser(context);
    await page.goto('/connect?code=BCDF-GHJK');
    const missing = page.locator('.banner.error');
    await expect(missing).toBeVisible();
    const login = missing.locator('code', { hasText: 'agent-drive login' });
    await expect(login).toHaveCSS('white-space', 'nowrap');
    await expect(missing).toHaveCSS('font-size', '13px');
    const env = cliEnv(baseURL!, root, 'style', 'style-box');
    const { login: cliLogin, path } = await startLogin(env, 'style-bot');
    await page.goto(path);
    await expect(page.locator('.connect-explain')).toHaveCSS('font-size', '13px');
    await expect(page.locator('.connect-note')).toHaveCSS('margin-top', '10px');
    await expect(page.getByRole('button', { name: 'Deny' })).toBeVisible();
    await expect(page.getByText('Signed in as Local test session')).toBeVisible();
    await expect(page.locator('.connect-rows')).toContainText('style-bot');
    await openDetails(page);
    await expect(
      page.locator('.connect-details .connect-facts dt', { hasText: 'Drive' }),
    ).toBeVisible();
    await expect(page.locator('.connect-details .connect-facts')).toContainText(
      'New encrypted drive',
    );
    // Nothing approves it, so the request stays pending; stop the CLI.
    cliLogin.child.kill();
  });

  test('review card puts the decision first and Approve in the first viewport', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await newUser(context);
    const env = cliEnv(baseURL!, root, 'first-vp', 'vp-box');
    const { login, path } = await startLogin(env, 'vp-bot');
    for (const [width, height] of [
      [1440, 900],
      [768, 1024],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(path);
      await expect(page.getByRole('heading', { name: 'Connect vp-bot?' })).toBeVisible();
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await expect(page.getByRole('button', { name: 'Approve agent' })).toBeInViewport({
        ratio: 1,
      });
      const size = (selector: string) =>
        page.locator(selector).evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(await size('h1')).toBeGreaterThan(await size('.connect-code'));
      await expect(page.locator('.connect-code-line + .connect-actions')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Deny' })).toBeVisible();
      await expect(page.getByLabel('Let this agent add other agents to its drives')).toBeHidden();
      await expect(page.locator('.connect-summary')).toHaveText(
        'New encrypted drive · full access',
      );
      await expect(page.locator('.connect-details')).not.toHaveAttribute('open', '');
      // The deciding facts are visible without opening Details.
      await expect(page.getByText('Signed in as Local test session')).toBeVisible();
      await expect(page.locator('.connect-rows')).toContainText('vp-bot');
      await expect(page.locator('.connect-rows')).toContainText('vp-box');
      await expect(page.getByText('Requested', { exact: true })).toBeHidden();
    }
    await page.locator('.connect-details > summary').click();
    await expect(page.getByText('Requested', { exact: true })).toBeVisible();
    await expect(page.getByText('Drive', { exact: true })).toBeVisible();
    await openDetails(page);
    await expect(page.getByLabel('Let this agent add other agents to its drives')).toBeVisible();
    login.child.kill();
  });

  test('existing-drive form fits, and a bad key error sits by the field', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    await newUser(context);
    const envA = cliEnv(baseURL!, root, 'fit-a', 'm-fit-a');
    const first = await startLogin(envA, 'fit-a-bot');
    await approve(page, first.path, 'fit-a-bot', first.code, first.verify);
    expect((await first.login.done).status).toBe(0);
    const envB = cliEnv(baseURL!, root, 'fit-b', 'm-fit-b');
    const second = await startLogin(envB, 'fit-b-bot');
    const approveButton = page.getByRole('button', { name: 'Approve agent' });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(second.path);
    const branch = page.getByRole('button', { name: /Use one of my drives instead/ });
    expect((await branch.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await branch.click();
    // The access to be granted shows in the summary, and the key field says where a file comes from.
    await expect(page.locator('.connect-summary')).toContainText('full access');
    await expect(page.getByText(/No recovery file\? Have an agent/)).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    const card = await page.locator('.connect-card').boundingBox();
    expect(card!.height).toBeLessThanOrEqual(850);
    await expect(approveButton).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(approveButton).toBeInViewport({ ratio: 1 });
    await page.getByPlaceholder('/inbox/x').focus();
    await expect(approveButton).toBeInViewport({ ratio: 1 });

    // A bad pasted key is reported next to the key field in plain words.
    await page.locator('#connect-verify').fill(second.verify);
    await page.locator('input[type="password"]').fill('not-a-key');
    await approveButton.click();
    const error = page.locator('#connect-key-error');
    await expect(error).toBeVisible();
    await expect(error).toBeInViewport();
    await expect(error).toContainText('This is not a valid drive key.');
    await expect(page.locator('input[type="password"]')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Invalid base64url')).toHaveCount(0);
    second.login.child.kill();
  });

  test('approved state lists the grants and links to the console', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await newUser(context);
    const env = cliEnv(baseURL!, root, 'done-state', 'm-done');
    const { login, path, code, verify } = await startLogin(env, 'done-bot');
    await approve(page, path, 'done-bot', code, verify);
    const status = page.getByRole('status');
    await expect(page.getByRole('heading', { name: 'Access approved for done-bot' })).toBeVisible();
    // The receipt names what was granted.
    await expect(status).toContainText('Drive');
    await expect(status).toContainText('New encrypted drive');
    await expect(status).toContainText('Access');
    await expect(status).toContainText('read, write, delete and share');
    await expect(status).toContainText('Local test session');
    await expect(status.getByText('Delegate', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open console' })).toHaveAttribute(
      'href',
      '/console',
    );
    await expect(page.getByText('Approved', { exact: true })).toHaveCount(0);
    expect((await login.done).status).toBe(0);
  });

  test('an offer shows up when the user returns to the page', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    await newUser(context);
    const envA = cliEnv(baseURL!, root, 'focus-a', `m-${randomBytes(3).toString('hex')}`);
    const a = await startLogin(envA, 'focus-a-bot');
    await approve(page, a.path, 'focus-a-bot', a.code, a.verify, true);
    expect((await a.login.done).status).toBe(0);
    const [driveId] = Object.keys((await readConfig(envA)).driveKeys);

    const envB = cliEnv(baseURL!, root, 'focus-b', 'm-focus-b');
    const b = await startLogin(envB, 'focus-b-bot');
    await page.goto(b.path);
    await expect(
      page.getByText(/Approving creates a new, empty drive for this agent\./),
    ).toBeVisible();
    const granted = await cli(['grant', b.code, '--read-only', '--verify', b.verify], envA);
    expect(granted.status, granted.stderr).toBe(0);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('offered a drive for this login')).toBeVisible();
    await openDetails(page);
    await expect(page.locator('.connect-details .connect-facts')).toContainText('Offered by');
    await expect(page.locator('.connect-details .connect-facts')).toContainText('focus-a-bot');
    await page.locator('#connect-verify').fill(b.verify);
    await page.getByRole('button', { name: 'Approve agent' }).click();
    await expect(page.getByRole('status')).toContainText('Approval saved');
    expect((await b.login.done).status).toBe(0);
    const who = JSON.parse((await cli(['whoami'], envB)).stdout) as {
      scopes: string[];
      driveIds: string[];
    };
    expect(who.scopes).toEqual(['read']);
    expect(who.driveIds).toEqual([driveId]);
  });

  test('wrong verification code is rejected before approval is posted', async ({
    page,
    context,
    baseURL,
  }) => {
    await newUser(context);
    const env = cliEnv(baseURL!, root, 'verification-negative', 'm-verify-negative');
    const { login, path, verify } = await startLogin(env, 'verification-negative-agent');
    let approvalPosts = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        /\/api\/console\/device\/[^/]+\/approve(?:\?|$)/.test(request.url())
      ) {
        approvalPosts += 1;
      }
    });

    try {
      await page.goto(path);
      await expect(
        page.getByRole('heading', { name: 'Connect verification-negative-agent?' }),
      ).toBeVisible();
      const wrong = `${verify[0] === '0' ? '1' : '0'}${verify.slice(1)}`;
      await page.locator('#connect-verify').fill(wrong);
      await page.getByRole('button', { name: 'Approve agent' }).click();
      await expect(page.locator('#connect-verify-error')).toContainText('does not match');
      expect(approvalPosts).toBe(0);
    } finally {
      login.child.kill('SIGTERM');
      await login.done;
    }
  });

  test('stale code lookups cannot replace a newer pairing request', async ({ page, context }) => {
    await newUser(context);
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/console/device/BCDF-GHJK', async (route) => {
      started();
      await gate;
      await route.fulfill({ status: 404, json: { error: { message: 'Old request expired' } } });
    });
    await page.route('**/api/console/device/LMNP-QRST', async (route) => {
      await route.fulfill({
        json: {
          user_code: 'LMNP-QRST',
          client_name: 'current-agent',
          machine: null,
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          drives: [{ id: randomUUID(), name: 'current-drive' }],
          scopes: ['read'],
        },
      });
    });
    await page.goto('/connect');
    await page.getByPlaceholder('XXXX-XXXX').fill('BCDF-GHJK');
    await page.getByRole('button', { name: 'Continue' }).click();
    await waiting;
    await page.getByPlaceholder('XXXX-XXXX').fill('LMNP-QRST');
    // Submit events can race even while the button is disabled (keyboard/programmatic submit).
    await page.locator('form').dispatchEvent('submit');
    await expect(page.getByRole('heading', { name: 'Connect current-agent?' })).toBeVisible();
    const finished = page.waitForResponse('**/api/console/device/BCDF-GHJK');
    release();
    await finished;
    await expect(page.getByRole('heading', { name: 'Connect current-agent?' })).toBeVisible();
    await expect(page.locator('.connect-code')).toHaveText('LMNP-QRST');
    await expect(page.locator('.banner.error')).toHaveCount(0);
  });

  test('code entry formats and keeps the field still', async ({ page, context }) => {
    await newUser(context);
    await page.goto('/connect');
    const input = page.getByPlaceholder('XXXX-XXXX');
    await expect(input).toBeFocused();
    await page.keyboard.type('bcdfghjk');
    await expect(input).toHaveValue('BCDF-GHJK');
    const before = (await input.boundingBox())!.y;
    await page.getByRole('button', { name: 'Continue' }).click();
    const banner = page.locator('.banner.error[role="alert"]');
    await expect(banner).toBeVisible();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(input).toHaveAttribute('aria-describedby', 'connect-code-error');
    expect((await input.boundingBox())!.y).toBe(before);
    await input.fill('');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Enter the code your agent printed.')).toBeVisible();
    await input.fill('ABCD-EFGH');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(banner).toContainText('no vowels');
  });

  test('signed out visitors are sent to sign-in', async ({ page }) => {
    await page.goto('/connect?code=BCDF-GHJK');
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test('approval receipt is shown once even when approval is submitted twice quickly', async ({
    page,
    context,
  }) => {
    await newUser(context);
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const clientName = 'receipt-check agent';
    const started = await context.request.post('/api/oauth/device_authorization', {
      data: {
        client_name: clientName,
        machine: 'receipt-check machine',
        public_key: ecdh.getPublicKey('base64url'),
      },
    });
    expect(started.status()).toBe(200);
    const request = (await started.json()) as { user_code: string };
    let tokenRequests = 0;
    let approvalPosts = 0;
    page.on('request', (browserRequest) => {
      if (browserRequest.url().includes('/api/oauth/token')) tokenRequests += 1;
      if (
        browserRequest.method() === 'POST' &&
        /\/api\/console\/device\/[^/]+\/approve(?:\?|$)/.test(browserRequest.url())
      )
        approvalPosts += 1;
    });
    await page.goto(`/connect?code=${request.user_code}`);
    await expect(page.getByRole('heading', { name: `Connect ${clientName}?` })).toBeVisible();
    const hex = createHash('sha256')
      .update(Buffer.from(ecdh.getPublicKey('base64url'), 'base64url'))
      .digest('hex')
      .slice(0, 16);
    await page
      .locator('#connect-verify')
      .fill(`${hex.slice(0, 4)} ${hex.slice(4, 8)} ${hex.slice(8, 12)} ${hex.slice(12, 16)}`);
    await page.getByRole('button', { name: 'Approve agent' }).evaluate((button) => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const receipt = page.getByRole('status');
    await expect(receipt.locator('.connect-tag')).toContainText('Approval saved');
    await expect(
      receipt.getByRole('heading', { name: `Access approved for ${clientName}` }),
    ).toBeVisible();
    await expect(receipt.locator('p').first()).toHaveText(
      `You approved ${clientName} to read, write, delete and share its new drive. Return to your agent to finish setup and confirm it is ready.`,
    );
    await expect(receipt.getByRole('link', { name: 'Open console' })).toHaveAttribute(
      'href',
      '/console',
    );
    expect(tokenRequests).toBe(0);
    expect(approvalPosts).toBe(1);
    const authorization = await database.query<{
      status: string;
      consumed_at: Date | null;
      api_key_id: string | null;
      account_id: string;
    }>(
      `SELECT status, consumed_at, api_key_id, account_id
         FROM device_authorizations WHERE user_code=$1`,
      [request.user_code],
    );
    expect(authorization.rows[0]).toMatchObject({
      status: 'approved',
      consumed_at: null,
      api_key_id: null,
    });
    const keys = await database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM api_keys WHERE account_id=$1',
      [authorization.rows[0]!.account_id],
    );
    expect(keys.rows[0]!.count).toBe('0');
  });
});
