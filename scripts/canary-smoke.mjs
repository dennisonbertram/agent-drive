import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TIMEOUT_MS = 30_000;

export function smokeOrigin(value, localAllowed = false) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('Provide an origin only, without credentials, paths, or query parameters.');
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    throw new Error('A hosted smoke target must use HTTPS.');
  if (localAllowed && !local) throw new Error('Local smoke mode is loopback-only.');
  return url.origin;
}

export function buildCanaryCliEnv(origin, credentials, baseEnv = process.env) {
  return {
    PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: baseEnv.HOME ?? tmpdir(),
    TMPDIR: baseEnv.TMPDIR ?? tmpdir(),
    AGENT_DRIVE_API: origin,
    AGENT_DRIVE_CREDENTIALS: credentials,
  };
}

function defaultCli(args, env) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(
      process.execPath,
      [join(root, 'packages/agent-drive/dist/cli.js'), ...args],
      {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args[0]}`));
    }, 60_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveResult(stdout.trim());
      else
        reject(
          new Error(`CLI ${args[0]} failed (exit ${code}): ${stderr.trim() || stdout.trim()}`),
        );
    });
  });
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function runCanary({
  url,
  credentials = process.env.AGENT_DRIVE_CANARY_CREDENTIALS ?? '',
  requireAuth = false,
  requireHealth = false,
  fetchImpl = fetch,
  cliImpl = defaultCli,
  localAllowed = false,
}) {
  const origin = smokeOrigin(url, localAllowed);
  const checks = [];
  const record = (name, ok, detail = '') => {
    checks.push({ name, ok, detail });
    if (!ok) throw new Error(`Canary check failed [${name}]: ${detail}`);
  };

  // 1. Public pages & embedded docs
  const publicRoutes = [
    { path: '/', expectText: 'Agent Drive' },
    { path: '/docs', expectText: 'Quickstart' },
    { path: '/docs/quickstart', expectText: 'agent-drive' },
    { path: '/pricing', expectText: 'Free' },
    { path: '/llms.txt', expectText: 'agent-drive' },
  ];
  for (const route of publicRoutes) {
    const res = await fetchWithTimeout(fetchImpl, `${origin}${route.path}`);
    const body = await res.text();
    record(
      `GET ${route.path}`,
      res.status === 200 && body.includes(route.expectText),
      `status=${res.status}`,
    );
  }

  // 2. Database-backed health endpoint
  const healthRes = await fetchWithTimeout(fetchImpl, `${origin}/api/health`);
  if (healthRes.status === 404 && !requireHealth) {
    record('GET /api/health', true, 'status=404 (not yet deployed)');
  } else {
    const healthJson = healthRes.ok ? await healthRes.json().catch(() => null) : null;
    record(
      'GET /api/health',
      healthRes.status === 200 && healthJson?.ok === true && healthJson?.db === 'ok',
      `status=${healthRes.status}`,
    );
  }

  // 3. OAuth & Remote MCP discovery endpoints
  const protectedRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/.well-known/oauth-protected-resource`,
  );
  const protectedJson = protectedRes.ok ? await protectedRes.json().catch(() => null) : null;
  record(
    'GET /.well-known/oauth-protected-resource',
    protectedRes.status === 200 && typeof protectedJson?.resource === 'string',
    `status=${protectedRes.status}`,
  );

  const authServerRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/.well-known/oauth-authorization-server`,
  );
  const authServerJson = authServerRes.ok ? await authServerRes.json().catch(() => null) : null;
  record(
    'GET /.well-known/oauth-authorization-server',
    authServerRes.status === 200 &&
      typeof authServerJson?.authorization_endpoint === 'string' &&
      typeof authServerJson?.token_endpoint === 'string',
    `status=${authServerRes.status}`,
  );

  // 3. Fail-closed auth boundaries
  const unauthApi = await fetchWithTimeout(fetchImpl, `${origin}/api/v1/drives`);
  record(
    'GET /api/v1/drives (unauthenticated -> 401)',
    unauthApi.status === 401,
    `status=${unauthApi.status}`,
  );

  // These answer before any sandbox setting is read, so they hold with or without Fly and KMS.
  for (const path of ['/api/v1/sandboxes', '/api/console/sandboxes']) {
    const { status } = await fetchWithTimeout(fetchImpl, `${origin}${path}`);
    record(`GET ${path} (unauthenticated -> 401)`, status === 401, `status=${status}`);
  }

  const unauthMcp = await fetchWithTimeout(fetchImpl, `${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  record(
    'POST /mcp (unauthenticated -> 401)',
    unauthMcp.status === 401,
    `status=${unauthMcp.status}`,
  );

  // 4. Optional (or required) authenticated encrypted CLI round-trip
  const trimmedCreds = credentials.trim();
  if (!trimmedCreds) {
    if (requireAuth) {
      record('canary credentials', false, 'AGENT_DRIVE_CANARY_CREDENTIALS is required');
    }
    return { origin, authenticated: false, passed: true, checks };
  }

  const cliEnv = buildCanaryCliEnv(origin, trimmedCreds);
  const workDir = await mkdtemp(join(tmpdir(), 'agent-drive-canary-'));
  const remotePath = `/__canary/${randomUUID()}.txt`;
  const payload = `canary-${randomUUID()}-${randomBytes(16).toString('hex')}\n`;
  const srcFile = join(workDir, 'src.txt');
  const dstFile = join(workDir, 'dst.txt');
  let uploaded = false;
  let shareId = null;

  try {
    await writeFile(srcFile, payload, 'utf8');
    await cliImpl(['put', srcFile, remotePath, '--overwrite'], cliEnv);
    uploaded = true;
    record('cli put (encrypted upload)', true, remotePath);

    await cliImpl(['stat', remotePath], cliEnv);
    record('cli stat', true, remotePath);

    await cliImpl(['get', remotePath, '--output', dstFile], cliEnv);
    const decrypted = await readFile(dstFile, 'utf8');
    record(
      'cli get (byte-identical decrypt)',
      decrypted === payload,
      decrypted === payload ? 'matched' : 'payload mismatch',
    );

    const shareRaw = await cliImpl(['share', remotePath, '--expires-in', '5m', '--json'], cliEnv);
    let shareUrl = null;
    try {
      const parsed = JSON.parse(shareRaw);
      shareId = parsed.id ?? parsed.shareId ?? null;
      shareUrl = parsed.url ?? null;
    } catch {
      const match = shareRaw.match(/https?:\/\/\S+/);
      shareUrl = match ? match[0] : null;
    }
    record('cli share create', Boolean(shareUrl), shareId ? `id=${shareId}` : 'created');

    if (shareUrl) {
      const parsedShare = new URL(shareUrl);
      const sharePage = await fetchWithTimeout(
        fetchImpl,
        `${parsedShare.origin}${parsedShare.pathname}`,
      );
      record('GET share page', sharePage.status === 200, `status=${sharePage.status}`);
    }

    if (shareId) {
      await cliImpl(['share', 'revoke', shareId], cliEnv);
      shareId = null;
      record('cli share revoke', true, 'revoked');
    }

    await cliImpl(['rm', remotePath], cliEnv);
    uploaded = false;
    record('cli rm (cleanup)', true, remotePath);
  } finally {
    if (shareId) {
      await cliImpl(['share', 'revoke', shareId], cliEnv).catch(() => undefined);
    }
    if (uploaded) {
      await cliImpl(['rm', remotePath], cliEnv).catch(() => undefined);
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return { origin, authenticated: true, passed: true, checks };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: 'https://agentdrive.xyz' },
      'require-auth': { type: 'boolean', default: false },
      'require-health': { type: 'boolean', default: false },
      local: { type: 'boolean', default: false },
    },
  });
  runCanary({
    url: values.url,
    requireAuth: values['require-auth'],
    requireHealth: values['require-health'],
    localAllowed: values.local,
  })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
