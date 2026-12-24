import { beforeAll, describe, expect, it } from 'vitest';
import { AgentDriveApiError, AgentDriveClient } from './client.js';
import { runCheck } from './check.js';
import { DriveCryptoError, encryptFile, generateDriveKey } from './crypto.js';

const DRIVE = '55555555-5555-4555-8555-555555555555';
const rightKey = generateDriveKey();
const wrongKey = generateDriveKey();
let goodEnvelope: string;
let otherEnvelope: string;

beforeAll(async () => {
  goodEnvelope = (await encryptFile(new Uint8Array([1]), rightKey)).wrappedKey;
  otherEnvelope = (await encryptFile(new Uint8Array([2]), wrongKey)).wrappedKey;
});

type Behavior = {
  items?: { wrappedKey?: string }[];
  search?: () => Response | Promise<Response>;
};

function server(behavior: Behavior) {
  const urls: string[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.includes('/search')) {
      if (behavior.search) return behavior.search();
      return Response.json({ items: behavior.items ?? [], nextCursor: null });
    }
    if (url.endsWith('/trace-inbox')) return Response.json({ inbox: null });
    if (url.endsWith('/put')) {
      const { ciphertextSize } = JSON.parse(String(init?.body)) as { ciphertextSize: number };
      return Response.json(
        { intentId: 'i', uploadUrl: 'http://localhost:9000/u', ciphertextSize },
        { status: 201 },
      );
    }
    if (url === 'http://localhost:9000/u') {
      if (init?.body instanceof ReadableStream) await new Response(init.body).arrayBuffer();
      return new Response('', { status: 200 });
    }
    return Response.json({ version: { id: 'v' } });
  };
  const count = (needle: string) => urls.filter((u) => u.includes(needle)).length;
  return { fetch, urls, count };
}

const client = (s: ReturnType<typeof server>, key = rightKey) =>
  new AgentDriveClient({
    apiUrl: 'http://localhost:3000',
    apiKey: 'token',
    driveKey: key,
    fetch: s.fetch,
  });

async function* chunks() {
  yield new Uint8Array([1, 2, 3]);
}

describe('drive key check before writes', () => {
  it('refuses a wrong key on a drive with files, before any upload intent', async () => {
    const s = server({ items: [{ wrappedKey: goodEnvelope }] });
    const c = client(s, wrongKey);
    const error = await c.put(DRIVE, '/a', new Uint8Array([1])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveCryptoError);
    const message = (error as Error).message;
    expect(message).toMatch(/does not match/);
    expect(message).toMatch(/Nothing was uploaded/);
    expect(message).toMatch(/AGENT_DRIVE_KEY_<DRIVE_ID>/);
    expect(message).not.toContain(wrongKey);
    await expect(c.putStream(DRIVE, '/b', chunks(), 3)).rejects.toBeInstanceOf(DriveCryptoError);
    expect(s.count('/put')).toBe(0);
    expect(s.count('localhost:9000')).toBe(0);
    expect(s.count('/commit')).toBe(0);
  });

  it('accepts the right key and checks once over several writes, concurrent or not', async () => {
    const s = server({ items: [{ wrappedKey: goodEnvelope }] });
    const c = client(s);
    await Promise.all([
      c.put(DRIVE, '/a', new Uint8Array([1])),
      c.putStream(DRIVE, '/b', chunks(), 3),
      c.put(DRIVE, '/c', new Uint8Array([1])),
    ]);
    await c.put(DRIVE, '/d', new Uint8Array([1]));
    expect(s.count('/search')).toBe(1);
    expect(s.count('/put')).toBe(4);
  });

  it('lets a write to an empty drive with no inbox proceed', async () => {
    const s = server({ items: [] });
    await client(s).put(DRIVE, '/a', new Uint8Array([1]));
    expect(s.count('/put')).toBe(1);
  });

  it('proceeds when the API key cannot read (403)', async () => {
    const s = server({
      search: () =>
        Response.json(
          { error: { code: 'permission_denied', message: 'insufficient scope' } },
          { status: 403 },
        ),
    });
    const c = client(s, wrongKey);
    await c.put(DRIVE, '/a', new Uint8Array([1]));
    expect(s.count('/put')).toBe(1);
  });

  it('fails the write on a network error and checks again on the next write', async () => {
    let fail = true;
    const s = server({
      search: () => {
        if (fail) throw new TypeError('fetch failed');
        return Response.json({ items: [{ wrappedKey: goodEnvelope }], nextCursor: null });
      },
    });
    const c = client(s);
    await expect(c.put(DRIVE, '/a', new Uint8Array([1]))).rejects.toThrow(/fetch failed/);
    expect(s.count('/put')).toBe(0);
    fail = false;
    await c.put(DRIVE, '/a', new Uint8Array([1]));
    expect(s.count('/search')).toBe(2);
    expect(s.count('/put')).toBe(1);
  });

  it('fails the write on 401, 5xx and a 403 that is not about the key scope', async () => {
    for (const status of [401, 403, 503]) {
      const s = server({
        search: () => Response.json({ error: { code: 'x', message: 'nope' } }, { status }),
      });
      const error = await client(s)
        .put(DRIVE, '/a', new Uint8Array([1]))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentDriveApiError);
      expect((error as AgentDriveApiError).status).toBe(status);
      expect(s.count('/put')).toBe(0);
    }
  });

  it('passes when one damaged envelope sits among good ones', async () => {
    const s = server({
      items: [
        { wrappedKey: 'damaged' },
        { wrappedKey: otherEnvelope },
        { wrappedKey: goodEnvelope },
      ],
    });
    await client(s).put(DRIVE, '/a', new Uint8Array([1]));
    expect(s.count('/put')).toBe(1);
  });

  it('checks a replaced key again', async () => {
    const s = server({ items: [{ wrappedKey: goodEnvelope }] });
    let key = rightKey;
    const c = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey: () => key,
      fetch: s.fetch,
    });
    await c.put(DRIVE, '/a', new Uint8Array([1]));
    key = wrongKey;
    await expect(c.put(DRIVE, '/b', new Uint8Array([1]))).rejects.toBeInstanceOf(DriveCryptoError);
    expect(s.count('/put')).toBe(1);
  });

  it('checks again after the drive was empty', async () => {
    const behavior: Behavior = { items: [] };
    const s = server(behavior);
    const c = client(s, wrongKey);
    await c.put(DRIVE, '/a', new Uint8Array([1]));
    behavior.items = [{ wrappedKey: goodEnvelope }];
    await expect(c.put(DRIVE, '/b', new Uint8Array([1]))).rejects.toBeInstanceOf(DriveCryptoError);
    expect(s.count('/put')).toBe(1);
  });

  it('stops waiting for a stalled check when the write is cancelled', async () => {
    const s = server({ search: () => new Promise<Response>(() => {}) });
    const abort = new AbortController();
    const write = client(s).put(DRIVE, '/a', new Uint8Array([1]), { signal: abort.signal });
    abort.abort(new Error('cancelled'));
    await expect(write).rejects.toThrow('cancelled');
    expect(s.count('/put')).toBe(0);
  });

  it('putEncrypted refuses a wrong drive key and a file made with another key', async () => {
    const s = server({ items: [{ wrappedKey: goodEnvelope }] });
    const bytes = new Uint8Array([1]);
    await expect(
      client(s, wrongKey).putEncrypted(DRIVE, '/a', bytes, otherEnvelope),
    ).rejects.toThrow(/does not match/);
    await expect(client(s).putEncrypted(DRIVE, '/a', bytes, otherEnvelope)).rejects.toMatchObject({
      code: 'decryption_failed',
    });
    expect(s.count('/put')).toBe(0);
    await client(s).putEncrypted(DRIVE, '/a', bytes, goodEnvelope);
    expect(s.count('/put')).toBe(1);
  });

  it('does not cache a mismatch as success', async () => {
    const s = server({ items: [{ wrappedKey: goodEnvelope }] });
    const c = client(s, wrongKey);
    await expect(c.put(DRIVE, '/a', new Uint8Array([1]))).rejects.toBeInstanceOf(DriveCryptoError);
    await expect(c.put(DRIVE, '/a', new Uint8Array([1]))).rejects.toBeInstanceOf(DriveCryptoError);
    expect(s.count('/put')).toBe(0);
  });
});

describe('check with a wrong key when the recent feed is all check.txt writes', () => {
  const feed = () =>
    Response.json({
      items: Array.from({ length: 50 }, (_, i) => ({
        id: String(i),
        operation: 'put',
        path: '/.agent-drive/check.txt',
      })),
      nextCursor: null,
      latestCursor: null,
    });

  it('fails at the client guard and sends no upload intent', async () => {
    const s = server({ items: [{ wrappedKey: goodEnvelope }] });
    const inner = s.fetch;
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/recent')
        ? (s.urls.push(`GET ${String(input)}`), feed())
        : inner(input, init);
    const c = new AgentDriveClient({
      apiUrl: 'http://localhost:3000',
      apiKey: 'token',
      driveKey: wrongKey,
      fetch,
    });
    const error = await runCheck(c, DRIVE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveCryptoError);
    expect((error as Error).message).toMatch(/does not match/);
    expect(s.count('/recent')).toBe(1);
    expect(s.count('POST')).toBe(0);
    expect(s.count('localhost:9000')).toBe(0);
  });
});
