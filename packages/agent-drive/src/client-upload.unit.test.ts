import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AgentDriveClient } from './client.js';
import { RateLimiter, type RateClock } from './rate-limit.js';

const driveKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const version = {
  id: '00000000-0000-4000-8000-000000000001',
  path: '/x',
  ciphertextSize: 1,
  plaintextSize: 1,
  wrappedKey: 'k',
  agentId: null,
  machineId: null,
  userId: null,
  tags: [],
  description: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

async function* plaintext(bytes: number) {
  for (let sent = 0; sent < bytes; sent += 1024 * 1024)
    yield new Uint8Array(Math.min(1024 * 1024, bytes - sent));
}

/** A fake API + single-PUT storage that records the body chunk sizes it receives. */
function singlePutServer(bodyChunks: number[]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/put')) {
      const { ciphertextSize } = JSON.parse(String(init?.body)) as { ciphertextSize: number };
      return Response.json(
        { intentId: 'i', uploadUrl: 'http://localhost:9000/u', ciphertextSize },
        { status: 201 },
      );
    }
    if (url === 'http://localhost:9000/u') {
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        bodyChunks.push(next.value.byteLength);
      }
      return new Response('', { status: 200 });
    }
    return Response.json({ version }, { status: 200 });
  };
}

describe('upload rate limit', () => {
  it('leaves the ciphertext stream untouched when no limit is set', async () => {
    const chunks: number[] = [];
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: singlePutServer(chunks),
    });
    await client.putStream('d', '/x', plaintext(3 * 1024 * 1024), 3 * 1024 * 1024);
    expect(Math.max(...chunks)).toBeGreaterThan(1024 * 1024);
  });

  it('paces the upload body through the limiter and still commits', async () => {
    const chunks: number[] = [];
    let time = 0;
    const clock: RateClock = { now: () => time, sleep: async (ms) => void (time += ms) };
    const rate = 1024 * 1024;
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: singlePutServer(chunks),
      uploadRateLimiter: new RateLimiter(rate, clock),
    });
    await expect(
      client.putStream('d', '/x', plaintext(3 * 1024 * 1024), 3 * 1024 * 1024),
    ).resolves.toMatchObject({ id: version.id });
    const total = chunks.reduce((sum, size) => sum + size, 0);
    expect(total).toBeGreaterThan(3 * 1024 * 1024);
    expect(Math.max(...chunks)).toBeLessThanOrEqual(64 * 1024);
    expect(time).toBeGreaterThanOrEqual(((total - rate / 8) / rate) * 1000 - 1);
  });

  it('aborts an upload that is waiting on the limiter', async () => {
    const clock: RateClock = {
      now: () => 0,
      sleep: (_ms, signal) =>
        new Promise((_resolve, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    };
    const controller = new AbortController();
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: singlePutServer([]),
      uploadRateLimiter: new RateLimiter(16 * 1024, clock),
    });
    const upload = client.putStream('d', '/x', plaintext(1024 * 1024), 1024 * 1024, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('cancelled by user')), 10);
    await expect(upload).rejects.toThrow('cancelled by user');
  });
});

type Event = { kind: string; partNumber?: number; size?: number; hash?: string; body?: unknown };

/** A fake API + S3 that speaks put-part / put-complete and records every step. */
function multipartServer(
  options: {
    dropPart?: number;
    oldServer?: boolean;
    startFailures?: number;
    missingIntent?: boolean;
  } = {},
) {
  const events: Event[] = [];
  let dropped = false;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const readBody = async () => {
      const body = init?.body;
      if (body instanceof Uint8Array) return body;
      const chunks: Uint8Array[] = [];
      const reader = (body as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(next.value);
      }
      return Buffer.concat(chunks);
    };
    if (url.pathname.endsWith('/put')) {
      const { ciphertextSize } = JSON.parse(String(init?.body)) as { ciphertextSize: number };
      return Response.json(
        { intentId: 'i', uploadUrl: 'http://localhost:9000/single', ciphertextSize },
        { status: 201 },
      );
    }
    if (url.pathname.endsWith('/put-part')) {
      if (options.oldServer)
        return Response.json(
          { error: { code: 'not_found', message: 'Endpoint not found.' } },
          { status: 404 },
        );
      if (options.missingIntent)
        return Response.json(
          { error: { code: 'not_found', message: 'Upload intent not found.' } },
          { status: 404 },
        );
      if (options.startFailures && options.startFailures > 0) {
        options.startFailures -= 1;
        events.push({ kind: 'start-503' });
        return Response.json(
          { error: { code: 'internal_error', message: 'Storage is busy.', retryAfter: 1 } },
          { status: 503 },
        );
      }
      const body = JSON.parse(String(init?.body)) as { partNumber: number; uploadId?: string };
      events.push({ kind: 'put-part', partNumber: body.partNumber, body });
      return Response.json({
        uploadId: 'up-1',
        uploadUrl: `http://localhost:9000/part?partNumber=${body.partNumber}`,
      });
    }
    if (url.pathname === '/part') {
      const partNumber = Number(url.searchParams.get('partNumber'));
      const bytes = await readBody();
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (partNumber === options.dropPart && !dropped) {
        dropped = true;
        events.push({ kind: 'dropped', partNumber, hash });
        throw new TypeError('fetch failed');
      }
      events.push({ kind: 'part', partNumber, size: bytes.byteLength, hash });
      return new Response('', { status: 200, headers: { etag: `"e${partNumber}"` } });
    }
    if (url.pathname === '/single') {
      events.push({ kind: 'single', size: (await readBody()).byteLength });
      return new Response('', { status: 200 });
    }
    if (url.pathname.endsWith('/put-complete')) {
      events.push({ kind: 'complete', body: JSON.parse(String(init?.body)) });
      return Response.json({ intentId: 'i', completed: true });
    }
    events.push({ kind: 'commit' });
    return Response.json({ version }, { status: 200 });
  };
  return { events, fetcher };
}

describe('multipart upload', () => {
  const MiB = 1024 * 1024;

  it('uploads a large file in 8 MiB parts, assembles the ETags, then commits', async () => {
    const server = multipartServer();
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    const order: string[] = [];
    await client.putStream('d', '/big', plaintext(65 * MiB), 65 * MiB, {
      onUploadComplete: () => void order.push('upload-complete'),
    });
    const parts = server.events.filter((event) => event.kind === 'part');
    expect(parts.map((part) => part.partNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(parts.slice(0, 8).every((part) => part.size === 8 * MiB)).toBe(true);
    expect(parts[8]!.size).toBeGreaterThan(MiB);
    expect(server.events.some((event) => event.kind === 'single')).toBe(false);
    const complete = server.events.find((event) => event.kind === 'complete')!;
    expect(complete.body).toEqual({
      intentId: 'i',
      uploadId: 'up-1',
      parts: parts.map((part) => ({ partNumber: part.partNumber, etag: `"e${part.partNumber}"` })),
    });
    // The upload starts with no uploadId, then every part names the one the server returned.
    const requests = server.events.filter((event) => event.kind === 'put-part');
    expect(requests[0]!.body).toEqual({ intentId: 'i', partNumber: 1 });
    expect(
      requests.slice(1).every((event) => (event.body as { uploadId?: string }).uploadId === 'up-1'),
    ).toBe(true);
    expect(server.events.at(-1)!.kind).toBe('commit');
    expect(order).toEqual(['upload-complete']);
  });

  it('resends the same bytes for a part whose connection dropped', async () => {
    const server = multipartServer({ dropPart: 2 });
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    await client.putStream('d', '/big', plaintext(65 * MiB), 65 * MiB);
    const dropped = server.events.find((event) => event.kind === 'dropped')!;
    const resent = server.events.find((event) => event.kind === 'part' && event.partNumber === 2)!;
    expect(resent.hash).toBe(dropped.hash);
    expect(server.events.filter((event) => event.kind === 'complete')).toHaveLength(1);
  });

  it('falls back to one PUT against a server without put-part', async () => {
    const server = multipartServer({ oldServer: true });
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    await client.putStream('d', '/big', plaintext(65 * MiB), 65 * MiB);
    expect(server.events.map((event) => event.kind)).toEqual(['single', 'commit']);
  });

  it('keeps small files on the single PUT', async () => {
    const server = multipartServer();
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    await client.putStream('d', '/small', plaintext(MiB), MiB);
    expect(server.events.map((event) => event.kind)).toEqual(['single', 'commit']);
  });

  it('goes part by part when a rate cap would keep one PUT open for over five minutes', async () => {
    const server = multipartServer();
    let time = 0;
    const clock: RateClock = { now: () => time, sleep: async (ms) => void (time += ms) };
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
      uploadRateLimiter: new RateLimiter(16 * 1024, clock),
    });
    await client.putStream('d', '/slow', plaintext(6 * MiB), 6 * MiB);
    expect(server.events.filter((event) => event.kind === 'part')).toHaveLength(1);
    // The cap applied to the part body: 6 MiB at 16 KiB/s is about 384 s.
    expect(time / 1000).toBeGreaterThan(380);
  });

  it('retries a start that storage answered with 503', async () => {
    const server = multipartServer({ startFailures: 1 });
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    await client.putStream('d', '/big', plaintext(65 * MiB), 65 * MiB);
    expect(server.events[0]!.kind).toBe('start-503');
    expect(server.events.at(-1)!.kind).toBe('commit');
  });

  it('fails, without falling back to one PUT, when the intent itself is not found', async () => {
    const server = multipartServer({ missingIntent: true });
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    await expect(
      client.putStream('d', '/big', plaintext(65 * MiB), 65 * MiB),
    ).rejects.toMatchObject({ status: 404, message: 'Upload intent not found.' });
    expect(server.events).toEqual([]);
  });

  it('sends a small file part by part at the 16 KiB/s cap so the intent cannot expire', async () => {
    const server = multipartServer();
    let time = 0;
    const clock: RateClock = { now: () => time, sleep: async (ms) => void (time += ms) };
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
      uploadRateLimiter: new RateLimiter(16 * 1024, clock),
    });
    await client.putStream('d', '/two-mib', plaintext(2 * MiB), 2 * MiB);
    expect(server.events.some((event) => event.kind === 'single')).toBe(false);
    expect(server.events.filter((event) => event.kind === 'part')).toHaveLength(1);
  });

  it('uploads a large in-memory buffer (put) part by part too', async () => {
    const server = multipartServer();
    const client = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey,
      fetch: server.fetcher,
    });
    await client.put('d', '/buffer', new Uint8Array(65 * MiB), { mode: 'overwrite' });
    expect(server.events.filter((event) => event.kind === 'part')).toHaveLength(9);
    expect(server.events.some((event) => event.kind === 'single')).toBe(false);
  });
});
