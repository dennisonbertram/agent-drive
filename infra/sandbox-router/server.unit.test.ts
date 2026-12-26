import { createHash } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveReplayState as controlPlaneState,
  signSandboxTicket,
  type SandboxTicket,
} from '../../apps/web/src/sandboxes/ticket';
import { createRouter, deriveReplayState, verifyTicket } from './server.mjs';

const secret = 's'.repeat(32);
const sandboxId = '11111111-1111-4111-8111-111111111111';
const soon = () => Math.floor(Date.now() / 1000) + 60;
const ticket = (change: Partial<SandboxTicket> = {}): SandboxTicket => ({
  sandboxId,
  appName: `ad-sbx-${sandboxId}`,
  machineId: '148e21ea7e4089',
  mode: 'exec',
  exp: soon(),
  ...change,
});
const sign = (change: Partial<SandboxTicket> = {}, key = secret) =>
  signSandboxTicket(ticket(change), key);

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** Sends an upgrade request and returns the plain HTTP answer. */
function upgrade(
  port: number,
  protocol?: string,
  path = '/ws',
  extra: Record<string, string> = {},
) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      port,
      host: '127.0.0.1',
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...extra,
        ...(protocol === undefined ? {} : { 'sec-websocket-protocol': protocol }),
      },
    });
    req.on('response', (response) => {
      response.resume();
      resolve(response);
    });
    req.on('upgrade', () => reject(new Error('The router accepted the upgrade itself.')));
    req.on('error', reject);
    req.end();
  });
}

describe('verifyTicket', () => {
  it('accepts a ticket the control plane signed', () => {
    const expected = ticket();
    expect(verifyTicket(signSandboxTicket(expected, secret), secret)).toEqual(expected);
  });

  it('refuses an expired ticket and one that lives too long', () => {
    const token = sign();
    expect(verifyTicket(token, secret, Date.now() + 61_000)).toBeUndefined();
    expect(verifyTicket(sign({ exp: soon() + 3600 }), secret)).toBeUndefined();
  });

  it('refuses a changed, wrongly signed or malformed ticket', () => {
    const [header, payload, signature] = sign().split('.') as [string, string, string];
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const bad of [
      undefined,
      '',
      'a.b.c',
      sign({}, 'x'.repeat(32)),
      `${header}.${encode(ticket({ machineId: 'other' }))}.${signature}`,
      `${encode({ alg: 'none', typ: 'JWT' })}.${payload}.`,
      `${header}.${payload}`,
      `${header}.${payload}.${signature}.x`,
    ])
      expect(verifyTicket(bad, secret), String(bad)).toBeUndefined();
  });

  it('refuses signed values that could redirect the replay', () => {
    expect(verifyTicket(sign({ appName: 'another-app' }), secret)).toBeUndefined();
    expect(verifyTicket(sign({ machineId: 'm1;app=other' }), secret)).toBeUndefined();
    expect(verifyTicket(sign({ machineId: 'm1\r\nx: y' }), secret)).toBeUndefined();
  });
});

describe('router', () => {
  it('will not start without a strong secret', () => {
    expect(() => createRouter({ secret: undefined })).toThrow();
    expect(() => createRouter({ secret: 'short' })).toThrow();
  });

  it('replays a valid ticket to exactly that machine', async () => {
    const port = await listen(createRouter({ secret }));
    const response = await upgrade(port, `ad-ticket.${sign()}`);
    expect(response.headers['fly-replay']).toBe(
      `app=ad-sbx-${sandboxId};instance=148e21ea7e4089;state=${deriveReplayState(sandboxId, secret)}`,
    );
  });

  it('derives the state the control plane gave the machine, different for each sandbox', () => {
    const state = deriveReplayState(sandboxId, secret);
    expect(state).toMatch(/^[\w-]{43}$/u);
    expect(controlPlaneState(sandboxId, secret)).toBe(state);
    expect(deriveReplayState('22222222-2222-4222-8222-222222222222', secret)).not.toBe(state);
    expect(deriveReplayState(sandboxId, 'x'.repeat(32))).not.toBe(state);
  });

  it('sends a direct target its own state in place of one from the client', async () => {
    const seen: string[][] = [];
    const daemon = createServer();
    daemon.on('upgrade', (req: IncomingMessage, socket: Socket) => {
      seen.push(req.rawHeaders.filter((_, i, all) => /^fly-replay-src$/iu.test(all[i - 1] ?? '')));
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    });
    const target = await listen(daemon);
    const port = await listen(createRouter({ secret, directTarget: `127.0.0.1:${target}` }));
    const forged = { 'Fly-Replay-Src': 'state=forged' };
    expect((await upgrade(port, `ad-ticket.${sign()}`, '/ws', forged)).statusCode).toBe(403);
    expect(seen).toEqual([[`state=${deriveReplayState(sandboxId, secret)}`]]);
  });

  it('answers without a replay when the ticket or path is wrong', async () => {
    const port = await listen(createRouter({ secret }));
    const token = sign();
    for (const [protocol, path, status] of [
      [undefined, '/ws', 401],
      ['ad-ticket.a.b.c', '/ws', 401],
      [`ad-ticket.${sign({ exp: 1 })}`, '/ws', 401],
      [`other, ad-ticket.${token}`, '/ws', 401],
      [`ad-ticket.${token}`, '/', 404],
      [`ad-ticket.${token}`, '/ws?x=1', 404],
    ] as const) {
      const response = await upgrade(port, protocol, path);
      expect(response.statusCode).toBe(status);
      expect(response.headers['fly-replay']).toBeUndefined();
    }
  });

  it('streams both ways to a direct target, passing its pings through', async () => {
    const received: Buffer[] = [];
    const daemon = createServer();
    daemon.on('upgrade', (req: IncomingMessage, socket: Socket) => {
      const accept = createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${req.headers['sec-websocket-protocol']}\r\n\r\n`,
      );
      socket.on('error', () => socket.destroy());
      socket.on('data', (chunk) => received.push(chunk));
      const frame = (opcode: number, text = '') =>
        socket.write(Buffer.concat([Buffer.from([0x80 | opcode, text.length]), Buffer.from(text)]));
      // Output, a ping while the command is quiet, more output, then a normal close.
      frame(2, 'first ');
      setTimeout(() => frame(9), 50);
      setTimeout(() => frame(2, 'last'), 150);
      setTimeout(() => {
        socket.end(Buffer.from([0x88, 2, 0x03, 0xe8]));
      }, 300);
    });
    const target = await listen(daemon);
    const port = await listen(createRouter({ secret, directTarget: `127.0.0.1:${target}` }));

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, [`ad-ticket.${sign()}`]);
    socket.binaryType = 'arraybuffer';
    let output = '';
    socket.onopen = () => socket.send('hello');
    socket.onmessage = ({ data }) => {
      output += Buffer.from(data as ArrayBuffer).toString();
    };
    const code = await new Promise((resolve) => {
      socket.onclose = (event) => resolve(event.code);
    });
    expect({ code, output }).toEqual({ code: 1000, output: 'first last' });
    // The client's frames are masked: a text frame, then the pong that answers the ping.
    const bytes = Buffer.concat(received);
    expect(bytes[0]).toBe(0x81);
    expect(bytes[2 + 4 + 'hello'.length]).toBe(0x8a);
  });

  it('answers 502 when the direct target is down', async () => {
    const unused = createServer();
    const target = await listen(unused);
    servers.splice(servers.indexOf(unused), 1);
    await new Promise((resolve) => unused.close(resolve));
    const port = await listen(createRouter({ secret, directTarget: `127.0.0.1:${target}` }));
    expect((await upgrade(port, `ad-ticket.${sign()}`)).statusCode).toBe(502);
  });
});
