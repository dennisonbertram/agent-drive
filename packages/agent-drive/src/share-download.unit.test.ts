import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { EventEmitter, getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seal } from './crypto-format.js';
import { encodeBase64Url } from './crypto.js';
import {
  downloadShareToFile,
  downloadShareToStream,
  downloadShareToText,
  createCipherTransport,
  CIPHER_BODY_IDLE_TIMEOUT_MS,
  CIPHER_CONNECT_TIMEOUT_MS,
  CIPHER_RESPONSE_HEADER_TIMEOUT_MS,
  parseShareUrl,
  type CipherLookupAll,
  type CipherTransport,
  type CipherTransportDeps,
} from './share-download.js';

// Distinct HTTPS ciphertext origins now fetch through a pinned-DNS https.request transport
// rather than fetch. Route it back through the same fetch stub: DNS resolves to a fixed
// public address, and the Response body is adapted into a lazy Node stream (highWaterMark 0
// reads only on demand) so ciphertext pull timing — backpressure, aborts, cleanup — is
// preserved exactly.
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
          // 'close' only fires on a later tick, which lands after the caller's rejection
          // has already propagated. Propagate cancellation synchronously through destroy
          // so source-stream cancel observers see it before the download promise settles.
          const destroy = res.destroy.bind(res);
          res.destroy = ((error?: Error | null) => {
            void reader?.cancel().catch(() => undefined);
            return destroy(error ?? undefined);
          }) as typeof res.destroy;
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

// Lets a test swap the staging directory in the exact window between the private-directory
// helper's verification and share-download's open() of payload.bin. Inert unless a test
// installs the hook.
const privateDirectoryHooks = vi.hoisted(() => ({
  // Fires after ciphertext egress began and the directory marker exists, immediately before
  // the staging directory is created.
  beforeEnsure: undefined as undefined | ((path: string) => void | Promise<void>),
  afterEnsure: undefined as undefined | ((path: string) => void | Promise<void>),
}));

vi.mock('./private-directory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./private-directory.js')>();
  return {
    ...actual,
    ensurePrivateDirectory: async (path: string) => {
      await privateDirectoryHooks.beforeEnsure?.(path);
      const info = await actual.ensurePrivateDirectory(path);
      await privateDirectoryHooks.afterEnsure?.(path);
      return info;
    },
  };
});

// Fires after a successful hard-link publication so a test can act in the exact window
// between link() and the post-publication inode check. Inert unless a test arms it; the
// hard-link support probe uses a different target name and is ignored by the hooks below.
const publicationHooks = vi.hoisted(() => ({
  afterLink: undefined as undefined | ((newPath: string) => void | Promise<void>),
  beforeLink: undefined as
    | ((existingPath: string, newPath: string) => void | Promise<void>)
    | undefined,
}));

// Lets a test wrap the payload FileHandle (e.g. spy on close) in the window right after
// open() returns it. Inert unless a test arms it.
const fileHandleHooks = vi.hoisted(() => ({
  afterOpen: undefined as
    | ((path: string, handle: { close: () => Promise<void> }) => void | Promise<void>)
    | undefined,
}));

// Deterministic barrier at a real seam: holds the FIRST plaintext write to payload.bin. When
// `writing` resolves (with the payload path), staging is created, verified, and open, and the
// download is blocked before publication until the test calls release(). No timing sleeps.
function holdFirstPayloadWrite() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached!: (path: string) => void;
  const writing = new Promise<string>((resolve) => (reached = resolve));
  fileHandleHooks.afterOpen = (path, handle) => {
    if (!path.endsWith('payload.bin')) return;
    const target = handle as unknown as { write: (...args: unknown[]) => Promise<unknown> };
    const original = target.write.bind(target);
    let held = false;
    target.write = async (...args: unknown[]) => {
      if (!held) {
        held = true;
        reached(path);
        await released;
      }
      return await original(...args);
    };
  };
  return { writing, release };
}

// Lets a test make one unlink() fail (e.g. the directory marker's). Inert unless armed.
const unlinkHooks = vi.hoisted(() => ({
  beforeUnlink: undefined as undefined | ((path: string) => void | Promise<void>),
  // Lets a test make one lstat() fail with a non-ENOENT error. Inert unless armed.
  beforeLstat: undefined as undefined | ((path: string) => void | Promise<void>),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    unlink: (async (path: Parameters<typeof actual.unlink>[0]) => {
      await unlinkHooks.beforeUnlink?.(String(path));
      await actual.unlink(path);
    }) as typeof actual.unlink,
    lstat: (async (path: Parameters<typeof actual.lstat>[0], options?: { bigint?: boolean }) => {
      await unlinkHooks.beforeLstat?.(String(path));
      return await actual.lstat(path, options as never);
    }) as typeof actual.lstat,
    link: (async (
      existingPath: Parameters<typeof actual.link>[0],
      newPath: Parameters<typeof actual.link>[1],
    ) => {
      await publicationHooks.beforeLink?.(String(existingPath), String(newPath));
      await actual.link(existingPath, newPath);
      await publicationHooks.afterLink?.(String(newPath));
    }) as typeof actual.link,
    open: (async (
      path: Parameters<typeof actual.open>[0],
      flags?: Parameters<typeof actual.open>[1],
      mode?: Parameters<typeof actual.open>[2],
    ) => {
      const handle = await actual.open(path, flags, mode);
      await fileHandleHooks.afterOpen?.(String(path), handle);
      return handle;
    }) as typeof actual.open,
  };
});

const getRandomValues = <T extends Uint8Array>(array: T) => webcrypto.getRandomValues(array);
const SHARE_ID = 'abcdefghijklmnopqrstuv';
const dirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  privateDirectoryHooks.beforeEnsure = undefined;
  privateDirectoryHooks.afterEnsure = undefined;
  publicationHooks.afterLink = undefined;
  publicationHooks.beforeLink = undefined;
  fileHandleHooks.afterOpen = undefined;
  unlinkHooks.beforeUnlink = undefined;
  unlinkHooks.beforeLstat = undefined;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-share-'));
  dirs.push(dir);
  return dir;
}

function shareKey() {
  return encodeBase64Url(getRandomValues(new Uint8Array(32)));
}

async function fixture(plaintext: string | Uint8Array) {
  const fileKeyBytes = getRandomValues(new Uint8Array(32));
  const fileKey = encodeBase64Url(fileKeyBytes);
  const bytes = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : plaintext;
  const ciphertext = await seal(bytes, fileKeyBytes, getRandomValues(new Uint8Array(8)));
  return { fileKey, ciphertext, url: `https://x.test/s/${SHARE_ID}#k=${fileKey}` };
}

function metadataBody(ciphertextSize: number, downloadUrl: string, name = 'report.txt') {
  return {
    name,
    ciphertextSize,
    expiresAt: '2027-01-01T00:00:00.000Z',
    downloadUrl,
  };
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A ciphertext response whose body stays open until cancelled, with a cancel spy. */
function openCipherBody(ciphertext: Uint8Array) {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(ciphertext);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(stream, { status: 200 }), state };
}

type FetchCall = { url: string; init: RequestInit | undefined };

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      return handler(url, init);
    }),
  );
  return calls;
}

function okShareFetch(
  ciphertext: Uint8Array,
  options: { downloadUrl?: string; ciphertextSize?: number; body?: () => Response } = {},
) {
  const downloadUrl =
    options.downloadUrl ?? 'https://storage.public-cdn.io/bucket/object?X-Amz-Signature=abc';
  return stubFetch((url) => {
    if (url.includes('/api/shares/')) {
      if (url.includes('metadataOnly=1'))
        return json(200, { ciphertextSize: options.ciphertextSize ?? ciphertext.length });
      return json(200, metadataBody(options.ciphertextSize ?? ciphertext.length, downloadUrl));
    }
    return options.body?.() ?? new Response(new Uint8Array(ciphertext), { status: 200 });
  });
}

describe('parseShareUrl', () => {
  it('accepts an https share URL and a bare id with an https API fallback', async () => {
    const { url } = await fixture('x');
    const parsed = parseShareUrl(url);
    expect(parsed.origin).toBe('https://x.test');
    expect(parsed.shareId).toBe(SHARE_ID);
    const bare = parseShareUrl(`${SHARE_ID}#k=${shareKey()}`, 'https://api.test/api');
    expect(bare.origin).toBe('https://api.test');
  });

  it('rejects plaintext http share URLs outside exact loopback', async () => {
    const { fileKey } = await fixture('x');
    expect(() => parseShareUrl(`http://evil.test/s/${SHARE_ID}#k=${fileKey}`)).toThrow(/HTTPS/u);
    expect(() => parseShareUrl(`${SHARE_ID}#k=${fileKey}`, 'http://evil.test/api')).toThrow(
      /HTTPS/u,
    );
  });

  it('allows exact loopback http for development', async () => {
    const { fileKey } = await fixture('x');
    for (const origin of ['http://127.0.0.1:3100', 'http://localhost:3100', 'http://[::1]:3100']) {
      const parsed = parseShareUrl(`${origin}/s/${SHARE_ID}#k=${fileKey}`);
      expect(parsed.origin).toBe(origin);
    }
    const bare = parseShareUrl(`${SHARE_ID}#k=${fileKey}`, 'http://127.0.0.1:3100/api');
    expect(bare.origin).toBe('http://127.0.0.1:3100');
  });

  it('rejects credentials, bad paths, and malformed fragments', async () => {
    const { fileKey } = await fixture('x');
    expect(() => parseShareUrl(`https://user:pass@x.test/s/${SHARE_ID}#k=${fileKey}`)).toThrow(
      /credentials/u,
    );
    expect(() => parseShareUrl(`https://x.test/files/${SHARE_ID}#k=${fileKey}`)).toThrow(
      /share URL path/u,
    );
    expect(() => parseShareUrl(`https://x.test/s/${SHARE_ID}`)).toThrow(
      /missing the decryption key/u,
    );
    expect(() => parseShareUrl(`https://x.test/s/${SHARE_ID}#k=${fileKey}&x=1`)).toThrow(
      /fragment/u,
    );
    expect(() => parseShareUrl(`https://x.test/s/${SHARE_ID}#x=1&k=${fileKey}`)).toThrow(
      /fragment/u,
    );
  });
});

describe('share download URL policy', () => {
  it('accepts a distinct presigned HTTPS storage origin', async () => {
    const { url, ciphertext } = await fixture('hello share');
    const calls = okShareFetch(ciphertext);
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    const result = await downloadShareToFile(url, out);
    expect(result.bytes).toBe(11);
    expect(await readFile(out, 'utf8')).toBe('hello share');
    const cipherCall = calls.find(
      (c) => c.url === 'https://storage.public-cdn.io/bucket/object?X-Amz-Signature=abc',
    );
    expect(cipherCall?.init?.redirect).toBe('error');
    expect(calls.find((c) => c.url.includes('/api/shares/'))?.init?.redirect).toBe('error');
  });

  it('accepts an exact loopback http storage URL only for a loopback share origin', async () => {
    const { fileKey, ciphertext } = await fixture('dev');
    const loopbackUrl = `http://127.0.0.1:3100/s/${SHARE_ID}#k=${fileKey}`;
    okShareFetch(ciphertext, {
      downloadUrl: 'http://127.0.0.1:9000/agent-drive-local/key?X-Amz-Signature=abc',
    });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    // The configured loopback API makes the share origin trusted; the storage origin is a
    // different loopback port, which loopback development also trusts. Private destinations
    // are the one case the pinned transport cannot serve, so neither hop may use it.
    const transport: CipherTransport = async () => {
      throw new Error('loopback development must not use the pinned transport');
    };
    await downloadShareToFile(loopbackUrl, out, {
      apiUrl: 'http://127.0.0.1:3100/api',
      cipherTransport: transport,
    });
    expect(await readFile(out, 'utf8')).toBe('dev');
    // The same storage URL is a plaintext downgrade when the share API is remote HTTPS.
    const httpsUrl = `https://x.test/s/${SHARE_ID}#k=${fileKey}`;
    const calls = okShareFetch(ciphertext, {
      downloadUrl: 'http://127.0.0.1:9000/agent-drive-local/key?X-Amz-Signature=abc',
    });
    await expect(downloadShareToFile(httpsUrl, join(dir, 'out2.txt'))).rejects.toThrow();
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
  });

  it('requires the share metadata source to exact-match the configured API origin', async () => {
    const { fileKey, ciphertext } = await fixture('port mismatch');
    // A configured loopback API must not make ANY loopback port a trusted metadata
    // source: only the API's own origin is. A share link naming another loopback port is
    // untrusted, and plaintext HTTP to it is refused before any egress.
    const shareUrl = `http://127.0.0.1:9999/s/${SHARE_ID}#k=${fileKey}`;
    const calls = stubFetch(() => {
      throw new Error('metadata fetch must not run for an untrusted share origin');
    });
    const dir = await tempDir();
    await expect(
      downloadShareToFile(shareUrl, join(dir, 'out.txt'), {
        apiUrl: 'http://127.0.0.1:3100/api',
      }),
    ).rejects.toThrow(/HTTPS/u);
    expect(calls).toHaveLength(0);
    // The same mismatch over HTTPS stays untrusted: metadata rides the pinned transport
    // with NO private-address exemption, and the loopback ciphertext destination is
    // refused pre-egress — the cross-port exception belongs to storage only, and only
    // behind a trusted metadata source.
    const httpsShareUrl = `https://127.0.0.1:9999/s/${SHARE_ID}#k=${fileKey}`;
    const seen: Array<{ href: string; allowPrivate?: boolean; atMostOnce?: boolean }> = [];
    const transport: CipherTransport = async (target, _signal, options) => {
      seen.push({
        href: target.href,
        ...(options?.allowPrivateAddresses !== undefined
          ? { allowPrivate: options.allowPrivateAddresses }
          : {}),
        ...(options?.sendAtMostOnce !== undefined ? { atMostOnce: options.sendAtMostOnce } : {}),
      });
      return {
        ok: true,
        status: 200,
        body: json(200, metadataBody(ciphertext.length, 'https://127.0.0.1:9999/dl?sig=1')).body,
      };
    };
    stubFetch(() => {
      throw new Error('plain fetch must not carry an untrusted share origin');
    });
    await expect(
      downloadShareToFile(httpsShareUrl, join(dir, 'out2.txt'), {
        apiUrl: 'http://127.0.0.1:3100/api',
        cipherTransport: transport,
      }),
    ).rejects.toThrow(/public HTTPS origin/u);
    // The metered metadata GET is always marked send-at-most-once.
    expect(seen).toEqual([
      { href: 'https://127.0.0.1:9999/api/shares/abcdefghijklmnopqrstuv', atMostOnce: true },
    ]);
  });

  it.each([
    ['plaintext downgrade', 'http://storage.public-cdn.io/bucket/object'],
    ['loopback downgrade', 'http://127.0.0.1:9000/bucket/object'],
    ['credentials', 'https://user:pass@storage.public-cdn.io/bucket/object'],
    ['malformed', 'not a url'],
    ['non-http scheme', 'ftp://storage.public-cdn.io/bucket/object'],
  ])('rejects a %s downloadUrl before ciphertext egress', async (_label, downloadUrl) => {
    const { url, ciphertext } = await fixture('x');
    const calls = okShareFetch(ciphertext, { downloadUrl });
    const dir = await tempDir();
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow();
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
  });

  it('rejects a redirect on either hop', async () => {
    const { url, ciphertext } = await fixture('x');
    // redirect: 'error' makes fetch itself reject a 3xx; a mock honoring it proves the option
    // is what protects the hop, and a bare 3xx response still fails closed.
    const calls = stubFetch((u) =>
      u.includes('/api/shares/') ? json(302, {}) : new Response(ciphertext, { status: 302 }),
    );
    const dir = await tempDir();
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow();
    expect(calls.every((c) => c.init?.redirect === 'error')).toBe(true);
  });

  it.each([
    'https://192.168.1.1/bucket/object',
    'https://10.0.0.1/bucket/object',
    'https://127.0.0.1/bucket/object',
    'https://169.254.169.254/latest/meta-data',
    'https://0.0.0.0/bucket/object',
    'https://224.0.0.1/bucket/object',
    'https://198.18.0.1/bucket/object',
    'https://192.0.2.10/bucket/object',
    'https://[::1]/bucket/object',
    'https://[fd00::1]/bucket/object',
    'https://[fe80::1]/bucket/object',
    'https://[::ffff:192.168.1.1]/bucket/object',
    'https://[64:ff9b::192.168.1.1]/bucket/object',
    // Reserved IETF space outside global unicast 2000::/3.
    'https://[200::1]/bucket/object',
    'https://[4000::1]/bucket/object',
    // NAT64 is global only as the exact well-known 64:ff9b::/96 prefix.
    'https://[64:ff9b:1::1]/bucket/object',
    'https://[64:ff9b:0:1::]/bucket/object',
    // Inside 2000::/3 but not IANA-allocated: reserved for future allocation, so they fail
    // closed even though the coarse global-unicast mask would have admitted them.
    'https://[3000::1]/bucket/object',
    'https://[2d00::1]/bucket/object',
    'https://[3f00::1]/bucket/object',
    // An unallocated gap between the allocated 2001:0e00::/23 and 2001:1200::/23 blocks.
    'https://[2001:1000::1]/bucket/object',
    'https://storage.local/bucket/object',
    'https://minio.internal/bucket/object',
    'https://nas.lan/bucket/object',
    'https://printer/bucket/object',
    // Reserved for documentation/testing (RFC 2606/6761): never a real storage destination.
    'https://storage.test/bucket/object',
    'https://files.example/bucket/object',
    'https://mirror.invalid/bucket/object',
    'https://cdn.example.com/bucket/object',
  ])('rejects private or local storage origin %s before ciphertext egress', async (downloadUrl) => {
    const { url, ciphertext } = await fixture('x');
    const calls = okShareFetch(ciphertext, { downloadUrl });
    const dir = await tempDir();
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow(
      /public HTTPS origin/u,
    );
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
  });

  it('allows a public IP-literal storage origin', async () => {
    const { url, ciphertext } = await fixture('ip literal');
    okShareFetch(ciphertext, { downloadUrl: 'https://93.184.216.34/bucket/object?sig=1' });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(url, out);
    expect(await readFile(out, 'utf8')).toBe('ip literal');
  });

  it.each([
    ['Cloudflare', 'https://[2606:4700:4700::1111]/bucket/object?sig=1'],
    ['Google DNS', 'https://[2001:4860:4860::8888]/bucket/object?sig=1'],
  ])('allows a public IPv6 storage origin (%s)', async (_label, downloadUrl) => {
    const { url, ciphertext } = await fixture(`v6 ${_label}`);
    okShareFetch(ciphertext, { downloadUrl });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(url, out);
    expect(await readFile(out, 'utf8')).toBe(`v6 ${_label}`);
  });

  it.each([
    ['IPv4-mapped', 'https://[::ffff:93.184.216.34]/bucket/object'],
    ['well-known NAT64', 'https://[64:ff9b::93.184.216.34]/bucket/object'],
    ['6to4', 'https://[2002:5db8:d822::]/bucket/object'],
  ])('allows a public embedded IPv4 storage origin (%s)', async (_label, downloadUrl) => {
    const { url, ciphertext } = await fixture(`v6 ${_label}`);
    okShareFetch(ciphertext, { downloadUrl });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(url, out);
    expect(await readFile(out, 'utf8')).toBe(`v6 ${_label}`);
  });

  it('allows the configured share origin itself even on a loopback https origin', async () => {
    const { fileKey, ciphertext } = await fixture('secure dev');
    // The share origin is the configured API origin; private-destination policy applies only
    // to origins outside the trusted configuration.
    const shareUrl = `https://127.0.0.1:8443/s/${SHARE_ID}#k=${fileKey}`;
    okShareFetch(ciphertext, { downloadUrl: 'https://127.0.0.1:8443/s3/key?sig=1' });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(shareUrl, out, { apiUrl: 'https://127.0.0.1:8443/api' });
    expect(await readFile(out, 'utf8')).toBe('secure dev');
  });

  it('pins every server-supplied URL for an untrusted share origin, even its own', async () => {
    const { fileKey, ciphertext } = await fixture('pinned all');
    // The share link names an origin that is NOT the configured API: neither the metadata
    // endpoint nor a ciphertext URL on that same origin may bypass the pinned transport.
    const shareUrl = `https://untrusted-cdn.io/s/${SHARE_ID}#k=${fileKey}`;
    const seen: string[] = [];
    const transport: CipherTransport = async (target) => {
      seen.push(target.href);
      if (target.pathname.includes('/api/shares/'))
        return {
          ok: true,
          status: 200,
          body: json(
            200,
            metadataBody(ciphertext.length, 'https://untrusted-cdn.io/bucket/object?sig=1'),
          ).body,
        };
      return { ok: true, status: 200, body: new Response(ciphertext).body };
    };
    stubFetch(() => {
      throw new Error('plain fetch must not carry an untrusted share origin');
    });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(shareUrl, out, { cipherTransport: transport });
    expect(await readFile(out, 'utf8')).toBe('pinned all');
    expect(seen).toEqual([
      'https://untrusted-cdn.io/api/shares/abcdefghijklmnopqrstuv',
      'https://untrusted-cdn.io/bucket/object?sig=1',
    ]);
  });

  it('pins requests to a trusted configured PUBLIC origin instead of plain-fetching', async () => {
    const { fileKey, ciphertext } = await fixture('trusted public');
    // The share origin IS the configured API origin, but it is public HTTPS: trust exempts
    // private access only — every server-supplied URL is still DNS-pinned.
    const shareUrl = `https://api.agentdrive.io/s/${SHARE_ID}#k=${fileKey}`;
    const seen: string[] = [];
    const transport: CipherTransport = async (target) => {
      seen.push(target.href);
      if (target.pathname.includes('/api/shares/'))
        return {
          ok: true,
          status: 200,
          body: json(
            200,
            metadataBody(ciphertext.length, 'https://api.agentdrive.io/bucket/object?sig=1'),
          ).body,
        };
      return { ok: true, status: 200, body: new Response(ciphertext).body };
    };
    stubFetch(() => {
      throw new Error('plain fetch must not carry a public-origin request');
    });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(shareUrl, out, {
      apiUrl: 'https://api.agentdrive.io/api',
      cipherTransport: transport,
    });
    expect(await readFile(out, 'utf8')).toBe('trusted public');
    expect(seen).toEqual([
      'https://api.agentdrive.io/api/shares/abcdefghijklmnopqrstuv',
      'https://api.agentdrive.io/bucket/object?sig=1',
    ]);
  });

  it('never lets an untrusted share inherit the configured loopback API private access', async () => {
    const { fileKey, ciphertext } = await fixture('ssrf attempt');
    // The configured API is loopback HTTP, which makes loopback destinations trusted — but
    // ONLY through a trusted share source. A remote HTTPS share is untrusted, so its
    // server-supplied ciphertext URL must not reach a private destination via that
    // exemption: plaintext HTTP to anywhere is refused before any egress.
    const shareUrl = `https://untrusted-cdn.io/s/${SHARE_ID}#k=${fileKey}`;
    const calls = okShareFetch(ciphertext, {
      downloadUrl: 'http://127.0.0.1:9999/internal-admin',
    });
    const dir = await tempDir();
    await expect(
      downloadShareToFile(shareUrl, join(dir, 'out.txt'), {
        apiUrl: 'http://127.0.0.1:3100/api',
      }),
    ).rejects.toThrow(/HTTPS/u);
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
  });

  it('pins private HTTPS resolution only when share source and API origin are both trusted', async () => {
    const { fileKey, ciphertext } = await fixture('private pinned');
    // The configured API itself lives on a private HTTPS origin: the share on that same
    // origin is trusted, so both hops may resolve private addresses — still DNS-pinned,
    // with the original hostname carried for SNI/Host.
    const shareUrl = `https://192.168.1.10:8443/s/${SHARE_ID}#k=${fileKey}`;
    const seen: Array<{ href: string; allowPrivate?: boolean }> = [];
    const transport: CipherTransport = async (target, _signal, options) => {
      seen.push({
        href: target.href,
        ...(options?.allowPrivateAddresses !== undefined
          ? { allowPrivate: options.allowPrivateAddresses }
          : {}),
      });
      if (target.pathname.includes('/api/shares/'))
        return {
          ok: true,
          status: 200,
          body: json(200, metadataBody(ciphertext.length, 'https://192.168.1.10:8443/dl?sig=1'))
            .body,
        };
      return { ok: true, status: 200, body: new Response(ciphertext).body };
    };
    stubFetch(() => {
      throw new Error('plain fetch must not carry HTTPS requests');
    });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(shareUrl, out, {
      apiUrl: 'https://192.168.1.10:8443/api',
      cipherTransport: transport,
    });
    expect(await readFile(out, 'utf8')).toBe('private pinned');
    expect(seen).toEqual([
      {
        href: 'https://192.168.1.10:8443/api/shares/abcdefghijklmnopqrstuv',
        allowPrivate: true,
      },
      { href: 'https://192.168.1.10:8443/dl?sig=1', allowPrivate: true },
    ]);
  });

  it('rejects a private HTTPS ciphertext URL supplied by an untrusted share', async () => {
    const { fileKey, ciphertext } = await fixture('untrusted private');
    // Same private destination as the trusted case, but the share source is untrusted:
    // the API's private-HTTPS exception must not leak to it.
    const shareUrl = `https://untrusted-cdn.io/s/${SHARE_ID}#k=${fileKey}`;
    const seen: string[] = [];
    const transport: CipherTransport = async (target) => {
      seen.push(target.href);
      if (target.pathname.includes('/api/shares/'))
        return {
          ok: true,
          status: 200,
          body: json(200, metadataBody(ciphertext.length, 'https://192.168.1.10:8443/dl?sig=1'))
            .body,
        };
      return { ok: true, status: 200, body: new Response(ciphertext).body };
    };
    const dir = await tempDir();
    await expect(
      downloadShareToFile(shareUrl, join(dir, 'out.txt'), { cipherTransport: transport }),
    ).rejects.toThrow(/public HTTPS origin/u);
    // Only the metadata hop ran; the private ciphertext destination was refused pre-egress.
    expect(seen).toEqual(['https://untrusted-cdn.io/api/shares/abcdefghijklmnopqrstuv']);
  });

  it.each([204, 205])(
    'cancels the discarded transport body on a %i metadata status',
    async (status) => {
      const { fileKey, ciphertext } = await fixture('bodyless');
      const shareUrl = `https://x.test/s/${SHARE_ID}#k=${fileKey}`;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{}'));
        },
        cancel() {
          cancelled = true;
        },
      });
      const transport: CipherTransport = async (target) => {
        if (target.pathname.includes('/api/shares/')) return { ok: true, status, body };
        return { ok: true, status: 200, body: new Response(ciphertext).body };
      };
      const dir = await tempDir();
      // The null-body status rebuilds the reply without the stream: the transport body
      // must be cancelled, not dropped.
      await expect(
        downloadShareToFile(shareUrl, join(dir, 'out.txt'), { cipherTransport: transport }),
      ).rejects.toThrow(/incomplete share metadata/u);
      expect(cancelled).toBe(true);
    },
  );
});

describe('pinned cipher transport', () => {
  const cipherUrl = new URL('https://storage.public-cdn.io/bucket/object?X-Amz-Signature=abc');

  type FakeRequest = {
    calls: Array<{ url: unknown; options: Record<string, unknown> }>;
    respond: (res: unknown) => void;
    request: NonNullable<CipherTransportDeps['request']>;
  };

  // A minimal https.request stand-in: records the call, hands the test a way to answer with a
  // fake IncomingMessage, and exposes the request object for destroy/error assertions.
  function fakeRequest() {
    const state: FakeRequest & {
      reqs: Array<EventEmitter & { end: () => void; destroy: (e?: unknown) => void }>;
    } = {
      calls: [],
      reqs: [],
      respond: () => undefined,
      request: ((url: unknown, options: unknown, callback?: unknown) => {
        const respond = (typeof options === 'function' ? options : callback) as (
          res: unknown,
        ) => void;
        state.calls.push({ url, options: options as Record<string, unknown> });
        state.respond = respond;
        const req = new EventEmitter() as EventEmitter & {
          end: () => void;
          destroy: (e?: unknown) => void;
        };
        req.end = () => undefined;
        req.destroy = (error?: unknown) => {
          if (error !== undefined) queueMicrotask(() => req.emit('error', error as Error));
        };
        state.reqs.push(req);
        return req;
      }) as NonNullable<CipherTransportDeps['request']>,
    };
    return state;
  }

  function fakeResponse(status: number, body?: Uint8Array) {
    const res = new Readable({ read() {} });
    (res as { statusCode?: number }).statusCode = status;
    if (body) {
      res.push(Buffer.from(body));
      res.push(null);
    }
    return res;
  }

  function lookupAllOf(...answers: Array<{ address: string; family: number }>): CipherLookupAll {
    return async () => answers;
  }

  it.each([
    ['private-only', [{ address: '10.0.0.1', family: 4 }]],
    [
      'mixed public/private',
      [
        { address: '93.184.216.34', family: 4 },
        { address: '192.168.1.1', family: 4 },
      ],
    ],
    ['loopback', [{ address: '127.0.0.1', family: 4 }]],
    ['private IPv6', [{ address: 'fd00::1', family: 6 }]],
    ['empty answer set', [] as Array<{ address: string; family: number }>],
  ])('rejects a %s DNS answer before opening a socket', async (_label, answers) => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(...answers),
      request: fake.request,
    });
    await expect(transport(cipherUrl, undefined)).rejects.toThrow(
      /did not resolve|non-public address/u,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects when DNS resolution itself fails', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: async () => {
        throw new Error('ENOTFOUND storage.public-cdn.io');
      },
      request: fake.request,
    });
    await expect(transport(cipherUrl, undefined)).rejects.toThrow(/ENOTFOUND/u);
    expect(fake.calls).toHaveLength(0);
  });

  it('settles promptly when aborted while the DNS lookup is still pending', async () => {
    const fake = fakeRequest();
    // A lookup that never answers on its own: only the abort can settle the transport.
    const transport = createCipherTransport({
      lookupAll: () => new Promise(() => undefined),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    // Let the transport reach the pending lookup, then abort.
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/iu);
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects an already-aborted signal before resolving DNS', async () => {
    const fake = fakeRequest();
    let lookups = 0;
    const transport = createCipherTransport({
      lookupAll: async () => {
        lookups += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request: fake.request,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(transport(cipherUrl, controller.signal)).rejects.toThrow(/abort/iu);
    expect(lookups).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it('connects through the validated address while preserving Host, SNI, and the query', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const { url, options } = fake.calls[0]!;
    // The request targets the original URL (presigned query intact); the custom lookup pins
    // the socket to the single validated address.
    expect(String(url)).toBe(cipherUrl.href);
    expect(options.servername).toBe('storage.public-cdn.io');
    const lookup = options.lookup as (
      host: string,
      opts: { all?: boolean } | undefined,
      cb: (
        error: Error | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => void;
    const pinned: Array<[Error | null, string, number]> = [];
    lookup('ignored.example', {}, (error, address, family) =>
      pinned.push([error, address as string, family ?? -1]),
    );
    expect(pinned).toEqual([[null, '93.184.216.34', 4]]);
    // Node calls lookup with all:true under autoSelectFamily and expects candidate objects.
    const allPinned: Array<[Error | null, unknown]> = [];
    lookup('ignored.example', { all: true }, (error, address) => allPinned.push([error, address]));
    expect(allPinned).toEqual([[null, [{ address: '93.184.216.34', family: 4 }]]]);
    // No connection pooling: a pooled socket would bypass lookup entirely.
    expect(options.agent).toBe(false);
    fake.respond(fakeResponse(200, new Uint8Array([1, 2, 3])));
    const reply = await pending;
    expect(reply).toMatchObject({ ok: true, status: 200 });
    expect(new Uint8Array(await new Response(reply.body).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('pins a validated public IPv6 answer', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '2606:4700:4700::1111', family: 6 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const lookup = fake.calls[0]!.options.lookup as (
      host: string,
      opts: unknown,
      cb: (error: Error | null, address: string, family: number) => void,
    ) => void;
    const pinned: Array<[Error | null, string, number]> = [];
    lookup('x', {}, (error, address, family) => pinned.push([error, address, family]));
    expect(pinned).toEqual([[null, '2606:4700:4700::1111', 6]]);
    fake.respond(fakeResponse(200));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
  });

  it('rejects a redirect by destroying the response instead of draining it', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const res = fakeResponse(302, new Uint8Array([1, 2, 3]));
    const resume = vi.spyOn(res, 'resume');
    const destroy = vi.spyOn(res, 'destroy');
    fake.respond(res);
    await expect(pending).rejects.toThrow(/redirected/u);
    // The redirect body is never used and unbounded: it is destroyed, not drained.
    expect(destroy).toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('surfaces a non-2xx status as a reply the caller rejects', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    fake.respond(fakeResponse(500));
    await expect(pending).resolves.toMatchObject({ ok: false, status: 500 });
  });

  it('destroys the request when the caller aborts', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const destroyed = vi.fn();
    const req = fake.reqs[0]!;
    const originalDestroy = req.destroy;
    req.destroy = (error?: unknown) => {
      destroyed(error);
      originalDestroy(error);
    };
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/iu);
    expect(destroyed).toHaveBeenCalled();
  });

  it('keeps abort ownership through a pending response body', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    // Headers arrive but the body never produces data: the ciphertext is still streaming.
    const res = new Readable({ read() {} });
    (res as { statusCode?: number }).statusCode = 200;
    fake.respond(res);
    const reply = await pending;
    expect(reply).toMatchObject({ ok: true, status: 200 });
    const req = fake.reqs[0]!;
    const reqDestroy = vi.spyOn(req, 'destroy');
    const resDestroy = vi.spyOn(res, 'destroy');
    controller.abort();
    // Abort must still reach both ends: the request socket and the streaming response body.
    await vi.waitFor(() => {
      expect(reqDestroy).toHaveBeenCalled();
      expect(resDestroy).toHaveBeenCalled();
    });
    // The aborted body rejects the pending read instead of hanging.
    await expect(reply.body!.getReader().read()).rejects.toThrow(/abort/iu);
  });

  it('releases abort ownership when the response body reaches EOF', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const res = fakeResponse(200, new Uint8Array([1, 2, 3]));
    const closed = new Promise((resolve) => res.once('close', resolve));
    fake.respond(res);
    const reply = await pending;
    await new Response(reply.body).arrayBuffer();
    await closed;
    const req = fake.reqs[0]!;
    const reqDestroy = vi.spyOn(req, 'destroy');
    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));
    // EOF already released ownership: a later abort must not tear down a finished exchange.
    expect(reqDestroy).not.toHaveBeenCalled();
  });

  it('releases abort ownership when the caller cancels the body', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const res = new Readable({ read() {} });
    (res as { statusCode?: number }).statusCode = 200;
    const closed = new Promise((resolve) => res.once('close', resolve));
    fake.respond(res);
    const reply = await pending;
    await reply.body!.cancel();
    // Cancellation must terminate the response so ownership can be released.
    await closed;
    const req = fake.reqs[0]!;
    const reqDestroy = vi.spyOn(req, 'destroy');
    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reqDestroy).not.toHaveBeenCalled();
  });

  it('rejects when the request errors', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const req = fake.reqs[0]!;
    queueMicrotask(() => req.emit('error', new Error('socket hangup')));
    await expect(pending).rejects.toThrow(/socket hangup/u);
  });

  const pinnedOf = (options: Record<string, unknown>) => {
    const lookup = options.lookup as (
      host: string,
      opts: unknown,
      cb: (error: Error | null, address: string, family: number) => void,
    ) => void;
    const out: Array<[Error | null, string, number]> = [];
    lookup('ignored.example', {}, (error, address, family) => out.push([error, address, family]));
    return out;
  };

  it('falls back to the next validated answer when a connect attempt fails', async () => {
    const fake = fakeRequest();
    let lookups = 0;
    const transport = createCipherTransport({
      lookupAll: async () => {
        lookups += 1;
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '93.184.216.35', family: 4 },
        ];
      },
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(pinnedOf(fake.calls[0]!.options)).toEqual([[null, '93.184.216.34', 4]]);
    fake.reqs[0]!.emit('error', new Error('ECONNREFUSED'));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    const second = fake.calls[1]!;
    // The fallback keeps the original URL (presigned query), SNI, and no-pooling policy, and
    // pins the SECOND validated answer — DNS is never re-resolved between attempts.
    expect(String(second.url)).toBe(cipherUrl.href);
    expect(second.options.servername).toBe('storage.public-cdn.io');
    expect(second.options.agent).toBe(false);
    expect(pinnedOf(second.options)).toEqual([[null, '93.184.216.35', 4]]);
    fake.respond(fakeResponse(200, new Uint8Array([7])));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    expect(lookups).toBe(1);
  });

  it('rejects after exhausting the validated answers without re-resolving', async () => {
    const fake = fakeRequest();
    let lookups = 0;
    const transport = createCipherTransport({
      lookupAll: async () => {
        lookups += 1;
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '93.184.216.35', family: 4 },
        ];
      },
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    fake.reqs[0]!.emit('error', new Error('first failure'));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    fake.reqs[1]!.emit('error', new Error('second failure'));
    await expect(pending).rejects.toThrow(/second failure/u);
    expect(fake.calls).toHaveLength(2);
    expect(lookups).toBe(1);
  });

  it('does not start another fallback attempt after abort', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
        { address: '93.184.216.36', family: 4 },
      ),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    fake.reqs[0]!.emit('error', new Error('ECONNREFUSED'));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/iu);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls).toHaveLength(2);
  });

  it('stops fallback at the attempt cap without re-resolving', async () => {
    const fake = fakeRequest();
    let lookups = 0;
    const transport = createCipherTransport({
      lookupAll: async () => {
        lookups += 1;
        // Six validated public answers — far more than the connect-attempt cap.
        return Array.from({ length: 6 }, (_, index) => ({
          address: `93.184.216.${34 + index}`,
          family: 4,
        }));
      },
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    // Each request error synchronously starts the next fallback attempt; after the fourth
    // the cap stops the chain — the fifth validated answer is never dialed.
    for (let index = 0; index < 4; index += 1) {
      fake.reqs[index]!.emit('error', new Error(`failure ${index}`));
    }
    await expect(pending).rejects.toThrow(/failure 3/u);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls).toHaveLength(4);
    expect(lookups).toBe(1);
  });

  it('keeps exactly one abort listener across fallback attempts', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
        { address: '93.184.216.36', family: 4 },
      ),
      request: fake.request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    fake.reqs[0]!.emit('error', new Error('ECONNREFUSED'));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    // The fallback attempt must reuse the exchange's single listener — a per-attempt
    // registration would stack a second one on the caller's signal.
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    const reqError = vi.fn();
    fake.reqs[1]!.on('error', reqError);
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/iu);
    // The shared listener destroyed the in-flight fallback request, and ownership was
    // released once the exchange settled.
    expect(reqError).toHaveBeenCalled();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('interleaves address families so IPv4 is not starved behind IPv6 failures', async () => {
    const fake = fakeRequest();
    let lookups = 0;
    const transport = createCipherTransport({
      lookupAll: async () => {
        lookups += 1;
        // Resolver order puts three IPv6 answers before the only IPv4 — all validated
        // public, so attempt order is the only thing deciding which gets dialed first.
        return [
          { address: '2606:4700:4700::1', family: 6 },
          { address: '2606:4700:4700::2', family: 6 },
          { address: '2606:4700:4700::3', family: 6 },
          { address: '93.184.216.34', family: 4 },
        ];
      },
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(pinnedOf(fake.calls[0]!.options)).toEqual([[null, '2606:4700:4700::1', 6]]);
    fake.reqs[0]!.emit('error', new Error('v6 unreachable'));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    // Family interleaving — not raw resolver order — makes the IPv4 answer the second
    // attempt, so a working IPv4 is never queued behind every IPv6 failure.
    expect(pinnedOf(fake.calls[1]!.options)).toEqual([[null, '93.184.216.34', 4]]);
    fake.respond(fakeResponse(200, new Uint8Array([5])));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    expect(lookups).toBe(1);
  });

  it('accepts private answers only when the caller proves a trusted destination', async () => {
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '10.0.0.1', family: 4 }),
      request: fake.request,
    });
    // Without the trusted-destination option every resolved address must be public —
    // an untrusted share can never reach this exception.
    await expect(transport(cipherUrl, undefined)).rejects.toThrow(/non-public address/u);
    expect(fake.calls).toHaveLength(0);
    // With it, the pinned lookup still supplies exactly the resolved private address and
    // the original hostname still drives SNI/Host.
    const pending = transport(cipherUrl, undefined, { allowPrivateAddresses: true });
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(pinnedOf(fake.calls[0]!.options)).toEqual([[null, '10.0.0.1', 4]]);
    expect(fake.calls[0]!.options.servername).toBe('storage.public-cdn.io');
    fake.respond(fakeResponse(200, new Uint8Array([9])));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
  });

  it('routes a synchronous request() throw through fallback to the next answer', async () => {
    const fake = fakeRequest();
    let constructions = 0;
    const request = ((url: unknown, options: unknown, callback?: unknown) => {
      constructions += 1;
      if (constructions === 1) throw new Error('construction failed');
      return fake.request(url as never, options as never, callback as never);
    }) as NonNullable<CipherTransportDeps['request']>;
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ),
      request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    // The first answer's request() threw before returning a request: the same
    // attempt-failure path moved to the second validated answer — no re-resolution, no
    // leaked listener — and the exchange still completes normally.
    expect(constructions).toBe(2);
    expect(pinnedOf(fake.calls[0]!.options)).toEqual([[null, '93.184.216.35', 4]]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    fake.respond(fakeResponse(200, new Uint8Array([4])));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
  });

  it('exhausts fallback and releases the abort listener when every request() throws', async () => {
    const controller = new AbortController();
    let constructions = 0;
    const request = (() => {
      constructions += 1;
      throw new Error(`sync failure ${constructions}`);
    }) as NonNullable<CipherTransportDeps['request']>;
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ),
      request,
    });
    // Both validated answers were attempted through the failure path — the synchronous
    // throw never escaped the exchange — and settling released the abort listener.
    await expect(transport(cipherUrl, controller.signal)).rejects.toThrow(/sync failure 2/u);
    expect(constructions).toBe(2);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('destroys a request whose end() throws before falling back to the next answer', async () => {
    const fake = fakeRequest();
    let constructions = 0;
    let destroyed = 0;
    const request = ((url: unknown, options: unknown, callback?: unknown) => {
      constructions += 1;
      if (constructions === 1) {
        // end() throwing AFTER the request was allocated must not leak the socket or let
        // a late response through: the attempt-failure path destroys this attempt's
        // request before the next validated answer is tried.
        const req = new EventEmitter() as EventEmitter & {
          end: () => void;
          destroy: (error?: unknown) => void;
        };
        req.end = () => {
          throw new Error('end failed');
        };
        req.destroy = () => {
          destroyed += 1;
        };
        return req;
      }
      return fake.request(url as never, options as never, callback as never);
    }) as NonNullable<CipherTransportDeps['request']>;
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ),
      request,
    });
    const controller = new AbortController();
    const pending = transport(cipherUrl, controller.signal);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(constructions).toBe(2);
    expect(destroyed).toBe(1);
    expect(pinnedOf(fake.calls[0]!.options)).toEqual([[null, '93.184.216.35', 4]]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    fake.respond(fakeResponse(200, new Uint8Array([7])));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
  });

  it('falls back when every attempt stalls before connecting', async () => {
    vi.useFakeTimers();
    const fake = fakeRequest();
    const destroyed: string[] = [];
    const request = ((url: unknown, options: unknown, callback?: unknown) => {
      const req = fake.request(url as never, options as never, callback as never);
      const original = req.destroy.bind(req);
      req.destroy = ((error?: Error) => {
        destroyed.push('destroyed');
        return original(error);
      }) as typeof req.destroy;
      return req;
    }) as NonNullable<CipherTransportDeps['request']>;
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ),
      request,
    });
    const pending = transport(cipherUrl, undefined);
    const assertion = expect(pending).rejects.toThrow(/connection timed out/u);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toHaveLength(1);
    // The first attempt never emits socket/secureConnect/response: the connect deadline
    // destroys it and the exchange falls back to the second validated answer, which
    // stalls the same way and settles the rejection — bounded, no caller signal needed.
    await vi.advanceTimersByTimeAsync(CIPHER_CONNECT_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(CIPHER_CONNECT_TIMEOUT_MS + 1);
    await assertion;
    expect(destroyed).toHaveLength(2);
  });

  it('falls back when an attempt connects but never answers with headers', async () => {
    vi.useFakeTimers();
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf(
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toHaveLength(1);
    // TCP+TLS completes on the first attempt, then the server never sends a status line:
    // the headers deadline — not the connect deadline — must fire and fall back.
    const socket0 = new EventEmitter();
    fake.reqs[0]!.emit('socket', socket0);
    socket0.emit('secureConnect');
    await vi.advanceTimersByTimeAsync(CIPHER_RESPONSE_HEADER_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toHaveLength(2);
    const socket1 = new EventEmitter();
    fake.reqs[1]!.emit('socket', socket1);
    socket1.emit('secureConnect');
    fake.respond(fakeResponse(200, new Uint8Array([3])));
    await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
  });

  it('destroys a stalled response body instead of hanging or falling back', async () => {
    vi.useFakeTimers();
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.advanceTimersByTimeAsync(0);
    const res = new Readable({ read() {} });
    (res as { statusCode?: number }).statusCode = 200;
    fake.respond(res);
    const reply = await pending;
    expect(reply.ok).toBe(true);
    expect(reply.body).not.toBeNull();
    const reader = reply.body!.getReader();
    res.push(Buffer.from('partial-body'));
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!).toString()).toBe('partial-body');
    // A read is outstanding and no further bytes ever arrive: the inactivity deadline
    // destroys request and response and the error surfaces through the body stream — no
    // fallback, no hang.
    const reqDestroyed = vi.spyOn(fake.reqs[0]!, 'destroy');
    const stalled = expect(reader.read()).rejects.toThrow(/body stalled/u);
    await vi.advanceTimersByTimeAsync(CIPHER_BODY_IDLE_TIMEOUT_MS + 1);
    await stalled;
    expect(res.destroyed).toBe(true);
    expect(reqDestroyed).toHaveBeenCalled();
    expect(fake.calls).toHaveLength(1);
    // Nothing is left armed once the stall settled.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a continuously progressing body finish past the inactivity deadline', async () => {
    vi.useFakeTimers();
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.advanceTimersByTimeAsync(0);
    const res = new Readable({ read() {} });
    (res as { statusCode?: number }).statusCode = 200;
    fake.respond(res);
    const reply = await pending;
    expect(reply.body).not.toBeNull();
    const reader = reply.body!.getReader();
    const received: number[] = [];
    res.push(Buffer.from([1, 2]));
    res.push(Buffer.from([3]));
    // Advancing almost the full window between chunks must never fire the inactivity
    // deadline, and the stream completes normally at EOF.
    for (let round = 0; round < 3; round++) {
      await vi.advanceTimersByTimeAsync(CIPHER_BODY_IDLE_TIMEOUT_MS - 1000);
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      received.push(...value!);
      res.push(Buffer.from([round + 4]));
    }
    res.push(null);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(...value!);
    }
    expect(received).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('never blames the upstream while the consumer is paused on backpressure', async () => {
    vi.useFakeTimers();
    const fake = fakeRequest();
    const transport = createCipherTransport({
      lookupAll: lookupAllOf({ address: '93.184.216.34', family: 4 }),
      request: fake.request,
    });
    const pending = transport(cipherUrl, undefined);
    await vi.advanceTimersByTimeAsync(0);
    const res = new Readable({ read() {} });
    (res as { statusCode?: number }).statusCode = 200;
    fake.respond(res);
    const reply = await pending;
    const reader = reply.body!.getReader();
    res.push(Buffer.from([1]));
    expect(Array.from((await reader.read()).value!)).toEqual([1]);
    // The consumer stops reading (a slow disk or a blocked stdout) for several idle
    // windows while the upstream also sends nothing: no read is outstanding, so no
    // deadline runs and nothing is destroyed.
    const reqDestroyed = vi.spyOn(fake.reqs[0]!, 'destroy');
    await vi.advanceTimersByTimeAsync(CIPHER_BODY_IDLE_TIMEOUT_MS * 3);
    expect(res.destroyed).toBe(false);
    expect(reqDestroyed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // Reading resumes and the body completes normally.
    res.push(Buffer.from([2]));
    res.push(null);
    const rest: number[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest.push(...value!);
    }
    expect(rest).toEqual([2]);
  });

  describe('sendAtMostOnce (metered metadata request)', () => {
    const twoAnswers = lookupAllOf(
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 },
    );
    // A socket that is still connecting until the test emits 'connect'.
    const connectingSocket = () => Object.assign(new EventEmitter(), { connecting: true });

    it('is never sent to a second address after the socket connected and errored', async () => {
      const fake = fakeRequest();
      const transport = createCipherTransport({ lookupAll: twoAnswers, request: fake.request });
      const pending = transport(cipherUrl, undefined, { sendAtMostOnce: true });
      await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
      const socket = connectingSocket();
      fake.reqs[0]!.emit('socket', socket);
      socket.emit('connect');
      fake.reqs[0]!.emit('error', new Error('socket hang up'));
      await expect(pending).rejects.toThrow(/socket hang up/u);
      await new Promise((resolve) => setImmediate(resolve));
      expect(fake.calls).toHaveLength(1);
    });

    it.each(['error', 'close'] as const)(
      'is never resent after a connected attempt ends by %s with no response',
      async (ending) => {
        const fake = fakeRequest();
        const transport = createCipherTransport({ lookupAll: twoAnswers, request: fake.request });
        const pending = transport(cipherUrl, undefined, { sendAtMostOnce: true });
        await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
        // A socket handed over already connected counts as able to transmit.
        fake.reqs[0]!.emit('socket', new EventEmitter());
        if (ending === 'error') fake.reqs[0]!.emit('error', new Error('reset'));
        else fake.reqs[0]!.emit('close');
        await expect(pending).rejects.toThrow(/reset|closed before a response/u);
        await new Promise((resolve) => setImmediate(resolve));
        expect(fake.calls).toHaveLength(1);
      },
    );

    it('is never resent after a header timeout on a connected attempt', async () => {
      vi.useFakeTimers();
      const fake = fakeRequest();
      const transport = createCipherTransport({ lookupAll: twoAnswers, request: fake.request });
      const pending = transport(cipherUrl, undefined, { sendAtMostOnce: true });
      const assertion = expect(pending).rejects.toThrow(/headers timed out/u);
      await vi.advanceTimersByTimeAsync(0);
      const socket = connectingSocket();
      fake.reqs[0]!.emit('socket', socket);
      socket.emit('connect');
      socket.emit('secureConnect');
      await vi.advanceTimersByTimeAsync(CIPHER_RESPONSE_HEADER_TIMEOUT_MS + 1);
      await assertion;
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls).toHaveLength(1);
    });

    it('still falls back when the first attempt failed before its socket connected', async () => {
      const fake = fakeRequest();
      const transport = createCipherTransport({ lookupAll: twoAnswers, request: fake.request });
      const pending = transport(cipherUrl, undefined, { sendAtMostOnce: true });
      await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
      fake.reqs[0]!.emit('socket', connectingSocket());
      fake.reqs[0]!.emit('error', new Error('ECONNREFUSED'));
      await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
      expect(pinnedOf(fake.calls[1]!.options)).toEqual([[null, '93.184.216.35', 4]]);
      fake.respond(fakeResponse(200, new Uint8Array([1])));
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('still falls back on a connect timeout before the socket connected', async () => {
      vi.useFakeTimers();
      const fake = fakeRequest();
      const transport = createCipherTransport({ lookupAll: twoAnswers, request: fake.request });
      const pending = transport(cipherUrl, undefined, { sendAtMostOnce: true });
      await vi.advanceTimersByTimeAsync(0);
      fake.reqs[0]!.emit('socket', connectingSocket());
      await vi.advanceTimersByTimeAsync(CIPHER_CONNECT_TIMEOUT_MS + 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls).toHaveLength(2);
      fake.respond(fakeResponse(200, new Uint8Array([1])));
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });
  });
});

describe('downloadShareToFile publication', () => {
  it('does not replace a destination created during the download', async () => {
    const { url, ciphertext } = await fixture('share body');
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    let raced = false;
    okShareFetch(ciphertext, {
      body: () => {
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!raced) {
              raced = true;
              await writeFile(out, 'competitor');
            }
            controller.enqueue(ciphertext);
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    await expect(downloadShareToFile(url, out)).rejects.toThrow(/changed|already exists/u);
    expect(await readFile(out, 'utf8')).toBe('competitor');
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('refuses a symlink destination before any fetch', async () => {
    const { url, ciphertext } = await fixture('x');
    const calls = okShareFetch(ciphertext);
    const dir = await tempDir();
    const target = join(dir, 'target.txt');
    await writeFile(target, 'keep');
    const out = join(dir, 'link.txt');
    await symlink(target, out);
    await expect(downloadShareToFile(url, out)).rejects.toThrow(/symlink/u);
    expect(calls).toHaveLength(0);
    expect(await readFile(target, 'utf8')).toBe('keep');
  });

  it('overwrites an existing regular file only with overwrite: true', async () => {
    const { url, ciphertext } = await fixture('new body');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await writeFile(out, 'old');
    await expect(downloadShareToFile(url, out)).rejects.toThrow(/already exists/u);
    expect(await readFile(out, 'utf8')).toBe('old');
    const result = await downloadShareToFile(url, out, { overwrite: true });
    expect(result.bytes).toBe(8);
    expect(await readFile(out, 'utf8')).toBe('new body');
    // The published file keeps the private temp mode (0600); no chmod to a prior mode runs.
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive'))).toHaveLength(0);
  });

  it('rejects a symlinked output directory before any fetch', async () => {
    const { url, ciphertext } = await fixture('via link');
    const calls = okShareFetch(ciphertext);
    const dir = await tempDir();
    const real = join(dir, 'real');
    await mkdir(real);
    const link = join(dir, 'link');
    await symlink(real, link);
    await expect(downloadShareToFile(url, join(link, 'out.txt'))).rejects.toThrow(
      /symlinked output directory/iu,
    );
    expect(calls).toHaveLength(0);
    // The link target is untouched: no output file and no probe/temp leftovers.
    expect(await readdir(real)).toHaveLength(0);
  });

  // 'removed and recreated' can hand the new directory the old inode number on some
  // filesystems — the case the dev/ino check alone missed in CI. The open marker catches both.
  it.each(['renamed aside', 'removed and recreated'] as const)(
    'detects the output directory being %s while plaintext is staged',
    async (mode) => {
      const { url, ciphertext } = await fixture('data');
      const base = await tempDir();
      const dir = join(base, 'out');
      await mkdir(dir);
      const moved = join(base, 'moved');
      const out = join(dir, 'out.txt');
      okShareFetch(ciphertext);
      const gate = holdFirstPayloadWrite();
      const pending = downloadShareToFile(url, out);
      const assertion = expect(pending).rejects.toThrow(/changed/u);
      await gate.writing;
      if (mode === 'renamed aside') await rename(dir, moved);
      else await rm(dir, { recursive: true, force: true });
      await mkdir(dir);
      gate.release();
      await assertion;
      // Nothing was published into, or left behind in, the replacement directory.
      expect(await readdir(dir)).toEqual([]);
      if (mode === 'renamed aside') {
        // The original directory was not published into either, and its staged payload was
        // scrubbed through the open handle. Its marker is left behind rather than removed
        // through a path that no longer names it.
        const left = await readdir(moved);
        expect(left).not.toContain('out.txt');
        const staged = left.find((name) => name.startsWith('.agent-drive-share-'));
        if (staged !== undefined) {
          const payload = await readFile(join(moved, staged, 'payload.bin')).catch(() => undefined);
          expect(payload === undefined || payload.byteLength === 0).toBe(true);
        }
      }
    },
  );

  it('removes its directory marker on success and on a pre-staging failure', async () => {
    const { url, ciphertext } = await fixture('marker cleanup');
    const dir = await tempDir();
    okShareFetch(ciphertext);
    await downloadShareToFile(url, join(dir, 'ok.txt'));
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive'))).toEqual([]);
    stubFetch(() => {
      throw new Error('metadata unavailable');
    });
    await expect(downloadShareToFile(url, join(dir, 'fail.txt'))).rejects.toThrow(
      /metadata unavailable|fetch|share/iu,
    );
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive'))).toEqual([]);
  });

  const isMarker = (name: string) =>
    name.startsWith('.agent-drive-linkprobe-') && !name.endsWith('.link');
  const failMarkerUnlink = () => {
    unlinkHooks.beforeUnlink = (path) => {
      if (isMarker(basename(path)))
        throw Object.assign(new Error('synthetic EPERM'), { code: 'EPERM' });
    };
  };

  it('reports a verified marker it could not remove, by location, keeping the primary cause', async () => {
    const { url } = await fixture('unused');
    const dir = await tempDir();
    stubFetch(() => {
      throw new Error('metadata unavailable');
    });
    failMarkerUnlink();
    let failure = undefined as Error | undefined;
    await downloadShareToFile(url, join(dir, 'fail.txt')).catch((error: Error) => {
      failure = error;
    });
    const marker = (await readdir(dir)).find(isMarker);
    expect(marker).toBeDefined();
    expect(failure?.message).toContain(join(await realpath(dir), marker!));
    expect(failure?.message).toMatch(/synthetic EPERM/u);
    // The primary failure stays the cause (it may itself wrap the stubbed error).
    expect(failure?.cause).toBeDefined();
    expect(String((failure?.cause as Error).message)).toMatch(/metadata unavailable|fetch|share/iu);
  });

  it('reports a marker it could not remove after a successful download as a cleanup warning', async () => {
    const { url, ciphertext } = await fixture('marker warning');
    const dir = await tempDir();
    okShareFetch(ciphertext);
    failMarkerUnlink();
    const result = await downloadShareToFile(url, join(dir, 'ok.txt'));
    expect(await readFile(join(dir, 'ok.txt'), 'utf8')).toBe('marker warning');
    const marker = (await readdir(dir)).find(isMarker);
    expect(marker).toBeDefined();
    expect(result.cleanupWarning).toContain(join(await realpath(dir), marker!));
  });

  it('never unlinks a marker path that was substituted during the download', async () => {
    const { url, ciphertext } = await fixture('substituted marker');
    const dir = await tempDir();
    okShareFetch(ciphertext);
    const gate = holdFirstPayloadWrite();
    const pending = downloadShareToFile(url, join(dir, 'out.txt'));
    const assertion = expect(pending).rejects.toThrow(/changed|could not be fully removed/u);
    await gate.writing;
    const marker = (await readdir(dir)).find(isMarker);
    expect(marker).toBeDefined();
    // Another file now holds the marker's name: it is not ours and must survive cleanup.
    await rm(join(dir, marker!));
    await writeFile(join(dir, marker!), 'foreign');
    gate.release();
    await assertion;
    expect(await readFile(join(dir, marker!), 'utf8')).toBe('foreign');
    await expect(stat(join(dir, 'out.txt'))).rejects.toThrow();
  });

  // Marker construction failures: each must fail before any network request, keep the
  // original error as the cause, and name every marker file left behind.
  const synthetic = (code: string) =>
    Object.assign(new Error(`synthetic ${code}`), { code }) as NodeJS.ErrnoException;
  async function failConstruction() {
    const { url, ciphertext } = await fixture('never fetched');
    const dir = await tempDir();
    const calls = okShareFetch(ciphertext);
    let failure = undefined as Error | undefined;
    await downloadShareToFile(url, join(dir, 'out.txt')).then(
      () => undefined,
      (error: Error) => {
        failure = error;
      },
    );
    expect(failure).toBeDefined();
    expect(calls).toHaveLength(0);
    return { failure: failure!, dir, real: await realpath(dir), names: await readdir(dir) };
  }

  it('fails before egress and names the probe link it could not remove', async () => {
    unlinkHooks.beforeUnlink = (path) => {
      if (path.endsWith('.link')) throw synthetic('EPERM');
    };
    const { failure, real, names } = await failConstruction();
    // The marker's primary name was removed; only the probe link survives, and it is named.
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\.agent-drive-linkprobe-.*\.link$/u);
    expect(failure.message).toContain(join(real, names[0]!));
    expect((failure.cause as Error).message).toBe('synthetic EPERM');
  });

  it('names both the probe link and the marker when neither can be removed', async () => {
    unlinkHooks.beforeUnlink = (path) => {
      if (basename(path).startsWith('.agent-drive-linkprobe-')) throw synthetic('EPERM');
    };
    const { failure, real, names } = await failConstruction();
    const marker = names.find(isMarker);
    const probe = names.find((name) => name.endsWith('.link'));
    expect(marker).toBeDefined();
    expect(probe).toBeDefined();
    expect(failure.message).toContain(join(real, marker!));
    expect(failure.message).toContain(join(real, probe!));
    expect((failure.cause as Error).message).toBe('synthetic EPERM');
  });

  it('treats a non-ENOENT lstat of the probe link as a failure, not as absent', async () => {
    unlinkHooks.beforeLstat = (path) => {
      if (path.endsWith('.link')) throw synthetic('EACCES');
    };
    const unlinked: string[] = [];
    unlinkHooks.beforeUnlink = (path) => {
      unlinked.push(basename(path));
    };
    const { failure, real, names } = await failConstruction();
    // The unverifiable probe link was never unlinked and is named; the marker was removed.
    expect(unlinked.some((name) => name.endsWith('.link'))).toBe(false);
    const probe = names.find((name) => name.endsWith('.link'));
    expect(probe).toBeDefined();
    expect(names.find(isMarker)).toBeUndefined();
    expect(failure.message).toContain(join(real, probe!));
    expect(failure.message).toMatch(/synthetic EACCES/u);
    expect((failure.cause as Error).message).toBe('synthetic EACCES');
  });

  // Filesystems without hard links (FAT/exFAT, some SMB/NFS/FUSE): the probe fails, and
  // publication falls back to an exclusive-create copy that never replaces an existing path.
  const refuseHardLinks = () => {
    publicationHooks.beforeLink = () => {
      throw synthetic('EPERM');
    };
  };

  it('keeps a plain-HTTP body alive when the garbage collector runs before the first read', async () => {
    const { ciphertext, fileKey } = await fixture('collected too early');
    const server = createServer((request, response) => {
      if (request.url === '/object') response.end(ciphertext);
      else
        response
          .setHeader('content-type', 'application/json')
          .end(JSON.stringify(metadataBody(ciphertext.length, `${origin}/object`)));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    // fetch cancels an unlocked body once its Response has been collected.
    privateDirectoryHooks.beforeEnsure = async () => {
      for (let round = 0; round < 5; round++) {
        await new Promise((resolve) => setImmediate(resolve));
        collect();
      }
    };
    try {
      const out = join(await tempDir(), 'out.txt');
      await downloadShareToFile(`${origin}/s/${SHARE_ID}#k=${fileKey}`, out, { apiUrl: origin });
      expect(await readFile(out, 'utf8')).toBe('collected too early');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('publishes by exclusive copy when the output directory refuses hard links', async () => {
    const { url, ciphertext } = await fixture('copied without links');
    okShareFetch(ciphertext);
    refuseHardLinks();
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    const result = await downloadShareToFile(url, out);
    expect(result.cleanupWarning).toBeUndefined();
    expect(await readFile(out, 'utf8')).toBe('copied without links');
    const info = await stat(out);
    expect(info.nlink).toBe(1);
    expect(info.mode & 0o777).toBe(0o600);
    // No marker, probe link, or staging directory is left behind.
    expect(await readdir(dir)).toEqual(['out.txt']);
  });

  it.runIf(process.platform !== 'win32')(
    'warns before copying plaintext into a file the filesystem leaves readable by others',
    async () => {
      const { url, ciphertext } = await fixture('permissive mount');
      okShareFetch(ciphertext);
      refuseHardLinks();
      const dir = await tempDir();
      const out = join(dir, 'out.txt');
      // Stands in for a FAT/exFAT mount whose mask overrides the requested 0600.
      fileHandleHooks.afterOpen = async (path) => {
        if (basename(path) === 'out.txt') await chmod(path, 0o644);
      };
      const warnings: { message: string; size: number }[] = [];
      await downloadShareToFile(url, out, {
        onWarning: (message) => {
          warnings.push({ message, size: existsSync(out) ? statSync(out).size : -1 });
        },
      });
      expect(await readFile(out, 'utf8')).toBe('permissive mount');
      expect(warnings).toEqual([
        { message: expect.stringMatching(/could not be made private .*mode 0644/u), size: 0 },
      ]);
    },
  );

  it('never replaces a destination created during a copy-mode download', async () => {
    const { url, ciphertext } = await fixture('copy race');
    okShareFetch(ciphertext);
    refuseHardLinks();
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    const gate = holdFirstPayloadWrite();
    const pending = downloadShareToFile(url, out);
    const assertion = expect(pending).rejects.toThrow(/changed|already exists|EEXIST/u);
    await gate.writing;
    await writeFile(out, 'competitor');
    gate.release();
    await assertion;
    expect(await readFile(out, 'utf8')).toBe('competitor');
    expect(await readdir(dir)).toEqual(['out.txt']);
  });

  it('stages copy-mode plaintext in the system temp folder, not the output folder', async () => {
    const { url, ciphertext } = await fixture('staged in temp');
    okShareFetch(ciphertext);
    refuseHardLinks();
    let stagingPath: string | undefined;
    privateDirectoryHooks.afterEnsure = (path) => {
      stagingPath = path;
    };
    const dir = await tempDir();
    await downloadShareToFile(url, join(dir, 'out.txt'));
    expect(dirname(stagingPath!)).toBe(await realpath(tmpdir()));
    await expect(stat(stagingPath!)).rejects.toThrow();
  });

  it('stops a copy on abort and removes the partial output', async () => {
    const { url, ciphertext } = await fixture('aborted copy');
    okShareFetch(ciphertext);
    refuseHardLinks();
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    const controller = new AbortController();
    fileHandleHooks.afterOpen = (path, handle) => {
      if (basename(path) !== 'out.txt') return;
      const target = handle as unknown as { write: (...args: unknown[]) => Promise<unknown> };
      const original = target.write.bind(target);
      target.write = async (...args: unknown[]) => {
        const result = await original(...args);
        controller.abort(new Error('interrupted'));
        return result;
      };
    };
    await expect(downloadShareToFile(url, out, { signal: controller.signal })).rejects.toThrow(
      /interrupted/u,
    );
    expect(await readdir(dir)).toEqual([]);
  });

  it('refuses a linkless, shared output folder on Windows before any fetch', async () => {
    const { url, ciphertext } = await fixture('windows refused');
    const calls = okShareFetch(ciphertext);
    refuseHardLinks();
    const dir = await tempDir();
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(
        downloadShareToFile(url, join(dir, 'out.txt'), { onWarning: () => undefined }),
      ).rejects.toThrow(/does not support hard links/u);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
    expect(calls).toHaveLength(0);
    expect(await readdir(dir)).toEqual([]);
  });

  it.runIf(process.platform === 'darwin')(
    'refuses to copy plaintext into a file that inherits a read ACL for others',
    async () => {
      const { url, ciphertext } = await fixture('inherited acl');
      okShareFetch(ciphertext);
      refuseHardLinks();
      const dir = await tempDir();
      const { execFileSync } = await import('node:child_process');
      execFileSync('/bin/chmod', ['+a', 'everyone allow read,file_inherit', dir], {
        env: { PATH: '/usr/bin:/bin' } as unknown as NodeJS.ProcessEnv,
      });
      await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow(
        /grants access to another principal/u,
      );
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it('never deletes recursively when cleaning up staging', async () => {
    const { url, ciphertext } = await fixture('non-recursive cleanup');
    okShareFetch(ciphertext);
    let stagingPath: string | undefined;
    privateDirectoryHooks.afterEnsure = async (path) => {
      stagingPath = path;
      await writeFile(join(path, 'someone-else'), 'keep me');
    };
    const dir = await tempDir();
    const result = await downloadShareToFile(url, join(dir, 'out.txt'));
    expect(await readFile(join(dir, 'out.txt'), 'utf8')).toBe('non-recursive cleanup');
    expect(result.cleanupWarning).toMatch(/staging directory/u);
    expect(await readFile(join(stagingPath!, 'someone-else'), 'utf8')).toBe('keep me');
    await expect(stat(join(stagingPath!, 'payload.bin'))).rejects.toThrow();
  });

  it('removes a partial copy and the staged plaintext when the copy fails', async () => {
    const { url, ciphertext } = await fixture('copy fails midway');
    okShareFetch(ciphertext);
    refuseHardLinks();
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    fileHandleHooks.afterOpen = (path, handle) => {
      if (basename(path) !== 'out.txt') return;
      const target = handle as unknown as { write: (...args: unknown[]) => Promise<unknown> };
      target.write = async () => {
        throw synthetic('ENOSPC');
      };
    };
    await expect(downloadShareToFile(url, out)).rejects.toThrow(/synthetic ENOSPC/u);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reports plaintext staging cleanup failure with the primary error as cause', async () => {
    const { url, ciphertext } = await fixture('cleanup report');
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await writeFile(out, 'old');
    okShareFetch(ciphertext);
    // Lock the directory read-only at the first plaintext write — staging exists and
    // payload.bin is open — so publication (the rename) fails first and staging cleanup then
    // fails too, leaving the rename error as the primary cause.
    const gate = holdFirstPayloadWrite();
    // Assigned in a callback, so the declared type must survive control-flow narrowing.
    let failure = undefined as Error | undefined;
    try {
      const pending = downloadShareToFile(url, out, { overwrite: true });
      const settled = pending.then(
        () => undefined,
        (error: unknown) => {
          failure = error as Error;
        },
      );
      await gate.writing;
      await chmod(dir, 0o555);
      gate.release();
      await settled;
    } finally {
      await chmod(dir, 0o755);
    }
    expect(await readFile(out, 'utf8')).toBe('old');
    expect(failure?.message).toMatch(/staging directory could not be fully removed/u);
    expect(failure?.message).toContain('.agent-drive-share-');
    expect((failure as { cause?: Error } | undefined)?.cause?.message).toMatch(
      /EACCES|permission denied/iu,
    );
    // The plaintext staging directory really is left behind and is identifiable for manual
    // removal (its payload was scrubbed through the still-open handle where possible).
    const leftovers = (await readdir(dir)).filter((n) => n.includes('.agent-drive-share-'));
    expect(leftovers).toHaveLength(1);
    await rm(join(dir, leftovers[0]!), { recursive: true, force: true });
  });

  it('scrubs the staged plaintext through the open handle when the parent is renamed', async () => {
    const { url, ciphertext } = await fixture('moved parent');
    const dir = await tempDir();
    const parent = join(dir, 'parent');
    await mkdir(parent);
    const out = join(parent, 'out.txt');
    const moved = join(dir, 'parent-moved');
    okShareFetch(ciphertext);
    // The parent is renamed at the first plaintext write, after the staging file was opened:
    // rm() on the old staging path cannot reach the plaintext, which now lives under the
    // moved directory.
    const gate = holdFirstPayloadWrite();
    const pending = downloadShareToFile(url, out);
    const assertion = expect(pending).rejects.toThrow(
      /staging directory could not be fully removed/u,
    );
    await gate.writing;
    await rename(parent, moved);
    gate.release();
    await assertion;
    // The retained handle followed the inode: the payload inside the moved staging directory
    // was truncated to zero rather than left with plaintext.
    const staging = (await readdir(moved)).find((n) => n.includes('.agent-drive-share-'));
    expect(staging).toBeDefined();
    const payload = await readFile(join(moved, staging!, 'payload.bin'));
    expect(payload.byteLength).toBe(0);
  });

  it('routes server-supplied requests through an injected cipher transport', async () => {
    const { url, ciphertext } = await fixture('via transport');
    const seen: Array<{ href: string; allowPrivate?: boolean }> = [];
    const transport: CipherTransport = async (target, _signal, options) => {
      seen.push({
        href: target.href,
        ...(options?.allowPrivateAddresses !== undefined
          ? { allowPrivate: options.allowPrivateAddresses }
          : {}),
      });
      if (target.pathname.includes('/api/shares/'))
        return {
          ok: true,
          status: 200,
          body: json(
            200,
            metadataBody(
              ciphertext.length,
              'https://storage.public-cdn.io/bucket/object?X-Amz-Signature=abc',
            ),
          ).body,
        };
      return { ok: true, status: 200, body: new Response(ciphertext).body };
    };
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    // The configured API origin makes the share origin trusted, but trust exempts private
    // access only — both HTTPS hops are still DNS-pinned through the transport.
    await downloadShareToFile(url, out, {
      apiUrl: 'https://x.test/api',
      cipherTransport: transport,
    });
    expect(await readFile(out, 'utf8')).toBe('via transport');
    expect(seen).toEqual([
      {
        href: 'https://x.test/api/shares/abcdefghijklmnopqrstuv',
        allowPrivate: true,
      },
      {
        href: 'https://storage.public-cdn.io/bucket/object?X-Amz-Signature=abc',
        allowPrivate: undefined,
      },
    ]);
  });

  it('never removes a foreign destination when the published inode does not match', async () => {
    const { url, ciphertext } = await fixture('impostor swap');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    // A same-UID writer replaces the just-published destination before the inode check: the
    // hard link briefly made out.txt our payload's inode, then a foreign file took the path.
    publicationHooks.afterLink = async (newPath) => {
      if (!newPath.endsWith('out.txt')) return;
      const foreign = join(dir, 'foreign.txt');
      await writeFile(foreign, 'foreign content');
      await rename(foreign, newPath);
    };
    try {
      await expect(downloadShareToFile(url, out)).rejects.toThrow(/does not match/u);
    } finally {
      publicationHooks.afterLink = undefined;
    }
    // Whatever sits at the destination is not ours to remove: the foreign file survives intact.
    expect(await readFile(out, 'utf8')).toBe('foreign content');
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('closes the payload handle when publication verification and staging cleanup both fail', async () => {
    const { url, ciphertext } = await fixture('handle close');
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    okShareFetch(ciphertext);
    let closes = 0;
    fileHandleHooks.afterOpen = async (path, handle) => {
      if (!path.endsWith('payload.bin')) return;
      const original = handle.close.bind(handle);
      handle.close = (async () => {
        closes += 1;
        await original();
      }) as typeof handle.close;
    };
    publicationHooks.afterLink = async (newPath) => {
      if (!newPath.endsWith('out.txt')) return;
      // Two simultaneous failures: the published destination is swapped so the inode check
      // throws AFTER commit, and the parent is locked read-only so staging removal fails —
      // the cleanup-failure report must not bypass the payload handle's close.
      const foreign = join(dir, 'foreign.txt');
      await writeFile(foreign, 'foreign content');
      await rename(foreign, newPath);
      await chmod(dir, 0o555);
    };
    try {
      await expect(downloadShareToFile(url, out)).rejects.toThrow(/could not be fully removed/u);
    } finally {
      publicationHooks.afterLink = undefined;
      fileHandleHooks.afterOpen = undefined;
      await chmod(dir, 0o755);
    }
    expect(closes).toBe(1);
  });

  it('does not scrub the published inode when a watcher moves the destination before verification', async () => {
    const { url, ciphertext } = await fixture('watcher move');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    const moved = join(dir, 'moved.txt');
    // A same-UID watcher renames the just-published destination between link() and the
    // pathname verification: publication already succeeded, so the staged inode is the user's
    // file at its new location and must NOT be truncated by the failure path.
    publicationHooks.afterLink = async (newPath) => {
      if (newPath.endsWith('out.txt')) await rename(newPath, moved);
    };
    try {
      await expect(downloadShareToFile(url, out)).rejects.toThrow();
    } finally {
      publicationHooks.afterLink = undefined;
    }
    expect(await readFile(moved, 'utf8')).toBe('watcher move');
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('never removes a pre-existing foreign probe-link path', async () => {
    const { url, ciphertext } = await fixture('probe foreign');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    // A foreign pathname already sits where this invocation's hard-link probe wants to link:
    // link() fails EEXIST, and cleanup must leave that foreign entry alone.
    let probeLinkPath: string | undefined;
    publicationHooks.beforeLink = async (_existingPath, newPath) => {
      if (newPath.endsWith('.link')) {
        probeLinkPath = newPath;
        await writeFile(probeLinkPath, 'foreign probe');
      }
    };
    // The failed probe falls back to copy publication and leaves the foreign entry alone.
    await downloadShareToFile(url, out);
    expect(probeLinkPath).toBeDefined();
    expect(await readFile(probeLinkPath!, 'utf8')).toBe('foreign probe');
    expect(await readFile(out, 'utf8')).toBe('probe foreign');
  });

  it('treats verified publication as the commit point: a later abort is not a failure', async () => {
    const { url, ciphertext } = await fixture('commit point');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    const controller = new AbortController();
    // The abort lands after the hard link published the verified inode but before the
    // function returns: the output file exists and is correct, so this must resolve.
    publicationHooks.afterLink = async (newPath) => {
      if (newPath.endsWith('out.txt')) controller.abort();
    };
    try {
      const result = await downloadShareToFile(url, out, { signal: controller.signal });
      expect(result.bytes).toBeGreaterThan(0);
    } finally {
      publicationHooks.afterLink = undefined;
    }
    expect(await readFile(out, 'utf8')).toBe('commit point');
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('scrubs the payload inode on failure even when staging removal succeeds', async () => {
    const { url, ciphertext } = await fixture('scrub before rm');
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    // A second hard link keeps the payload inode alive past the staging rm, so the test can
    // observe whether the plaintext was zeroed before unlink.
    const survivor = join(dir, 'survivor.bin');
    okShareFetch(ciphertext);
    const gate = holdFirstPayloadWrite();
    const promise = downloadShareToFile(url, out);
    // Held at the first plaintext write: pin the payload inode, race a competitor onto the
    // destination, then let the write proceed — publication fails the destination check.
    const payloadPath = await gate.writing;
    await link(payloadPath, survivor);
    await writeFile(out, 'competitor');
    gate.release();
    await expect(promise).rejects.toThrow(/changed|already exists/u);
    // rm(stagingDir) succeeded, but the scrub ran first: the surviving inode is zeroed.
    expect((await stat(survivor)).size).toBe(0);
    expect(await readFile(out, 'utf8')).toBe('competitor');
  });
});

describe('output path separators', () => {
  it.each(['report/', 'report\\', 'sub/report/'])(
    'rejects a trailing separator in %s before any fetch or path work',
    async (suffix) => {
      const { url, ciphertext } = await fixture('x');
      const calls = stubFetch(() => {
        throw new Error('fetch must not be called');
      });
      const dir = await tempDir();
      // A same-named file exists: without the separator check, basename() would collapse the
      // path and overwrite it.
      const report = join(dir, 'report');
      await writeFile(report, 'keep me');
      await expect(downloadShareToFile(url, join(dir, suffix))).rejects.toThrow(/separator/u);
      expect(calls).toHaveLength(0);
      expect(await readFile(report, 'utf8')).toBe('keep me');
    },
  );
});

describe('response body cleanup', () => {
  it('rejects a missing output directory before any fetch', async () => {
    const { url, ciphertext } = await fixture('data');
    const calls = okShareFetch(ciphertext);
    const dir = await tempDir();
    const missing = join(dir, 'no-such-dir', 'out.txt');
    await expect(downloadShareToFile(url, missing)).rejects.toThrow(/does not exist/u);
    expect(calls).toHaveLength(0);
  });

  it('cancels the ciphertext body when the staging directory cannot be created', async () => {
    const { url, ciphertext } = await fixture('data');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await writeFile(out, 'old');
    // The directory turns read-only exactly between ciphertext egress (marker created, body
    // open) and staging creation: mkdir fails, and the open ciphertext body must be cancelled.
    let stagingAttempted = false;
    privateDirectoryHooks.beforeEnsure = async () => {
      stagingAttempted = true;
      await chmod(dir, 0o555);
    };
    try {
      await expect(downloadShareToFile(url, out, { overwrite: true })).rejects.toThrow(
        /EACCES|permission denied/iu,
      );
      expect(stagingAttempted).toBe(true);
      expect(state.cancelled).toBe(true);
    } finally {
      await chmod(dir, 0o755);
    }
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('rejects an implausible declared ciphertext size before ciphertext egress', async () => {
    const { url, ciphertext } = await fixture('data');
    const calls = okShareFetch(ciphertext, { ciphertextSize: 10 });
    const dir = await tempDir();
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow(
      /ciphertext size|encrypted length/u,
    );
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
  });

  it('cancels the body and removes the staging directory on decryption failure', async () => {
    const { ciphertext } = await fixture('data');
    const wrongKey = shareKey();
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const dir = await tempDir();
    const url = `https://x.test/s/${SHARE_ID}#k=${wrongKey}`;
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow();
    expect(state.cancelled).toBe(true);
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('surfaces an output EPIPE, removes listeners, and cancels the body', async () => {
    const { url, ciphertext } = await fixture('stream me');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('EPIPE: broken pipe'));
      },
    });
    await expect(downloadShareToStream(url, output)).rejects.toThrow(/EPIPE/u);
    expect(state.cancelled).toBe(true);
    expect(output.listenerCount('error')).toBe(0);
    expect(output.listenerCount('drain')).toBe(0);
    expect(output.listenerCount('close')).toBe(0);
  });

  it('settles when the output stream is already closed', async () => {
    const { url, ciphertext } = await fixture('closed out');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    output.destroy();
    await expect(downloadShareToStream(url, output)).rejects.toThrow(/closed/iu);
    expect(state.cancelled).toBe(true);
  });

  it('settles when the output closes while a write is backpressured', async () => {
    const { url, ciphertext } = await fixture('backpressure');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, _callback) {
        // Never completes: the stream stays backpressured until it is destroyed.
      },
    });
    const promise = downloadShareToStream(url, output);
    await new Promise((resolve) => setTimeout(resolve, 20));
    output.destroy();
    await expect(promise).rejects.toThrow(/closed/iu);
    expect(state.cancelled).toBe(true);
    expect(output.listenerCount('error')).toBe(0);
    expect(output.listenerCount('close')).toBe(0);
    expect(output.listenerCount('drain')).toBe(0);
  });

  it('settles when the caller aborts while a write is backpressured', async () => {
    const { url, ciphertext } = await fixture('abort drain');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    let pendingWrite: ((err?: Error | null) => void) | undefined;
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        // Held open until the test completes it, like a stalled socket write.
        pendingWrite = callback;
      },
    });
    const controller = new AbortController();
    const promise = downloadShareToStream(url, output, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(promise).rejects.toThrow(/abort/iu);
    expect(state.cancelled).toBe(true);
    // The write is still outstanding: listeners stay until it reports back so a late callback
    // error or 'error' emit cannot surface unhandled.
    expect(output.listenerCount('error')).toBe(1);
    pendingWrite?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(output.listenerCount('error')).toBe(0);
    expect(output.listenerCount('close')).toBe(0);
    expect(output.listenerCount('drain')).toBe(0);
  });

  it('absorbs a late write error after abort without an unhandled error or listener leak', async () => {
    const { url, ciphertext } = await fixture('late epipe');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    let pendingWrite: ((err?: Error | null) => void) | undefined;
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        pendingWrite = callback;
      },
    });
    const controller = new AbortController();
    const promise = downloadShareToStream(url, output, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(promise).rejects.toThrow(/abort/iu);
    // The outstanding write now fails: its callback error and the stream's 'error' emit must
    // both be absorbed by the retained listener — no unhandled 'error', no leaked listeners.
    pendingWrite?.(new Error('EPIPE: broken pipe'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(output.listenerCount('error')).toBe(0);
    expect(output.listenerCount('close')).toBe(0);
    expect(output.listenerCount('drain')).toBe(0);
    expect(state.cancelled).toBe(true);
  });

  it('settles when a custom writable reports failure only through the write callback', async () => {
    const { url, ciphertext } = await fixture('callback only');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    // A minimal Writable-shaped object that calls the write callback with an error but never
    // emits 'error' or 'close': writeChunk must still settle via its callback fallback.
    const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
    const fake = {
      destroyed: false,
      writableClosed: false,
      write(...args: unknown[]) {
        const callback = args.find((arg) => typeof arg === 'function') as (
          err?: Error | null,
        ) => void;
        callback(new Error('callback-only failure'));
        return true;
      },
      once(event: string, fn: (...args: unknown[]) => void) {
        let set = handlers.get(event);
        if (!set) handlers.set(event, (set = new Set()));
        set.add(fn);
        return fake;
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        handlers.get(event)?.delete(fn);
        return fake;
      },
      listenerCount(event: string) {
        return handlers.get(event)?.size ?? 0;
      },
    } as unknown as Writable;
    await expect(downloadShareToStream(url, fake)).rejects.toThrow(/callback-only failure/u);
    expect(state.cancelled).toBe(true);
    expect(fake.listenerCount('error')).toBe(0);
    expect(fake.listenerCount('close')).toBe(0);
    expect(fake.listenerCount('drain')).toBe(0);
  });

  it('rejects oversized text shares before ciphertext egress and during decode', async () => {
    const { url, ciphertext } = await fixture('small');
    const calls = okShareFetch(ciphertext);
    // Declared plaintext is tiny, so cap below it: the metadata precheck must stop egress.
    await expect(downloadShareToText(url, { maxBytes: 1 })).rejects.toThrow(/--output/u);
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
    const text = await downloadShareToText(url, { maxBytes: 1024 });
    expect(text).toBe('small');
  });

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    1024 * 1024 + 1,
  ])('rejects invalid maxBytes %s before parsing the URL or fetching', async (maxBytes) => {
    const { url } = await fixture('x');
    const calls = stubFetch(() => {
      throw new Error('fetch must not be called');
    });
    await expect(downloadShareToText(url, { maxBytes })).rejects.toThrow(/maxBytes/iu);
    expect(calls).toHaveLength(0);
  });

  it('rejects when the authoritative metadata exceeds maxBytes even if the precheck passed', async () => {
    const { url, ciphertext } = await fixture('small');
    const calls = stubFetch((u) => {
      if (u.includes('metadataOnly=1')) return json(200, { ciphertextSize: ciphertext.length });
      if (u.includes('/api/shares/'))
        return json(
          200,
          metadataBody(10 * 1024 * 1024, 'https://storage.public-cdn.io/bucket/object?sig=1'),
        );
      return new Response(ciphertext, { status: 200 });
    });
    await expect(downloadShareToText(url, { maxBytes: 1024 })).rejects.toThrow(/--output/u);
    // The metadata-only precheck and the full metadata fetch ran; the ciphertext GET did not.
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
  });

  it('rejects an oversized share metadata body', async () => {
    const { url } = await fixture('x');
    stubFetch((u) =>
      u.includes('/api/shares/')
        ? new Response(
            JSON.stringify({
              ...metadataBody(10, 'https://storage.public-cdn.io/x'),
              pad: 'x'.repeat(20 * 1024),
            }),
            { status: 200 },
          )
        : new Response('unused', { status: 200 }),
    );
    const dir = await tempDir();
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow(
      /byte limit|exceeds/iu,
    );
  });

  it('rejects and cleans up when the caller aborts mid-download', async () => {
    const { url, ciphertext } = await fixture('abort me');
    const controller = new AbortController();
    let cipherController!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        cipherController = c;
        c.enqueue(ciphertext.subarray(0, 40));
      },
    });
    // A real fetch errors the body when its signal aborts; mirror that here.
    controller.signal.addEventListener('abort', () => {
      cipherController.error(new DOMException('The operation was aborted.', 'AbortError'));
    });
    stubFetch((u) =>
      u.includes('/api/shares/')
        ? json(200, metadataBody(ciphertext.length, 'https://storage.public-cdn.io/x'))
        : new Response(stream, { status: 200 }),
    );
    const dir = await tempDir();
    const promise = downloadShareToFile(url, join(dir, 'out.txt'), {
      signal: controller.signal,
    });
    // Abort after the ciphertext fetch has started streaming.
    setTimeout(() => controller.abort(), 10);
    await expect(promise).rejects.toThrow();
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });

  it('rejects without writing plaintext when the staging directory is replaced after verification', async () => {
    const { url, ciphertext } = await fixture('staging swap before open');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const dir = await tempDir();
    const outputPath = join(dir, 'report.bin');
    let stagingPath: string | undefined;
    const movedPath = join(dir, 'staging-original');
    // Simulates another local user renaming the verified private directory and planting a
    // replacement at the same path in the window before payload.bin is opened.
    privateDirectoryHooks.afterEnsure = async (path) => {
      stagingPath = path;
      await rename(path, movedPath);
      await mkdir(path, { mode: 0o777 });
    };
    try {
      await expect(downloadShareToFile(url, outputPath)).rejects.toThrow(
        /staging|changed|removed/iu,
      );
    } finally {
      privateDirectoryHooks.afterEnsure = undefined;
    }
    expect(stagingPath).toBeDefined();
    // The replacement directory must never receive plaintext: payload.bin is absent or empty.
    const payload = await readFile(join(stagingPath!, 'payload.bin')).catch(() => undefined);
    expect(payload === undefined || payload.byteLength === 0).toBe(true);
    await expect(stat(outputPath)).rejects.toThrow();
    expect(state.cancelled).toBe(true);
  });

  it('scrubs staged plaintext when the staging directory is replaced during the write', async () => {
    const { url, ciphertext } = await fixture('staging swap mid-write');
    const dir = await tempDir();
    const outputPath = join(dir, 'report.bin');
    okShareFetch(ciphertext);
    const movedPath = join(dir, 'staging-original');
    const gate = holdFirstPayloadWrite();
    const promise = downloadShareToFile(url, outputPath);
    // Held at the first plaintext write — staging verified, payload.bin open and re-checked.
    const stagingPath = dirname(await gate.writing);
    // Swap during the write: the handle keeps writing to the verified inode, which now lives
    // in the moved directory while the staging path resolves to the replacement.
    await rename(stagingPath, movedPath);
    await mkdir(stagingPath, { mode: 0o777 });
    gate.release();
    await expect(promise).rejects.toThrow();
    // The moved directory keeps our 0700 inode: cleanup must not delete the replacement, and
    // the plaintext must be zeroed through the still-open handle.
    await expect(stat(stagingPath!)).resolves.toMatchObject({});
    const scrubbed = await stat(join(movedPath, 'payload.bin'));
    expect(scrubbed.size).toBe(0);
    const impostor = await readFile(join(stagingPath!, 'payload.bin')).catch(() => undefined);
    expect(impostor === undefined || impostor.byteLength === 0).toBe(true);
    await expect(stat(outputPath)).rejects.toThrow();
  });

  // The output folder is the user's choice: a folder other users can write is a one-line
  // warning, not a refusal. Staging stays private (0700 directory, 0600 file).
  it('warns once and downloads into a world-writable non-sticky output parent', async () => {
    const { url, ciphertext } = await fixture('shared parent');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o777);
    const warnings: string[] = [];
    let stagingMode: number | undefined;
    privateDirectoryHooks.afterEnsure = async (path) => {
      stagingMode = (await stat(path)).mode & 0o777;
    };
    const outputPath = join(shared, 'report.txt');
    await downloadShareToFile(url, outputPath, { onWarning: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Warning: .*shared writable.*downloading anyway/u);
    expect(warnings[0]).not.toContain('\n');
    expect(stagingMode).toBe(0o700);
    expect(await readFile(outputPath, 'utf8')).toBe('shared parent');
    expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
    expect(await readdir(shared)).toEqual(['report.txt']);
  });

  it('warns about a shared-writable ancestor and still downloads', async () => {
    const { url, ciphertext } = await fixture('nested shared');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o777);
    // The immediate parent is private, but the shared grandparent can rename it — the whole
    // ancestor chain must be trusted before ciphertext egress.
    const privateChild = join(shared, 'private');
    await mkdir(privateChild);
    await chmod(privateChild, 0o700);
    const warnings: string[] = [];
    await downloadShareToFile(url, join(privateChild, 'report.txt'), {
      onWarning: (m) => warnings.push(m),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(shared);
    expect(await readFile(join(privateChild, 'report.txt'), 'utf8')).toBe('nested shared');
  });

  it('downloads into a sticky shared parent owned by the current user', async () => {
    const { url, ciphertext } = await fixture('sticky parent ok');
    okShareFetch(ciphertext);
    const dir = await tempDir();
    const shared = join(dir, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o1777);
    const outputPath = join(shared, 'report.txt');
    const warnings: string[] = [];
    const result = await downloadShareToFile(url, outputPath, {
      onWarning: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([]);
    expect(result.bytes).toBeGreaterThan(0);
    expect(await readFile(outputPath, 'utf8')).toBe('sticky parent ok');
    expect((await readdir(shared)).filter((n) => n.includes('agent-drive-share'))).toHaveLength(0);
  });
});
