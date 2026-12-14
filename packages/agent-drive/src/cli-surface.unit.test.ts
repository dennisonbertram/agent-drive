import type { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AgentDriveClient } from './client.js';
import { writeConfig } from './config.js';
import { plaintextSize } from './crypto-format.js';
import { encryptFile, generateDriveKey, unwrapFileKey } from './crypto.js';
import { createMcpServer } from './mcp.js';

// `share get` fetches distinct HTTPS ciphertext origins through a pinned-DNS https.request
// transport. Route it back through the per-test fetch stub the same way
// share-download.unit.test.ts does: fixed public DNS answer, and the Response body adapted
// into a lazy Node stream so pull timing is preserved.
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const { Readable } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const request = (url: unknown, options: unknown, callback?: unknown) => {
    const respond = (typeof options === 'function' ? options : callback) as (res: unknown) => void;
    const target = String(url);
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (error?: unknown) => void;
    };
    req.end = () => {
      void (async () => {
        try {
          const response = await globalThis.fetch(target, { redirect: 'error' });
          const reader = response.body?.getReader();
          const res = new Readable({
            highWaterMark: 0,
            read(this: Readable) {
              if (!reader) {
                this.push(null);
                return;
              }
              void reader.read().then(
                ({ done, value }) =>
                  this.push(done || value === undefined ? null : Buffer.from(value)),
                (error: unknown) => this.destroy(error as Error),
              );
            },
          });
          (res as { statusCode?: number }).statusCode = response.status;
          res.on('close', () => {
            void reader?.cancel().catch(() => undefined);
          });
          respond(res);
        } catch (error) {
          queueMicrotask(() => req.emit('error', error as Error));
        }
      })();
    };
    req.destroy = (error?: unknown) => {
      if (error !== undefined) queueMicrotask(() => req.emit('error', error as Error));
    };
    return req;
  };
  return { ...actual, request };
});

const A = '11111111-1111-4111-8111-111111111111';
const SHARE_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  process.exitCode = undefined;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function runCli(
  argv: string[],
  respond: (
    path: string,
    init: RequestInit | undefined,
    search: string,
    rawUrl: string,
  ) => unknown = () => ({}),
  options: {
    withConfig?: boolean;
    driveKey?: string;
    env?: Record<string, string>;
  } = { withConfig: true },
) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-surface-'));
  dirs.push(dir);
  const driveKey = options.driveKey ?? generateDriveKey();
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
  vi.stubEnv('AGENT_DRIVE_API_URL', '');
  vi.stubEnv('AGENT_DRIVE_API_KEY', '');
  vi.stubEnv('AGENT_DRIVE_KEY', '');
  for (const [key, value] of Object.entries(options.env ?? {})) vi.stubEnv(key, value);
  if (options.withConfig !== false) {
    await writeConfig({
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: { [A]: driveKey },
      driveKeyOrigins: { [A]: 'https://x.test' },
      keyBackup: { [A]: { at: '2024-01-01T00:00:00.000Z', method: 'file' } },
    });
  }
  const calls: Array<{ path: string; search: string; method: string; body?: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname.startsWith('/api/v1/')
        ? parsed.pathname.replace('/api/v1/', '')
        : parsed.pathname;
      calls.push({
        path,
        search: parsed.search,
        method: init?.method ?? 'GET',
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      });
      if (path === 'account-key') {
        return new Response(JSON.stringify({ accountKey: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const res = respond(path, init, parsed.search, String(url));
      if (res instanceof Response) return res;
      return new Response(JSON.stringify(res), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'agent-drive', ...argv]);
  vi.resetModules();
  const mod = (await import('./cli.js')) as { done?: Promise<void> };
  await mod.done;
  return {
    out: out.join(''),
    err: err.join(''),
    exitCode: process.exitCode ?? 0,
    calls,
    dir,
    driveKey,
  };
}

describe('request (file request links)', () => {
  it('creates one link URL with the verified inbox key in the fragment', async () => {
    let inbox: { publicKey: string } | undefined;
    const created = await runCli(
      [
        'request',
        'create',
        '--path',
        '/inbox/client',
        '--expires-in',
        '2d',
        '--max-size',
        '10M',
        '--max-files',
        '3',
      ],
      (path, init) => {
        if (path === `drives/${A}/trace-inbox` && (init?.method ?? 'GET') === 'GET')
          return { inbox: null };
        if (path === `drives/${A}/trace-inbox`) {
          inbox = JSON.parse(String(init?.body));
          return new Response(JSON.stringify({ inbox }), { status: 201 });
        }
        if (path !== `drives/${A}/requests`) return {};
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({
          path: '/inbox/client',
          maxFiles: 3,
          maxFileBytes: 10 * 1024 * 1024,
          inbox,
        });
        expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now() + 86_400_000);
        return new Response(JSON.stringify({ id: SHARE_ID, path: '/inbox/client' }), {
          status: 201,
        });
      },
    );
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(created.out).url).toBe(`https://x.test/r/${SHARE_ID}#p=${inbox!.publicKey}`);
    expect(created.out).not.toContain(created.driveKey);
  });

  it('wires list and revoke, and rejects bad sizes before any request', async () => {
    const listed = await runCli(['request', 'list'], (path) => {
      expect(path).toBe(`drives/${A}/requests`);
      return { items: [{ id: SHARE_ID, status: 'active' }], nextCursor: null };
    });
    expect(JSON.parse(listed.out).items[0].id).toBe(SHARE_ID);
    const revoked = await runCli(['request', 'revoke', SHARE_ID], (path, init) => {
      expect(path).toBe(`drives/${A}/requests/${SHARE_ID}`);
      expect(init?.method).toBe('DELETE');
      return { id: SHARE_ID, revokedAt: '2026-01-01T00:00:00.000Z' };
    });
    expect(JSON.parse(revoked.out).id).toBe(SHARE_ID);
    const bad = await runCli(['request', 'create', '--max-size', 'lots']);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('--max-size must be a size');
    expect(bad.calls).toHaveLength(0);
  });
});

describe('P0/P1/P2 CLI surface area', () => {
  it('wires drive list, agent list, and key list with --all auto-pagination', async () => {
    const drives = await runCli(['drive', 'list', '--all'], (path, _init, search) => {
      if (path === 'drives' && !search.includes('cursor='))
        return { items: [{ id: A, name: 'main' }], nextCursor: 'c2' };
      return { items: [{ id: 'd2', name: 'archive' }], nextCursor: null };
    });
    expect(drives.exitCode).toBe(0);
    expect(JSON.parse(drives.out)).toEqual({
      items: [
        { id: A, name: 'main' },
        { id: 'd2', name: 'archive' },
      ],
      nextCursor: null,
    });

    const agents = await runCli(['agent', 'ls'], () => ({
      items: [{ id: 'a1', name: 'bot' }],
      nextCursor: null,
    }));
    expect(agents.exitCode).toBe(0);
    expect(JSON.parse(agents.out).items).toEqual([{ id: 'a1', name: 'bot' }]);

    const keys = await runCli(['key', 'list'], () => ({
      items: [{ id: 'k1', label: 'ci' }],
      nextCursor: null,
    }));
    expect(keys.exitCode).toBe(0);
    expect(JSON.parse(keys.out).items).toEqual([{ id: 'k1', label: 'ci' }]);
  });

  it('wires stat, mkdir, rmdir, trash, and usage (account, drive, and folder breakdown)', async () => {
    const st = await runCli(['stat', '/notes.md', '--version', 'v2'], (path, _init, search) => {
      expect(path).toBe(`drives/${A}/get`);
      expect(search).toContain('metadataOnly=1');
      expect(search).toContain('versionId=v2');
      return { id: 'v2', path: '/notes.md', plaintextSize: 42 };
    });
    expect(st.exitCode).toBe(0);
    expect(JSON.parse(st.out)).toMatchObject({ id: 'v2', path: '/notes.md' });

    const mk = await runCli(['mkdir', '/reports'], (path, init) => {
      expect(path).toBe(`drives/${A}/mkdir`);
      expect(JSON.parse(String(init?.body))).toEqual({ path: '/reports' });
      return { path: '/reports', directory_id: 'dir1', created_at: '2026-01-01T00:00:00Z' };
    });
    expect(mk.exitCode).toBe(0);

    const rmd = await runCli(['rmdir', '/reports'], (path) => {
      expect(path).toBe(`drives/${A}/rmdir`);
      return { path: '/reports' };
    });
    expect(rmd.exitCode).toBe(0);

    const tr = await runCli(['trash', '--all'], (path, _init, search) => {
      expect(path).toBe(`drives/${A}/trash`);
      if (!search.includes('cursor='))
        return { items: [{ id: 'f1', path: '/old.md', deletedAt: 'now' }], nextCursor: 'c2' };
      return { items: [{ id: 'f2', path: '/old2.md', deletedAt: 'now' }], nextCursor: null };
    });
    expect(tr.exitCode).toBe(0);
    expect(JSON.parse(tr.out).items).toHaveLength(2);

    // --json is accepted (the output is always JSON) and each item carries the version a restore
    // brings back plus its plaintext size, for the Finder Trash and the menu bar app.
    const trJson = await runCli(['trash', '--json'], () => ({
      items: [
        { id: 'f3', path: '/a.md', deletedAt: 'now', versionId: 'v3', ciphertextSize: 1000 },
        { id: 'f4', path: '/b.md', deletedAt: 'now' },
      ],
      nextCursor: null,
    }));
    expect(trJson.exitCode).toBe(0);
    expect(JSON.parse(trJson.out).items).toEqual([
      {
        id: 'f3',
        path: '/a.md',
        deletedAt: 'now',
        versionId: 'v3',
        ciphertextSize: 1000,
        size: plaintextSize(1000),
      },
      {
        id: 'f4',
        path: '/b.md',
        deletedAt: 'now',
        versionId: null,
        ciphertextSize: null,
        size: null,
      },
    ]);

    const u = await runCli(['usage'], (path) => {
      expect(path).toBe('usage');
      return { plan: 'free', storageBytes: 123, drives: [], agents: [] };
    });
    expect(u.exitCode).toBe(0);
    expect(JSON.parse(u.out).storageBytes).toBe(123);

    const uf = await runCli(['usage', '--prefix', '/reports'], (path, _init, search) => {
      expect(path).toBe('usage/folders');
      expect(search).toContain(`drive=${A}`);
      expect(search).toContain('prefix=%2Freports');
      return { prefix: '/reports', totalBytes: 50, folders: [], directBytes: 50, directFiles: 1 };
    });
    expect(uf.exitCode).toBe(0);
    expect(JSON.parse(uf.out).totalBytes).toBe(50);
  });

  it('wires rm --if-version (unlink) and mv --overwrite / --if-source-version (atomic rename)', async () => {
    const rmCas = await runCli(['rm', '/a.md', '--if-version', 'v1'], (path, init) => {
      expect(path).toBe(`drives/${A}/unlink`);
      expect(JSON.parse(String(init?.body))).toEqual({ path: '/a.md', ifVersionId: 'v1' });
      return { id: 'f1', path: '/a.md', deleted_at: 'now' };
    });
    expect(rmCas.exitCode).toBe(0);

    const mvOverwrite = await runCli(
      ['mv', '/a.md', '/b.md', '--overwrite'],
      (path, init, search) => {
        if (path === `drives/${A}/get` && search?.includes('path=%2Fa.md')) return { id: 'v-src' };
        if (path === `drives/${A}/get` && search?.includes('path=%2Fb.md')) return { id: 'v-dst' };
        if (path === `drives/${A}/rename`) {
          const body = JSON.parse(String(init?.body));
          expect(body).toMatchObject({
            path: '/a.md',
            destinationPath: '/b.md',
            ifSourceVersionId: 'v-src',
            ifDestinationVersionId: 'v-dst',
          });
          expect(typeof body.operationId).toBe('string');
          return { id: 'f1', path: '/b.md', versionId: 'v-src' };
        }
        return {};
      },
    );
    expect(mvOverwrite.exitCode).toBe(0);
    expect(JSON.parse(mvOverwrite.out).path).toBe('/b.md');
  });

  it('wires share list --path and share get URL without API credentials', async () => {
    const sl = await runCli(['share', 'list', '--path', '/doc.md'], (path, _init, search) => {
      expect(path).toBe(`drives/${A}/shares`);
      expect(search).toContain('path=%2Fdoc.md');
      return { items: [{ id: SHARE_ID, path: '/doc.md' }], nextCursor: null };
    });
    expect(sl.exitCode).toBe(0);
    expect(JSON.parse(sl.out).items[0].id).toBe(SHARE_ID);

    const driveKey = generateDriveKey();
    const enc = await encryptFile(new TextEncoder().encode('hello shared world\n'), driveKey);
    const fileKey = await unwrapFileKey(enc.wrappedKey, driveKey);
    const shareUrl = `https://x.test/s/${SHARE_ID}#k=${fileKey}`;

    const sgText = await runCli(
      ['share', 'get', shareUrl],
      (path) => {
        if (path === `/api/shares/${SHARE_ID}`) {
          return {
            name: 'hello.txt',
            ciphertextSize: enc.ciphertext.byteLength,
            expiresAt: '2099-01-01T00:00:00Z',
            downloadUrl: 'https://storage.public-cdn.io/blob',
          };
        }
        return new Response(enc.ciphertext, { status: 200 });
      },
      { withConfig: false },
    );
    expect(sgText.exitCode).toBe(0);
    expect(sgText.out).toBe('hello shared world\n');

    const tmpOut = join(sgText.dir, 'downloaded.txt');
    const sgFile = await runCli(
      ['share', 'get', shareUrl, tmpOut],
      (path) => {
        if (path === `/api/shares/${SHARE_ID}`) {
          return {
            name: 'hello.txt',
            ciphertextSize: enc.ciphertext.byteLength,
            expiresAt: '2099-01-01T00:00:00Z',
            downloadUrl: 'https://storage.public-cdn.io/blob',
          };
        }
        return new Response(enc.ciphertext, { status: 200 });
      },
      { withConfig: false },
    );
    expect(sgFile.exitCode).toBe(0);
    expect(await readFile(tmpOut, 'utf8')).toBe('hello shared world\n');
  });

  it('share get --api retrieves a public share without reading local credentials', async () => {
    const driveKey = generateDriveKey();
    const enc = await encryptFile(new TextEncoder().encode('public share\n'), driveKey);
    const fileKey = await unwrapFileKey(enc.wrappedKey, driveKey);
    const shareUrl = `https://x.test/s/${SHARE_ID}#k=${fileKey}`;
    // A malformed credentials bundle would make loadConfig throw; an explicit --api must
    // drive share trust policy BEFORE any config or credential loading, so public
    // retrieval still succeeds. Without the flag the same bundle must fail closed.
    const respond = (path: string) => {
      if (path === `/api/shares/${SHARE_ID}`) {
        return {
          name: 'hello.txt',
          ciphertextSize: enc.ciphertext.byteLength,
          expiresAt: '2099-01-01T00:00:00Z',
          downloadUrl: 'https://storage.public-cdn.io/blob',
        };
      }
      return new Response(enc.ciphertext, { status: 200 });
    };
    const env = { AGENT_DRIVE_CREDENTIALS: 'adcred1.not-a-real-bundle' };
    const flagged = await runCli(
      ['share', 'get', shareUrl, '--api', 'https://api.test/api'],
      respond,
      {
        withConfig: false,
        env,
      },
    );
    expect(flagged.exitCode).toBe(0);
    expect(flagged.out).toBe('public share\n');
    const unflagged = await runCli(['share', 'get', shareUrl], respond, {
      withConfig: false,
      env,
    });
    expect(unflagged.exitCode).not.toBe(0);
  });

  it('share get honors AGENT_DRIVE_API_URL without reading local credentials', async () => {
    const driveKey = generateDriveKey();
    const enc = await encryptFile(new TextEncoder().encode('env share\n'), driveKey);
    const fileKey = await unwrapFileKey(enc.wrappedKey, driveKey);
    const shareUrl = `https://x.test/s/${SHARE_ID}#k=${fileKey}`;
    // An explicit AGENT_DRIVE_API_URL is an origin override exactly like --api: it must
    // drive share trust policy BEFORE config or credential loading, so a malformed
    // unrelated bundle cannot block public retrieval. With no override the same bundle
    // must still fail closed through the normal resolution path.
    const respond = (path: string) => {
      if (path === `/api/shares/${SHARE_ID}`) {
        return {
          name: 'hello.txt',
          ciphertextSize: enc.ciphertext.byteLength,
          expiresAt: '2099-01-01T00:00:00Z',
          downloadUrl: 'https://storage.public-cdn.io/blob',
        };
      }
      return new Response(enc.ciphertext, { status: 200 });
    };
    const env = {
      AGENT_DRIVE_CREDENTIALS: 'adcred1.not-a-real-bundle',
      AGENT_DRIVE_API_URL: 'https://api.test/api',
    };
    const overridden = await runCli(['share', 'get', shareUrl], respond, {
      withConfig: false,
      env,
    });
    expect(overridden.exitCode).toBe(0);
    expect(overridden.out).toBe('env share\n');
    const unoverridden = await runCli(['share', 'get', shareUrl], respond, {
      withConfig: false,
      env: { AGENT_DRIVE_CREDENTIALS: 'adcred1.not-a-real-bundle' },
    });
    expect(unoverridden.exitCode).not.toBe(0);
  });

  it('supports pull / get -r (with --dry-run and --overwrite) and rm -r (with --dry-run)', async () => {
    const driveKey = generateDriveKey();
    const enc1 = await encryptFile(new TextEncoder().encode('one'), driveKey);
    const enc2 = await encryptFile(new TextEncoder().encode('two'), driveKey);
    const destDir = await mkdtemp(join(tmpdir(), 'agent-drive-pull-'));
    dirs.push(destDir);
    await writeFile(join(destDir, 'a.txt'), 'existing');

    const handler = (path: string, _init?: RequestInit, search?: string, rawUrl?: string) => {
      if (path === `drives/${A}/list`) {
        return {
          items: [
            {
              id: 'f1',
              path: '/docs/a.txt',
              version_id: 'v1',
              ciphertext_size: enc1.ciphertext.byteLength,
            },
            {
              id: 'f2',
              path: '/docs/sub/b.txt',
              version_id: 'v2',
              ciphertext_size: enc2.ciphertext.byteLength,
            },
          ],
          nextCursor: null,
        };
      }
      if (path === `drives/${A}/get` && search?.includes('a.txt')) {
        return {
          id: 'v1',
          path: '/docs/a.txt',
          wrappedKey: enc1.wrappedKey,
          ciphertextSize: enc1.ciphertext.byteLength,
          downloadUrl: 'https://storage.test/a',
        };
      }
      if (path === `drives/${A}/get` && search?.includes('b.txt')) {
        return {
          id: 'v2',
          path: '/docs/sub/b.txt',
          wrappedKey: enc2.wrappedKey,
          ciphertextSize: enc2.ciphertext.byteLength,
          downloadUrl: 'https://storage.test/b',
        };
      }
      if (rawUrl === 'https://storage.test/a')
        return new Response(enc1.ciphertext, { status: 200 });
      if (rawUrl === 'https://storage.test/b')
        return new Response(enc2.ciphertext, { status: 200 });
      if (path === `drives/${A}/delete`) return { id: 'f', path: '/docs/a.txt', deleted_at: 'now' };
      return {};
    };

    const dry = await runCli(['pull', '/docs', destDir, '--dry-run'], handler, { driveKey });
    expect(dry.exitCode).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({
      dryRun: true,
      wouldDownload: ['/docs/a.txt', '/docs/sub/b.txt'],
      count: 2,
    });

    // Without --overwrite, existing a.txt is skipped and sub/b.txt is downloaded.
    const pulled = await runCli(['get', '-r', '/docs', destDir], handler, { driveKey });
    expect(pulled.exitCode).toBe(0);
    expect(JSON.parse(pulled.out)).toMatchObject({ downloaded: 1, skipped: 1, failed: 0 });
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('existing');
    expect(await readFile(join(destDir, 'sub', 'b.txt'), 'utf8')).toBe('two');

    // rm -r --dry-run previews without deleting.
    const rmDry = await runCli(['rm', '-r', '/docs', '--dry-run'], handler, { driveKey });
    expect(rmDry.exitCode).toBe(0);
    expect(JSON.parse(rmDry.out)).toMatchObject({
      dryRun: true,
      wouldDelete: ['/docs/a.txt', '/docs/sub/b.txt'],
    });
    expect(rmDry.calls.some((c) => c.path.endsWith('/delete'))).toBe(false);

    // rm -r deletes both files.
    const rmReal = await runCli(['rm', '-r', '/docs'], handler, { driveKey });
    expect(rmReal.exitCode).toBe(0);
    expect(JSON.parse(rmReal.out)).toMatchObject({ deleted: 2, failed: 0 });
  });

  it('exposes list_drives, stat, share_list, share_revoke, and trash in MCP', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const path = parsed.pathname.replace('/api/v1/', '');
        if (path === 'drives')
          return new Response(
            JSON.stringify({ items: [{ id: A, name: 'main' }], nextCursor: null }),
          );
        if (path === `drives/${A}/get`)
          return new Response(JSON.stringify({ id: 'v1', path: '/a.md', plaintextSize: 5 }));
        if (path === `drives/${A}/shares` && (init?.method ?? 'GET') === 'GET')
          return new Response(
            JSON.stringify({ items: [{ id: SHARE_ID, path: '/a.md' }], nextCursor: null }),
          );
        if (path === `drives/${A}/shares/${SHARE_ID}` && init?.method === 'DELETE')
          return new Response(JSON.stringify({ id: SHARE_ID, revokedAt: 'now' }));
        if (path === `drives/${A}/trash`)
          return new Response(
            JSON.stringify({
              items: [{ id: 'f1', path: '/old.md', deletedAt: 'now' }],
              nextCursor: null,
            }),
          );
        return new Response(JSON.stringify({}));
      }),
    );
    const server = createMcpServer(
      new AgentDriveClient({
        apiUrl: 'https://x.test/api',
        apiKey: 'tok',
        driveKey: generateDriveKey(),
      }),
      () => A,
    );
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st);
      await client.connect(ct);
      const drivesRes = await client.callTool({ name: 'list_drives', arguments: {} });
      expect(
        JSON.parse((drivesRes.content as Array<{ text: string }>)[0]!.text).items[0].name,
      ).toBe('main');

      const statRes = await client.callTool({ name: 'stat', arguments: { path: '/a.md' } });
      expect(JSON.parse((statRes.content as Array<{ text: string }>)[0]!.text).data.id).toBe('v1');

      const slRes = await client.callTool({ name: 'share_list', arguments: { path: '/a.md' } });
      expect(JSON.parse((slRes.content as Array<{ text: string }>)[0]!.text).data.items[0].id).toBe(
        SHARE_ID,
      );

      const srRes = await client.callTool({
        name: 'share_revoke',
        arguments: { shareId: SHARE_ID },
      });
      expect(JSON.parse((srRes.content as Array<{ text: string }>)[0]!.text).data.revokedAt).toBe(
        'now',
      );

      const trRes = await client.callTool({ name: 'trash', arguments: {} });
      expect(
        JSON.parse((trRes.content as Array<{ text: string }>)[0]!.text).data.items[0].path,
      ).toBe('/old.md');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('share get interrupts', () => {
  // The download is replaced by a stand-in that delivers the signal to the command's OWN
  // handler (never to the test runner's), then behaves as the real download does.
  function mockDownload(
    signalName: 'SIGINT' | 'SIGTERM',
    after: (signal: AbortSignal) => Promise<never>,
  ) {
    const before = new Set(process.listeners(signalName));
    const seen: { signal?: AbortSignal | undefined } = {};
    vi.doMock('./share-download.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./share-download.js')>()),
      downloadShareToFile: async (
        _url: string,
        _out: string,
        options: { signal?: AbortSignal },
      ) => {
        seen.signal = options.signal;
        const handlers = process.listeners(signalName).filter((l) => !before.has(l));
        expect(handlers).toHaveLength(1);
        (handlers[0] as (name: string) => void)(signalName);
        return await after(options.signal!);
      },
    }));
    return { before, seen };
  }
  const shareUrl = `https://x.test/s/${SHARE_ID}#k=${'A'.repeat(43)}`;

  it('aborts the download on SIGINT, exits 130 quietly, and removes its handlers', async () => {
    const { before, seen } = mockDownload('SIGINT', async (signal) => {
      // The real download rejects with the abort reason once its cleanup finished.
      throw signal.reason;
    });
    try {
      const r = await runCli(['share', 'get', shareUrl, 'out.bin'], undefined, {
        withConfig: false,
      });
      expect(seen.signal?.aborted).toBe(true);
      expect(r.exitCode).toBe(130);
      expect(r.err).toBe('');
      expect(new Set(process.listeners('SIGINT'))).toEqual(before);
    } finally {
      vi.doUnmock('./share-download.js');
    }
  });

  it('still reports a cleanup failure during SIGTERM, with exit status 143', async () => {
    mockDownload('SIGTERM', async () => {
      throw new Error(
        'Download failed and the plaintext staging directory could not be fully removed: /tmp/x.',
      );
    });
    try {
      const r = await runCli(['share', 'get', shareUrl, 'out.bin'], undefined, {
        withConfig: false,
      });
      expect(r.exitCode).toBe(143);
      expect(r.err).toContain('could not be fully removed: /tmp/x.');
    } finally {
      vi.doUnmock('./share-download.js');
    }
  });
});
