import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { AgentDriveClient } from './client.js';
import { createMcpServer } from './mcp.js';

// Hosted /mcp must never reach the server's disk or environment.
async function connect(remote: boolean, fetch: typeof globalThis.fetch) {
  const server = createMcpServer(
    new AgentDriveClient({
      apiUrl: 'http://127.0.0.1:3000',
      apiKey: 'remote-test',
      driveKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch,
    }),
    (driveId) => driveId ?? '11111111-1111-4111-8111-111111111111',
    { remote },
  );
  const client = new Client({ name: 'remote-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

describe('remote MCP server', () => {
  it('has no download tool and no localPath on put', async () => {
    const { client, close } = await connect(true, globalThis.fetch);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).not.toContain('download');
      const put = tools.find((tool) => tool.name === 'put')!;
      expect(Object.keys(put.inputSchema.properties ?? {})).not.toContain('localPath');
      expect(put.inputSchema.required).toContain('text');
    } finally {
      await close();
    }
  });

  it('refuses localPath and never reads the named file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-drive-remote-'));
    const secretFile = join(dir, 'secret.txt');
    await writeFile(secretFile, 'server secret');
    const calls: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    const { client, close } = await connect(true, fetch);
    try {
      const result = await client.callTool({
        name: 'put',
        arguments: { path: '/x.txt', localPath: secretFile },
      });
      expect(result.isError).toBe(true);
      expect(calls).toEqual([]);
      const download = await client
        .callTool({
          name: 'download',
          arguments: { path: '/x.txt', outputPath: join(dir, 'out.txt') },
        })
        .catch((error: unknown) => ({ isError: true, error }));
      expect(download.isError).toBe(true);
      await expect(readFile(join(dir, 'out.txt'))).rejects.toThrow();
    } finally {
      await close();
    }
  });

  it('keeps localPath and download in stdio mode', async () => {
    const { client, close } = await connect(false, globalThis.fetch);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain('download');
      const put = tools.find((tool) => tool.name === 'put')!;
      expect(Object.keys(put.inputSchema.properties ?? {})).toContain('localPath');
    } finally {
      await close();
    }
  });
});
