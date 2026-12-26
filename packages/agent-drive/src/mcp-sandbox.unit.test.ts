import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentDriveClient } from './client.js';
import { driveKeyEnvironmentName } from './config.js';
import { generateDriveKey } from './crypto.js';
import { createMcpServer } from './mcp.js';
import {
  apiError,
  DRIVE_ID,
  fakeSandboxApi,
  fakeSandboxDaemon,
  SANDBOX_ID,
  sandboxRecord,
} from './sandbox-test-server.js';

const KEY = generateDriveKey();
const SANDBOX_TOOLS = [
  'sandbox_create',
  'sandbox_delete',
  'sandbox_exec',
  'sandbox_list',
  'sandbox_status',
  'sandbox_stop',
];
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  // The drive is empty, so its key has to be tied to it: here by its own variable, never by a
  // config file of the machine that runs the tests.
  vi.stubEnv(
    'AGENT_DRIVE_CONFIG',
    join(tmpdir(), `agent-drive-none-${process.pid}`, 'config.json'),
  );
  vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
  vi.stubEnv(driveKeyEnvironmentName(DRIVE_ID), KEY);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function open(
  api: Awaited<ReturnType<typeof fakeSandboxApi>>,
  options: { driveKey?: string; remote?: boolean } = { driveKey: KEY },
) {
  const { driveKey, remote } = options;
  const server = createMcpServer(
    new AgentDriveClient({
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      fetch: api.fetch,
      ...(driveKey ? { driveKey } : {}),
    }),
    (driveId) => driveId ?? DRIVE_ID,
    remote ? { remote } : {},
  );
  const client = new Client({ name: 'sandbox-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { isError: result.isError === true, text: result.content[0]!.text };
  };
  return { client, call };
}

describe('MCP sandbox tools (TEST-012)', () => {
  it('are offered by the local server and never by the hosted one', async () => {
    const api = await fakeSandboxApi({});
    const names = async (remote: boolean) =>
      (await (await open(api, { driveKey: KEY, remote })).client.listTools()).tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('sandbox'))
        .sort();
    expect(await names(false)).toEqual(SANDBOX_TOOLS);
    expect(await names(true)).toEqual([]);
    const hosted = await open(api, { driveKey: KEY, remote: true });
    expect((await hosted.call('sandbox_list')).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('creates with a two-hour lifetime by default and returns a running sandbox', async () => {
    const api = await fakeSandboxApi({});
    const { call } = await open(api);
    const { isError, text } = await call('sandbox_create', { name: 'pr-bot' });
    expect(isError, text).toBe(false);
    expect(JSON.parse(text)).toMatchObject({ untrusted: true, data: { status: 'running' } });
    expect(text).not.toContain('bootPublicKey');
    expect(text).not.toContain(KEY);
    expect(api.calls.find((item) => item.path === 'sandboxes')?.body).toEqual({
      name: 'pr-bot',
      driveId: DRIVE_ID,
      ttlSec: 7200,
    });
    expect(api.unsealed).toEqual([KEY]);
  });

  it('refuses a lifetime outside 60 seconds to 24 hours', async () => {
    const api = await fakeSandboxApi({});
    const { call } = await open(api);
    for (const ttlSec of [59, 86_401])
      expect((await call('sandbox_create', { name: 'pr-bot', ttlSec })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('creates nothing without the drive key, and fails at once on 403', async () => {
    const api = await fakeSandboxApi({});
    const noKey = await (await open(api, {})).call('sandbox_create', { name: 'pr-bot' });
    expect(JSON.parse(noKey.text)).toMatchObject({ error: { code: 'missing_drive_key' } });
    expect(api.calls).toEqual([]);

    const denied = await fakeSandboxApi({
      intercept: (call) =>
        call.path === 'sandboxes'
          ? apiError(403, 'permission_denied', 'The API key needs the delegate or manage scope.')
          : undefined,
    });
    const { isError, text } = await (await open(denied)).call('sandbox_create', { name: 'pr-bot' });
    expect(isError).toBe(true);
    expect(JSON.parse(text)).toMatchObject({
      error: { code: 'permission_denied', hint: expect.stringContaining('delegate') },
    });
    expect(denied.calls.filter((call) => call.path.startsWith('sandboxes'))).toHaveLength(1);
  });

  it('wakes a stopped sandbox for sandbox_exec and returns its output', async () => {
    const daemon = await fakeSandboxDaemon((frame, session) => {
      if (Buffer.isBuffer(frame)) return;
      session.binary('ok\n');
      session.text({ type: 'exit', code: 0, signal: null });
      session.close(1000);
    });
    cleanups.push(daemon.close);
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord({ status: 'stopped' }),
      wsUrl: daemon.url,
    });
    const { text } = await (
      await open(api)
    ).call('sandbox_exec', { name: 'pr-bot', command: 'npm test' });
    expect(JSON.parse(text).data).toEqual({
      exitCode: 0,
      signal: null,
      timedOut: false,
      output: 'ok\n',
      truncated: false,
    });
    expect(api.unsealed).toEqual([KEY]);
  });

  it('refuses a blank command before it wakes the sandbox', async () => {
    const api = await fakeSandboxApi({ sandbox: sandboxRecord({ status: 'stopped' }) });
    const { call } = await open(api);
    for (const command of ['', ' ', '\n\t '])
      expect((await call('sandbox_exec', { name: 'pr-bot', command })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('starts nothing with a key that an empty drive cannot confirm', async () => {
    const api = await fakeSandboxApi({ sandbox: sandboxRecord({ status: 'stopped' }) });
    const { call } = await open(api, { driveKey: generateDriveKey() });
    for (const [tool, args] of [
      ['sandbox_create', { name: 'pr-bot' }],
      ['sandbox_exec', { name: 'pr-bot', command: 'ls' }],
    ] as const)
      expect(JSON.parse((await call(tool, args)).text)).toMatchObject({
        error: { code: 'invalid_drive_key' },
      });
    expect(api.calls.filter((item) => item.method === 'POST')).toEqual([]);
  });

  it('lists, inspects, stops and deletes by name, and reports unsaved files', async () => {
    const api = await fakeSandboxApi({
      sandbox: sandboxRecord({ pendingUploads: 1, conflicts: ['/a.md'] }),
    });
    const { call } = await open(api);
    expect(JSON.parse((await call('sandbox_list')).text).data.items).toHaveLength(1);
    expect(
      JSON.parse((await call('sandbox_status', { name: 'pr-bot' })).text).data.sandbox.id,
    ).toBe(SANDBOX_ID);
    expect(JSON.parse((await call('sandbox_stop', { name: 'pr-bot' })).text).data.status).toBe(
      'stopping',
    );
    const refused = JSON.parse((await call('sandbox_delete', { name: 'pr-bot' })).text);
    expect(refused).toMatchObject({ error: { code: 'conflict', detail: 'unsaved_uploads' } });
    const forced = await call('sandbox_delete', { name: 'pr-bot', force: true });
    expect(JSON.parse(forced.text).data).toEqual({ id: SANDBOX_ID, deleted: true });
    expect(JSON.parse((await call('sandbox_status', { name: 'pr-bot' })).text)).toMatchObject({
      error: { code: 'not_found' },
    });
  });
});
