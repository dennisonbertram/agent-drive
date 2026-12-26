// Test double shared by the sandbox unit tests: an in-memory /api/v1/sandboxes behind a fetch
// function, and a WebSocket server that speaks the ad-sandboxd session protocol.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Sandbox } from './sandbox.js';
import { generateDeviceKeyPair, unsealDriveKey, type SealedDriveKey } from './seal.js';

export const DRIVE_ID = '11111111-1111-4111-8111-111111111111';
export const SANDBOX_ID = '33333333-3333-4333-8333-333333333333';
export const TOKEN = 'header.payload.signature';

export function sandboxRecord(overrides: Partial<Sandbox> = {}): Sandbox {
  return {
    id: SANDBOX_ID,
    name: 'pr-bot',
    status: 'running',
    errorCode: null,
    errorMessage: null,
    agentId: '44444444-4444-4444-8444-444444444444',
    drive: { id: DRIVE_ID, name: 'Private plans' },
    mountPath: '/drive',
    readOnly: false,
    writePaths: ['/sandboxes/pr-bot'],
    dedicatedDrive: false,
    keyMode: 'ephemeral_seal',
    size: 'shared-2x-4g',
    mountHealth: 'mounted',
    mountHealthUpdatedAt: null,
    pendingUploads: 0,
    conflicts: [],
    idleTimeoutSec: 1800,
    expiresAt: null,
    runningSince: null,
    lastActiveAt: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
export const apiError = (status: number, code: string, message: string, details = {}) =>
  json({ error: { code, message, ...details } }, status);

export type FakeCall = { method: string; path: string; body?: Record<string, unknown> };

export async function fakeSandboxApi(options: {
  sandbox?: Sandbox | undefined;
  wsUrl?: string;
  /** Answers a call instead of the default behavior. */
  intercept?: (call: FakeCall) => Response | undefined;
}) {
  const boot = await generateDeviceKeyPair();
  let sandbox = options.sandbox;
  const calls: FakeCall[] = [];
  const idempotencyKeys: Array<string | null> = [];
  /** Drive keys as the daemon would unseal them. */
  const unsealed: string[] = [];
  const usage = {
    periodMonth: '2026-12',
    hoursUsed: 1.5,
    hoursLimit: 100,
    concurrent: 1,
    maxConcurrent: 5,
  };
  const start = () => {
    sandbox = { ...sandbox!, status: 'starting', mountHealth: 'unmounted' };
    return sandbox;
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v1/', '') + url.search;
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    const call = { method, path, ...(body ? { body } : {}) };
    calls.push(call);
    const early = options.intercept?.(call);
    if (early) return early;
    if (path.startsWith(`drives/${DRIVE_ID}/search`)) return json({ items: [], nextCursor: null });
    if (path === `drives/${DRIVE_ID}/trace-inbox`) return json({ inbox: null });
    if (path === 'account-key') return json({ accountKey: null });
    if (method === 'POST' && path === 'sandboxes') {
      idempotencyKeys.push(new Headers(init?.headers).get('idempotency-key'));
      const newDrive = body!.newDrive as { driveId: string; name: string } | undefined;
      sandbox = sandboxRecord({
        name: body!.name as string,
        drive: newDrive
          ? { id: newDrive.driveId, name: newDrive.name }
          : { id: body!.driveId as string, name: 'Private plans' },
        ...(body!.keyMode ? { keyMode: body!.keyMode as string } : {}),
      });
      return json({ sandbox: start() }, 201);
    }
    if (method === 'GET' && path.startsWith('sandboxes?'))
      return json({ items: sandbox ? [sandbox] : [], nextCursor: null, usage });
    if (!sandbox || !path.startsWith(`sandboxes/${sandbox.id}`))
      return apiError(404, 'not_found', 'Sandbox not found.');
    if (method === 'GET') {
      // One poll later, the daemon has registered its key.
      if (sandbox.status === 'starting')
        sandbox = { ...sandbox, status: 'awaiting_seal', bootPublicKey: boot.publicKey };
      return json({ sandbox, usage });
    }
    if (method === 'DELETE' && path.endsWith('/unattended')) {
      sandbox = { ...sandbox, keyMode: 'ephemeral_seal' };
      return json({ sandbox });
    }
    if (method === 'DELETE') {
      if (sandbox.pendingUploads && !path.endsWith('force=true'))
        return apiError(409, 'conflict', 'The sandbox has files that are not saved.', {
          detail: 'unsaved_uploads',
          pendingUploads: sandbox.pendingUploads,
          conflicts: sandbox.conflicts,
        });
      const { id } = sandbox;
      sandbox = undefined;
      return json({ id, deleted: true });
    }
    switch (path.split('/')[2]) {
      case 'seal': {
        const sealed = body as unknown as SealedDriveKey;
        unsealed.push(await unsealDriveKey(boot.privateKey, sandbox.drive!.id, sealed));
        const reply = json({ sandbox }, 202);
        const { bootPublicKey: _used, ...rest } = sandbox;
        void _used;
        sandbox = { ...rest, status: 'running', mountHealth: 'mounted' };
        return reply;
      }
      case 'unattended':
        sandbox = { ...sandbox, keyMode: 'unattended_bundle' };
        return json({ sandbox });
      case 'wake': {
        const reply = json({ sandbox: start() }, 202);
        // The service seals the stored key itself, so the next poll finds it running.
        if (body?.unattended) sandbox = { ...sandbox, status: 'running', mountHealth: 'mounted' };
        return reply;
      }
      case 'stop':
        sandbox = { ...sandbox, status: 'stopping' };
        return json({ sandbox }, 202);
      case 'revoke':
        sandbox = { ...sandbox, status: 'revoked' };
        return json({ sandbox });
      case 'connect':
        if (sandbox.status !== 'running')
          return apiError(409, 'conflict', 'The sandbox is not running. Wake it first.');
        return json({ url: options.wsUrl, token: TOKEN });
      default:
        return apiError(404, 'not_found', 'Endpoint not found.');
    }
  };
  return { fetch, calls, idempotencyKeys, unsealed, current: () => sandbox };
}

export type FakeSession = {
  text: (value: unknown) => void;
  binary: (data: string) => void;
  close: (code: number) => void;
};

/** Accepts sessions on /ws. `onFrame` gets each parsed text frame, or a Buffer for a binary one. */
export async function fakeSandboxDaemon(
  onFrame: (frame: Record<string, unknown> | Buffer, session: FakeSession) => void,
) {
  const protocols: string[] = [];
  const urls: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer((_request, response) => void response.writeHead(404).end());
  server.on('upgrade', (request, socket: Duplex) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    const protocol = request.headers['sec-websocket-protocol'] ?? '';
    protocols.push(protocol);
    urls.push(request.url ?? '');
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`,
    );
    // Test frames stay below 126 bytes, so the length always fits the second byte.
    const send = (opcode: number, data: Buffer) =>
      socket.write(Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data]));
    const session: FakeSession = {
      text: (value) => send(1, Buffer.from(JSON.stringify(value))),
      binary: (data) => send(2, Buffer.from(data)),
      close: (code) => {
        send(8, Buffer.from([code >> 8, code & 0xff]));
        socket.end();
      },
    };
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 6) {
        const opcode = pending[0]! & 0x0f;
        const short = pending[1]! & 0x7f;
        const start = short === 126 ? 8 : 6;
        const length = short === 126 ? pending.readUInt16BE(2) : short;
        if (pending.length < start + length) return;
        const mask = pending.subarray(start - 4, start);
        const data = Buffer.from(pending.subarray(start, start + length));
        for (let index = 0; index < length; index += 1) data[index]! ^= mask[index & 3]!;
        pending = pending.subarray(start + length);
        if (opcode === 8) socket.end();
        else if (opcode === 1)
          onFrame(JSON.parse(data.toString()) as Record<string, unknown>, session);
        else if (opcode === 2) onFrame(data, session);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`,
    protocols,
    urls,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
