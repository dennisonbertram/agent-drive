import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { AgentDriveClient } from './client.js';
import { createMcpServer } from './mcp.js';
import { answerKeyCheck } from './test-key-check-fetch.js';

// Hosted /mcp must never reach the server's disk or environment.
async function connect(remote: boolean, fetch: typeof globalThis.fetch) {
  const server = createMcpServer(
    new AgentDriveClient({
      apiUrl: 'http://127.0.0.1:3000',
      apiKey: 'remote-test',
      driveKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: answerKeyCheck(fetch),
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
      // Key locking exists only on the hosted server.
      expect(tools.map((tool) => tool.name)).not.toContain('unlock');
      expect(tools.map((tool) => tool.name)).not.toContain('recovery_code');
      expect(tools.map((tool) => tool.name)).not.toContain('recovery_kit');
      const put = tools.find((tool) => tool.name === 'put')!;
      expect(Object.keys(put.inputSchema.properties ?? {})).toContain('localPath');
    } finally {
      await close();
    }
  });

  describe('account limits', () => {
    const DRIVE = '11111111-1111-4111-8111-111111111111';
    const usage = (overrides: Record<string, unknown>) => ({
      plan: 'free',
      subscriptionStatus: null,
      periodEnd: '2027-01-01T00:00:00.000Z',
      overageBilled: false,
      allowanceUsage: { drives: 1, storageBytes: '2048', operations: '42', downloadBytes: '0' },
      limits: {
        storageBytes: '5368709120',
        operations: '1000000',
        drives: '3',
        downloadBytes: '5368709120',
      },
      drives: [
        {
          id: DRIVE,
          name: 'Assistant',
          quotaBytes: Number.MAX_SAFE_INTEGER,
          deleting: false,
          storageBytes: 2048,
          liveFiles: 2,
          versions: 3,
          egressBytes: null,
        },
      ],
      agents: [],
      storageBytes: 2048,
      operations: null,
      egressBytes: null,
      egressMeteringConfigured: false,
      egressNotMetered: false,
      cost: null,
      ...overrides,
    });
    const answering = (routes: Record<string, () => Response>) =>
      (async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const route = routes[url.pathname];
        return route ? route() : Response.json({ error: { code: 'not_found' } }, { status: 404 });
      }) as typeof globalThis.fetch;
    const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;

    it('tells the assistant to use the account tool and the website', async () => {
      const { client, close } = await connect(true, globalThis.fetch);
      try {
        expect(client.getInstructions()).toMatch(/account tool/);
        expect(client.getInstructions()).toMatch(/website/);
        const tool = (await client.listTools()).tools.find((item) => item.name === 'account')!;
        expect(tool.annotations?.readOnlyHint).toBe(true);
      } finally {
        await close();
      }
    });

    it('reports a free plan with real limits and an unlimited drive quota', async () => {
      const { client, close } = await connect(
        true,
        answering({ '/api/v1/usage': () => Response.json(usage({})) }),
      );
      try {
        const result = await client.callTool({ name: 'account', arguments: {} });
        expect(result.isError).toBeFalsy();
        expect(text(result)).not.toContain(String(Number.MAX_SAFE_INTEGER));
        expect(JSON.parse(text(result))).toEqual({
          plan: 'free',
          subscriptionStatus: null,
          allowancesResetAt: '2027-01-01T00:00:00.000Z',
          overAllowance: 'blocked until upgrade or reset',
          allowances: {
            drives: { used: 1, limit: 3 },
            storageBytes: { used: 2048, limit: 5368709120 },
            operationsThisMonth: { used: 42, limit: 1000000 },
            downloadBytesThisMonth: { used: 0, limit: 5368709120 },
          },
          drives: [
            { id: DRIVE, name: 'Assistant', storageBytes: 2048, files: 2, quotaBytes: 'unlimited' },
          ],
          billingUrl: 'http://127.0.0.1:3000/console/billing',
          pricingUrl: 'http://127.0.0.1:3000/pricing',
          consoleUrl: 'http://127.0.0.1:3000/console',
        });
      } finally {
        await close();
      }
    });

    it('reports unknown usage as null when the key may not see account totals', async () => {
      const { client, close } = await connect(
        true,
        answering({
          '/api/v1/usage': () =>
            Response.json(
              usage({ subscriptionStatus: null, overageBilled: null, allowanceUsage: null }),
            ),
        }),
      );
      try {
        const account = JSON.parse(text(await client.callTool({ name: 'account', arguments: {} })));
        expect(account.overAllowance).toBeNull();
        expect(account.allowances.drives).toEqual({ used: null, limit: 3 });
        expect(account.allowances.storageBytes).toEqual({ used: null, limit: 5368709120 });
      } finally {
        await close();
      }
    });

    it('reports a paid plan whose overage is billed', async () => {
      const { client, close } = await connect(
        true,
        answering({
          '/api/v1/usage': () =>
            Response.json(
              usage({
                plan: 'developer',
                subscriptionStatus: 'active',
                overageBilled: true,
                limits: {
                  storageBytes: '107374182400',
                  operations: '10000000',
                  drives: '25',
                  downloadBytes: '107374182400',
                },
              }),
            ),
        }),
      );
      try {
        const account = JSON.parse(text(await client.callTool({ name: 'account', arguments: {} })));
        expect(account).toMatchObject({
          plan: 'developer',
          subscriptionStatus: 'active',
          overAllowance: 'billed as overage',
          allowances: { drives: { used: 1, limit: 25 } },
        });
      } finally {
        await close();
      }
    });

    it('shows the no-limit drive quota as unlimited in list_drives', async () => {
      const { client, close } = await connect(
        true,
        answering({
          '/api/v1/drives': () =>
            Response.json({
              items: [
                { id: DRIVE, name: 'A', quota_bytes: Number.MAX_SAFE_INTEGER, created_at: 'x' },
                { id: DRIVE, name: 'B', quota_bytes: 1024, created_at: 'x' },
              ],
              nextCursor: null,
            }),
        }),
      );
      try {
        const listed = JSON.parse(
          text(await client.callTool({ name: 'list_drives', arguments: {} })),
        );
        expect(listed.items.map((item: { quota_bytes: unknown }) => item.quota_bytes)).toEqual([
          'unlimited',
          1024,
        ]);
      } finally {
        await close();
      }
    });

    it('names the limit and the billing page when a write is refused', async () => {
      const { client, close } = await connect(
        true,
        answering({
          '/api/v1/drives/11111111-1111-4111-8111-111111111111/put': () =>
            Response.json(
              {
                error: {
                  code: 'payment_required',
                  message: "This would exceed your Free plan's 5 GiB storage (5 GiB used).",
                  upgradeUrl: 'http://127.0.0.1:3000/console/billing',
                  limit: 'storage',
                },
              },
              { status: 402 },
            ),
        }),
      );
      try {
        const result = await client.callTool({
          name: 'put',
          arguments: { path: '/a.txt', text: 'hello' },
        });
        expect(result.isError).toBe(true);
        const { error } = JSON.parse(text(result));
        expect(error.code).toBe('payment_required');
        expect(error.message).toContain('5 GiB storage');
        expect(error.message).toContain('http://127.0.0.1:3000/console/billing');
        expect(error.upgradeUrl).toBe('http://127.0.0.1:3000/console/billing');
      } finally {
        await close();
      }
    });

    it('explains a drive quota refusal with the console link', async () => {
      const { client, close } = await connect(
        true,
        answering({
          '/api/v1/drives/11111111-1111-4111-8111-111111111111/put': () =>
            Response.json(
              { error: { code: 'quota_exceeded', message: 'The drive quota would be exceeded.' } },
              { status: 413 },
            ),
        }),
      );
      try {
        const result = await client.callTool({
          name: 'put',
          arguments: { path: '/a.txt', text: 'hello' },
        });
        const { error } = JSON.parse(text(result));
        expect(error.code).toBe('quota_exceeded');
        expect(error.message).toContain("drive's own storage quota");
        expect(error.message).toContain('http://127.0.0.1:3000/console');
      } finally {
        await close();
      }
    });
  });
});
