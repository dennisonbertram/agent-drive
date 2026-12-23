import { answerKeyCheck } from './test-key-check-fetch.js';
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
      fetch: answerKeyCheck(singlePutServer(chunks)),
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
      fetch: answerKeyCheck(singlePutServer(chunks)),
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
      fetch: answerKeyCheck(singlePutServer([])),
      uploadRateLimiter: new RateLimiter(16 * 1024, clock),
    });
    const upload = client.putStream('d', '/x', plaintext(1024 * 1024), 1024 * 1024, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('cancelled by user')), 10);
    await expect(upload).rejects.toThrow('cancelled by user');
  });
});
