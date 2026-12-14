import { describe, expect, it, vi } from 'vitest';
import { AgentDriveApiError } from './client.js';
import { splitParts, uploadParts, type MultipartDeps } from './multipart-upload.js';

async function* source(sizes: number[]) {
  let value = 0;
  for (const size of sizes) {
    const chunk = new Uint8Array(size);
    for (let i = 0; i < size; i++) chunk[i] = value++ % 251;
    yield chunk;
  }
}

async function collect(iterable: AsyncIterable<Uint8Array>) {
  const out: Uint8Array[] = [];
  for await (const item of iterable) out.push(item.slice());
  return out;
}

describe('splitParts', () => {
  it('re-chunks any input into full-size parts and one shorter last part, preserving bytes', async () => {
    const parts = await collect(splitParts(source([3, 10, 1, 7]), 4));
    expect(parts.map((part) => part.byteLength)).toEqual([4, 4, 4, 4, 4, 1]);
    const joined = Buffer.concat(parts);
    expect([...joined]).toEqual(Array.from({ length: 21 }, (_, i) => i));
  });

  it('emits no empty trailing part when the size is an exact multiple', async () => {
    const parts = await collect(splitParts(source([8]), 4));
    expect(parts.map((part) => part.byteLength)).toEqual([4, 4]);
  });
});

function harness(fail: (partNumber: number, attempt: number) => unknown) {
  const requests: [number, string | undefined][] = [];
  const sends: { url: string; bytes: number[] }[] = [];
  const sleeps: number[] = [];
  const attempts = new Map<number, number>();
  let created = 0;
  const deps: MultipartDeps = {
    requestPart: async (partNumber, uploadId) => {
      requests.push([partNumber, uploadId]);
      const id = uploadId ?? `upload-${++created}`;
      return { uploadId: id, uploadUrl: `https://s.test/${id}/${partNumber}` };
    },
    sendPart: async (url, bytes) => {
      const partNumber = Number(url.split('/').pop());
      const attempt = (attempts.get(partNumber) ?? 0) + 1;
      attempts.set(partNumber, attempt);
      sends.push({ url, bytes: [...bytes] });
      const error = fail(partNumber, attempt);
      if (error) throw error;
      return `"etag-${partNumber}"`;
    },
    sleep: async (ms) => void sleeps.push(ms),
  };
  return { deps, requests, sends, sleeps };
}

describe('uploadParts', () => {
  it('assembles ETags in part order under one upload id', async () => {
    const h = harness(() => undefined);
    const result = await uploadParts(source([10]), h.deps, { partBytes: 4 });
    expect(result).toEqual({
      uploadId: 'upload-1',
      parts: [
        { partNumber: 1, etag: '"etag-1"' },
        { partNumber: 2, etag: '"etag-2"' },
        { partNumber: 3, etag: '"etag-3"' },
      ],
    });
    // The first request starts the upload; every later one names it.
    expect(h.requests).toEqual([
      [1, undefined],
      [2, 'upload-1'],
      [3, 'upload-1'],
    ]);
  });

  it('retries a dropped part with the same bytes and a fresh URL, without re-reading the source', async () => {
    let pulls = 0;
    async function* counted() {
      for await (const chunk of source([8])) {
        pulls += 1;
        yield chunk;
      }
    }
    const h = harness((part, attempt) =>
      part === 2 && attempt < 3 ? new TypeError('fetch failed') : undefined,
    );
    const result = await uploadParts(counted(), h.deps, { uploadId: 'existing', partBytes: 4 });
    expect(pulls).toBe(1);
    const partTwo = h.sends.filter((send) => send.url.endsWith('/2'));
    expect(partTwo).toHaveLength(3);
    expect(partTwo[1]!.bytes).toEqual(partTwo[0]!.bytes);
    expect(partTwo[2]!.bytes).toEqual([4, 5, 6, 7]);
    expect(h.requests.filter(([part]) => part === 2)).toHaveLength(3);
    expect(h.sleeps).toEqual([1000, 2000]);
    expect(result.parts).toHaveLength(2);
  });

  it('honors Retry-After on a rate-limited part request', async () => {
    const h = harness(() => undefined);
    let first = true;
    const requestPart = h.deps.requestPart;
    h.deps.requestPart = async (n, id) => {
      if (first) {
        first = false;
        throw new AgentDriveApiError('rate_limited', 429, 'slow down', { retryAfter: 7 });
      }
      return requestPart(n, id);
    };
    await uploadParts(source([4]), h.deps, { partBytes: 4 });
    expect(h.sleeps).toEqual([7000]);
  });

  it('does not retry a terminal API error such as an expired intent', async () => {
    const h = harness(() => undefined);
    h.deps.requestPart = async () => {
      throw new AgentDriveApiError('conflict', 409, 'The upload intent has expired.');
    };
    await expect(uploadParts(source([4]), h.deps, { partBytes: 4 })).rejects.toMatchObject({
      status: 409,
    });
    expect(h.sleeps).toEqual([]);
  });

  it('gives up after a bounded number of attempts', async () => {
    const h = harness(() => new AgentDriveApiError('storage_error', 503, 'down'));
    await expect(uploadParts(source([4]), h.deps, { partBytes: 4 })).rejects.toMatchObject({
      status: 503,
    });
    expect(h.sends).toHaveLength(8);
    expect(Math.max(...h.sleeps)).toBe(30_000);
  });

  it('stops at once on abort, including during a backoff wait', async () => {
    const controller = new AbortController();
    const h = harness(() => new TypeError('fetch failed'));
    h.deps.signal = controller.signal;
    h.deps.sleep = async () => {
      controller.abort(new Error('user cancelled'));
      throw controller.signal.reason;
    };
    await expect(uploadParts(source([4]), h.deps, { partBytes: 4 })).rejects.toThrow(
      'user cancelled',
    );
    expect(h.sends).toHaveLength(1);
  });

  it('uses the target from the start request for part 1 instead of asking again', async () => {
    const h = harness(() => undefined);
    await uploadParts(source([8]), h.deps, {
      partBytes: 4,
      first: { uploadId: 'started', uploadUrl: 'https://s.test/started/1' },
    });
    expect(h.requests).toEqual([[2, 'started']]);
    expect(h.sends.map((send) => send.url)).toEqual([
      'https://s.test/started/1',
      'https://s.test/started/2',
    ]);
  });

  it('refuses to send a part whose size differs from the length the server signed', async () => {
    const h = harness(() => undefined);
    const requestPart = h.deps.requestPart;
    h.deps.requestPart = async (n, id) => ({ ...(await requestPart(n, id)), contentLength: 3 });
    await expect(uploadParts(source([4]), h.deps, { partBytes: 4 })).rejects.toMatchObject({
      status: 400,
    });
    expect(h.sends).toEqual([]);
  });

  it('keeps the intent alive while a slow part is in flight', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const keepAlives: number[] = [];
      const upload = uploadParts(
        source([4]),
        {
          requestPart: async () => ({ uploadId: 'u', uploadUrl: 'https://s.test/u/1' }),
          sendPart: () =>
            new Promise<string>((resolve) => {
              finish = () => resolve('"e"');
            }),
          keepAlive: async (partNumber) => void keepAlives.push(partNumber),
        },
        { partBytes: 4 },
      );
      // 17 minutes for one part, as at 16 KiB/s shared by two uploads: well past the
      // 10-minute intent lifetime without a keepalive.
      await vi.advanceTimersByTimeAsync(17 * 60_000);
      finish();
      await expect(upload).resolves.toMatchObject({ uploadId: 'u' });
      expect(keepAlives).toEqual([1, 1, 1, 1]);
      // The keepalive stops with the part.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(keepAlives).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects at once on abort even while the source is stalled', async () => {
    const controller = new AbortController();
    async function* stalled(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(2);
      await new Promise(() => undefined);
    }
    const h = harness(() => undefined);
    h.deps.signal = controller.signal;
    const upload = uploadParts(stalled(), h.deps, { partBytes: 4 });
    setTimeout(() => controller.abort(new Error('stop now')), 5);
    await expect(upload).rejects.toThrow('stop now');
  });
});
