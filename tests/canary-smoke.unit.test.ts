import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildCanaryCliEnv, runCanary } from '../scripts/canary-smoke.mjs';

function okResponse(body: unknown, status = 200, json = false) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (json ? JSON.stringify(body) : String(body)),
    json: async () => body,
  };
}

function makeHealthyFetch() {
  return async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === '/') return okResponse('<html>Agent Drive</html>');
    if (pathname === '/docs') return okResponse('<html>Quickstart</html>');
    if (pathname === '/docs/quickstart') return okResponse('<html>agent-drive</html>');
    if (pathname === '/pricing') return okResponse('<html>Free</html>');
    if (pathname === '/llms.txt') return okResponse('# agent-drive');
    if (pathname === '/api/health') return okResponse({ ok: true, db: 'ok' }, 200, true);
    if (pathname === '/.well-known/oauth-protected-resource')
      return okResponse({ resource: 'https://agentdrive.xyz/mcp' }, 200, true);
    if (pathname === '/.well-known/oauth-authorization-server')
      return okResponse(
        {
          authorization_endpoint: 'https://agentdrive.xyz/authorize',
          token_endpoint: 'https://agentdrive.xyz/api/oauth/token',
        },
        200,
        true,
      );
    if (
      ['/api/v1/drives', '/api/v1/sandboxes', '/api/console/sandboxes', '/mcp'].includes(pathname)
    )
      return okResponse('Unauthorized', 401);
    if (pathname.startsWith('/s/')) return okResponse('<html>Share</html>');
    return okResponse('Not found', 404);
  };
}

describe('canary-smoke', () => {
  it('constructs a minimal CLI env without leaking unrelated secrets', () => {
    const env = buildCanaryCliEnv('https://agentdrive.xyz', 'cred-blob', {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      STRIPE_SECRET_KEY: 'sk_live_should_not_leak',
      DATABASE_URL: 'postgres://secret',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      AGENT_DRIVE_API: 'https://agentdrive.xyz',
      AGENT_DRIVE_CREDENTIALS: 'cred-blob',
    });
    expect('STRIPE_SECRET_KEY' in env).toBe(false);
    expect('DATABASE_URL' in env).toBe(false);
  });

  it('passes public + auth-boundary checks when no canary credentials are provided', async () => {
    const result = await runCanary({
      url: 'https://agentdrive.xyz',
      credentials: '',
      fetchImpl: makeHealthyFetch(),
    });
    expect(result.passed).toBe(true);
    expect(result.authenticated).toBe(false);
    expect(result.checks.length).toBeGreaterThanOrEqual(10);
  });

  it('fails closed when /api/health returns 503', async () => {
    const base = makeHealthyFetch();
    await expect(
      runCanary({
        url: 'https://agentdrive.xyz',
        credentials: '',
        fetchImpl: async (url: string) => {
          if (new URL(url).pathname === '/api/health')
            return okResponse({ ok: false, db: 'error' }, 503, true);
          return base(url);
        },
      }),
    ).rejects.toThrow(/\/api\/health/);
  });

  it('fails closed when requireAuth is true and credentials are missing', async () => {
    await expect(
      runCanary({
        url: 'https://agentdrive.xyz',
        credentials: '',
        requireAuth: true,
        fetchImpl: makeHealthyFetch(),
      }),
    ).rejects.toThrow(/AGENT_DRIVE_CANARY_CREDENTIALS/);
  });

  it('fails closed if /api/v1/drives does not return 401 without auth', async () => {
    const base = makeHealthyFetch();
    await expect(
      runCanary({
        url: 'https://agentdrive.xyz',
        credentials: '',
        fetchImpl: async (url: string) => {
          if (new URL(url).pathname === '/api/v1/drives') return okResponse('[]', 200);
          return base(url);
        },
      }),
    ).rejects.toThrow(/401/);
  });

  it.each(['/api/v1/sandboxes', '/api/console/sandboxes'])(
    'fails closed if %s does not return 401 without auth',
    async (path) => {
      const base = makeHealthyFetch();
      for (const status of [200, 503])
        await expect(
          runCanary({
            url: 'https://agentdrive.xyz',
            credentials: '',
            fetchImpl: async (url: string) =>
              new URL(url).pathname === path ? okResponse('{}', status) : base(url),
          }),
        ).rejects.toThrow(path);
    },
  );

  it('runs full authenticated round-trip and cleans up', async () => {
    let stored = '';
    const calls: string[] = [];
    const cliImpl = async (args: string[]) => {
      calls.push(args[0] ?? '');
      if (args[0] === 'put') {
        stored = await readFile(args[1]!, 'utf8');
        return 'ok';
      }
      if (args[0] === 'stat') return 'ok';
      if (args[0] === 'get') {
        await writeFile(args[3]!, stored, 'utf8');
        return 'ok';
      }
      if (args[0] === 'share' && args[1] === 'revoke') return 'ok';
      if (args[0] === 'share') {
        return JSON.stringify({ id: 'sh_123', url: 'https://agentdrive.xyz/s/sh_123#key' });
      }
      if (args[0] === 'rm') return 'ok';
      throw new Error(`unexpected cli call: ${args.join(' ')}`);
    };

    const result = await runCanary({
      url: 'https://agentdrive.xyz',
      credentials: 'eyJ0ZXN0IjoxfQ==',
      requireAuth: true,
      fetchImpl: makeHealthyFetch(),
      cliImpl,
    });
    expect(result.passed).toBe(true);
    expect(result.authenticated).toBe(true);
    expect(calls).toEqual(['put', 'stat', 'get', 'share', 'share', 'rm']);
  });
});
