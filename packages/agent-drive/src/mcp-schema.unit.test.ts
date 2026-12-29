import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { AgentDriveClient } from './client.js';
import { createMcpServer } from './mcp.js';

describe('MCP tool contract', () => {
  it('keeps the sorted tool names, descriptions, schemas, and annotations stable', async () => {
    const server = createMcpServer(
      new AgentDriveClient({
        apiUrl: 'http://127.0.0.1:3000',
        apiKey: 'schema-test',
        driveKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      }),
    );
    const client = new Client({ name: 'agent-drive-schema-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tools = await client.listTools();
      expect(
        tools.tools
          .map(({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            annotations,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      ).toMatchSnapshot();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps the hosted tool list stable, with key locking and no download', async () => {
    const server = createMcpServer(
      new AgentDriveClient({ apiUrl: 'http://127.0.0.1:3000', apiKey: 'schema-test' }),
      (driveId) => driveId ?? '11111111-1111-4111-8111-111111111111',
      {
        remote: true,
        keys: {
          unlock: async () => false,
          recoveryCode: async () => null,
          recoveryKit: async () => null,
        },
      },
    );
    const client = new Client({ name: 'agent-drive-schema-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
      expect(names).toEqual(
        expect.arrayContaining(['account', 'put_many', 'recovery_code', 'recovery_kit', 'unlock']),
      );
      expect(names).toMatchSnapshot();
      expect(client.getInstructions()).toMatch(/recovery_code.*unlock/su);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('answers with a valid tool result when the API sends an empty body', async () => {
    const server = createMcpServer(
      new AgentDriveClient({
        apiUrl: 'http://127.0.0.1:3000',
        apiKey: 'schema-test',
        fetch: async () => new Response('', { status: 200 }),
      }),
    );
    const client = new Client({ name: 'agent-drive-schema-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(await client.callTool({ name: 'whoami', arguments: {} })).toEqual({
        content: [{ type: 'text', text: 'null' }],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
