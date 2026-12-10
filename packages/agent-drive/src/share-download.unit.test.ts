import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seal } from './crypto-format.js';
import { encodeBase64Url } from './crypto.js';
import {
  downloadShareToFile,
  downloadShareToStream,
  downloadShareToText,
  parseShareUrl,
} from './share-download.js';
import { Writable } from 'node:stream';

const getRandomValues = <T extends Uint8Array>(array: T) => webcrypto.getRandomValues(array);
const SHARE_ID = 'abcdefghijklmnopqrstuv';
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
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
    await downloadShareToFile(loopbackUrl, out);
    expect(await readFile(out, 'utf8')).toBe('dev');
    // The same storage URL is a plaintext downgrade when the share API is remote HTTPS.
    const httpsUrl = `https://x.test/s/${SHARE_ID}#k=${fileKey}`;
    const calls = okShareFetch(ciphertext, {
      downloadUrl: 'http://127.0.0.1:9000/agent-drive-local/key?X-Amz-Signature=abc',
    });
    await expect(downloadShareToFile(httpsUrl, join(dir, 'out2.txt'))).rejects.toThrow();
    expect(calls.filter((c) => !c.url.includes('/api/shares/'))).toHaveLength(0);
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

  it('allows a public IPv6 storage origin', async () => {
    const { url, ciphertext } = await fixture('v6 literal');
    okShareFetch(ciphertext, {
      downloadUrl: 'https://[2606:4700:4700::1111]/bucket/object?sig=1',
    });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(url, out);
    expect(await readFile(out, 'utf8')).toBe('v6 literal');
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
    // The share origin is the one the user configured; the public-destination policy only
    // applies to distinct storage origins.
    const shareUrl = `https://127.0.0.1:8443/s/${SHARE_ID}#k=${fileKey}`;
    okShareFetch(ciphertext, { downloadUrl: 'https://127.0.0.1:8443/s3/key?sig=1' });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await downloadShareToFile(shareUrl, out);
    expect(await readFile(out, 'utf8')).toBe('secure dev');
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
    expect((await readdir(dir)).filter((n) => n.includes('.tmp'))).toHaveLength(0);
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

  it('detects the output directory being replaced during the download', async () => {
    const { url, ciphertext } = await fixture('data');
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    stubFetch(async (u) => {
      if (u.includes('/api/shares/')) {
        // Replace the directory (new inode) while the metadata request is in flight.
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir);
        return json(200, metadataBody(ciphertext.length, 'https://storage.public-cdn.io/x'));
      }
      return new Response(ciphertext, { status: 200 });
    });
    await expect(downloadShareToFile(url, out)).rejects.toThrow(/changed/u);
    expect((await readdir(dir)).filter((n) => n.includes('agent-drive'))).toHaveLength(0);
  });

  it('reports plaintext temp cleanup failure with the primary error as cause', async () => {
    const { url, ciphertext } = await fixture('cleanup report');
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await writeFile(out, 'old');
    let pulls = 0;
    // ReadableStream calls pull() eagerly to fill its queue, so the first pull runs before the
    // temp file exists. The second pull only fires after the ciphertext chunk was consumed —
    // i.e. after open() — so locking the directory there fails publication and temp cleanup
    // while leaving the primary failure as the rename error.
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(ciphertext);
          return;
        }
        await chmod(dir, 0o555);
        controller.close();
      },
    });
    okShareFetch(ciphertext, { body: () => new Response(stream, { status: 200 }) });
    let failure: Error | undefined;
    try {
      await downloadShareToFile(url, out, { overwrite: true });
    } catch (error) {
      failure = error as Error;
    } finally {
      await chmod(dir, 0o755);
    }
    expect(failure?.message).toMatch(/temporary file could not be removed/u);
    expect(failure?.message).toContain('.agent-drive-share-');
    expect((failure as { cause?: Error } | undefined)?.cause?.message).toMatch(
      /EACCES|permission denied/iu,
    );
    // The plaintext temp really is left behind and is identifiable for manual removal.
    const leftovers = (await readdir(dir)).filter((n) => n.includes('.agent-drive-share-'));
    expect(leftovers).toHaveLength(1);
    await rm(join(dir, leftovers[0]!), { force: true });
  });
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

  it('cancels the ciphertext body when the temp file cannot be created', async () => {
    const { url, ciphertext } = await fixture('data');
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const dir = await tempDir();
    const out = join(dir, 'out.txt');
    await writeFile(out, 'old');
    // Overwrite mode skips the pre-egress link probe, so the read-only directory lets the
    // download reach temp creation before failing — the ciphertext body must still be cancelled.
    await chmod(dir, 0o555);
    try {
      await expect(downloadShareToFile(url, out, { overwrite: true })).rejects.toThrow();
      expect(state.cancelled).toBe(true);
    } finally {
      await chmod(dir, 0o755);
    }
    expect((await readdir(dir)).filter((n) => n.includes('.tmp'))).toHaveLength(0);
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

  it('cancels the body and cleans the temp file on decryption failure', async () => {
    const { ciphertext } = await fixture('data');
    const wrongKey = shareKey();
    const { response, state } = openCipherBody(ciphertext);
    okShareFetch(ciphertext, { body: () => response });
    const dir = await tempDir();
    const url = `https://x.test/s/${SHARE_ID}#k=${wrongKey}`;
    await expect(downloadShareToFile(url, join(dir, 'out.txt'))).rejects.toThrow();
    expect(state.cancelled).toBe(true);
    expect((await readdir(dir)).filter((n) => n.includes('.tmp'))).toHaveLength(0);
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
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, _callback) {
        // Never completes: the stream stays backpressured until the caller aborts.
      },
    });
    const controller = new AbortController();
    const promise = downloadShareToStream(url, output, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(promise).rejects.toThrow(/abort/iu);
    expect(state.cancelled).toBe(true);
    expect(output.listenerCount('error')).toBe(0);
    expect(output.listenerCount('close')).toBe(0);
    expect(output.listenerCount('drain')).toBe(0);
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
    expect((await readdir(dir)).filter((n) => n.includes('.tmp'))).toHaveLength(0);
  });
});
