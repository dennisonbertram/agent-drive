import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDriveClient } from './client.js';
import { encodeBase64Url } from './crypto.js';
import { seal } from './crypto-format.js';
import { createMcpServer } from './mcp.js';

const API = 'http://127.0.0.1:3000';
const SHARE_ID = 'abcdefghijklmnopqrstuv';

async function connect(remote: boolean) {
  const server = createMcpServer(
    new AgentDriveClient({ apiUrl: API, apiKey: 'share-get-test' }),
    (driveId) => driveId ?? '11111111-1111-4111-8111-111111111111',
    { remote },
  );
  const client = new Client({ name: 'share-get-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

async function stubShare(plaintext: string) {
  const keyBytes = webcrypto.getRandomValues(new Uint8Array(32));
  const key = encodeBase64Url(keyBytes);
  const ciphertext = await seal(
    new TextEncoder().encode(plaintext),
    keyBytes,
    webcrypto.getRandomValues(new Uint8Array(8)),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/shares/'))
        return new Response(
          JSON.stringify({
            name: 'note.txt',
            ciphertextSize: ciphertext.length,
            expiresAt: '2027-01-01T00:00:00.000Z',
            downloadUrl: `${API}/blob`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      return new Response(new Uint8Array(ciphertext), { status: 200 });
    }),
  );
  return { url: `${API}/s/${SHARE_ID}#k=${key}`, key };
}

const bodyOf = (result: unknown) =>
  JSON.parse((result as { content: { text: string }[] }).content[0]!.text).data;

afterEach(() => vi.unstubAllGlobals());

describe('share_get MCP tool', () => {
  it('is listed locally and absent from the hosted server', async () => {
    const local = await connect(false);
    const remote = await connect(true);
    try {
      expect((await local.client.listTools()).tools.map((t) => t.name)).toContain('share_get');
      expect((await remote.client.listTools()).tools.map((t) => t.name)).not.toContain('share_get');
    } finally {
      await local.close();
      await remote.close();
    }
  });

  it('returns small text inline', async () => {
    const { url } = await stubShare('hello share');
    const { client, close } = await connect(false);
    try {
      const result = await client.callTool({ name: 'share_get', arguments: { url } });
      expect(result.isError).toBeFalsy();
      expect(bodyOf(result)).toEqual({ text: 'hello share' });
    } finally {
      await close();
    }
  });

  it('saves to outputPath', async () => {
    const { url } = await stubShare('to disk');
    const outputPath = join(await mkdtemp(join(tmpdir(), 'share-get-')), 'out.txt');
    const { client, close } = await connect(false);
    try {
      const result = await client.callTool({ name: 'share_get', arguments: { url, outputPath } });
      expect(result.isError).toBeFalsy();
      expect(bodyOf(result).outputPath).toBe(outputPath);
      expect(await readFile(outputPath, 'utf8')).toBe('to disk');
    } finally {
      await close();
    }
  });

  it('asks for outputPath when the file is too large and never echoes the key', async () => {
    const { url, key } = await stubShare('x'.repeat(70 * 1024));
    const { client, close } = await connect(false);
    try {
      const result = await client.callTool({ name: 'share_get', arguments: { url } });
      expect(result.isError).toBe(true);
      const text = (result.content as { text: string }[])[0]!.text;
      expect(text).toContain('outputPath');
      expect(text).not.toContain(key);
    } finally {
      await close();
    }
  });
});
