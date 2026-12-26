import { createECDH, createHmac } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { signSandboxTicket, type SandboxTicket } from '../../apps/web/src/sandboxes/ticket';
import { sealDriveKey } from '../../packages/agent-drive/src/seal';
import { unsealDriveKey } from '../sandbox-image/daemon/ad-sandboxd.mjs';
import { createRouter, deriveReplayState, verifyTicket } from './server.mjs';

/** mulberry32: the same seed always produces the same cases. */
function prng(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!,
    bytes: (length: number) => Buffer.from(Array.from({ length }, () => int(0, 255))),
  };
}

const flipped = (bytes: Buffer, bit: number) => {
  const changed = Buffer.from(bytes);
  changed[bit >> 3]! ^= 1 << (bit & 7);
  return changed;
};

const secret = 's'.repeat(32);
const sandboxId = 'abcdef01-2345-4678-89ab-cdef01234567';
const appName = `ad-sbx-${sandboxId}`;
const NOW = 1_800_000_000;
const ticket = (change: Record<string, unknown> = {}) => ({
  sandboxId,
  appName,
  machineId: '148e21ea7e4089',
  mode: 'exec',
  exp: NOW + 60,
  ...change,
});
const sign = (value: unknown) => signSandboxTicket(value as SandboxTicket, secret);
/** Signs exactly this text, so payloads that the control plane would never write are covered. */
const signText = (header: string, payload: string) => {
  const signed = [header, payload].map((part) => Buffer.from(part).toString('base64url')).join('.');
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
};
const HEADER = '{"alg":"HS256","typ":"JWT"}';
const verify = (token: unknown): unknown => verifyTicket(token, secret, NOW * 1000);
const split = (token: string) => token.split('.') as [string, string, string];

const INJECTIONS = [
  ...['\r\nX-Evil: 1', '\nX-Evil: 1', '\r', '\n', ';instance=other', ';app=other', ',app=other'],
  ...[' ', '\t', '\0', '=', '"', '/', '..', '_', '%0d%0a', '\u00e9', '\u212a', '\u2028', '\u200b'],
];

// ---------------------------------------------------------------- tickets

describe('ticket fuzz', () => {
  it('accepts the unchanged ticket, so that the refusals below mean something', () => {
    expect(verify(sign(ticket()))).toEqual(ticket());
    expect(verify(signText(HEADER, JSON.stringify(ticket())))).toEqual(ticket());
  });

  it('refuses a flip of any single bit in the header, payload or signature', () => {
    const parts = split(sign(ticket())).map((part) => Buffer.from(part, 'base64url'));
    for (const [index, part] of parts.entries())
      for (let bit = 0; bit < part.length * 8; bit += 1) {
        const token = parts
          .map((bytes, at) => (at === index ? flipped(bytes, bit) : bytes).toString('base64url'))
          .join('.');
        expect(verify(token), `part ${index}, bit ${bit}`).toBeUndefined();
      }
  });

  it('refuses every truncation', () => {
    const token = sign(ticket());
    for (let length = 0; length < token.length; length += 1)
      expect(verify(token.slice(0, length)), `${length} characters`).toBeUndefined();
  });

  it('refuses missing, empty, extra and reordered parts', () => {
    const [header, payload, signature] = split(sign(ticket()));
    for (const token of [
      ...['', '.', '..', '...', `${header}..${signature}`, `.${payload}.${signature}`],
      ...[`${header}.${payload}.`, `${header}.${payload}`, `${header}.${payload}.${signature}.`],
      ...[`${payload}.${header}.${signature}`, `${header}.${payload}.${signature}.${signature}`],
      ...[`${header}=.${payload}.${signature}`, `${header}.${payload}=.${signature}`],
      ...[` ${header}.${payload}.${signature}`, `${header}.${payload}\n.${signature}`],
      ...[`${header}.${payload}.AAAA`, `${header}.${payload}.====`, `${header}.${payload}.\u00e9`],
    ])
      expect(verify(token), JSON.stringify(token)).toBeUndefined();
    for (const value of [undefined, null, 1, {}, [sign(ticket())], Buffer.from(sign(ticket()))])
      expect(verify(value)).toBeUndefined();
  });

  it('never returns other claims, whatever characters are changed', () => {
    const random = prng(1);
    const original = sign(ticket());
    const chars = [...'ABCXYZabcxyz0189-_+/=., \0\n', '\u00e9'];
    for (let index = 0; index < 1000; index += 1) {
      let token = original;
      for (let edits = random.int(1, 3); edits; edits -= 1) {
        const at = random.int(0, token.length);
        token = token.slice(0, at) + random.pick(chars) + token.slice(at + random.int(0, 2));
      }
      // Another spelling of the same signature bytes may pass. Other claims may not.
      const result = verify(token);
      if (result !== undefined) expect(result, JSON.stringify(token)).toEqual(ticket());
      if (split(token).slice(0, 2).join('.') !== split(original).slice(0, 2).join('.'))
        expect(result, JSON.stringify(token)).toBeUndefined();
    }
  });

  it('refuses any other JWT header, even with a valid signature', () => {
    const payload = JSON.stringify(ticket());
    for (const header of [
      ...['{"alg":"none","typ":"JWT"}', '{"alg":"HS512","typ":"JWT"}', '{"alg":"RS256"}', '{}'],
      ...['{"typ":"JWT","alg":"HS256"}', '{"alg":"HS256","typ":"JWT","kid":"../x"}', 'null', ''],
      ...[`${HEADER} `, '{"alg":"hs256","typ":"JWT"}'],
    ])
      expect(verify(signText(header, payload)), header).toBeUndefined();
  });

  it('refuses other secrets, including ones that differ by one character', () => {
    for (const other of ['x'.repeat(32), `${'s'.repeat(31)}t`, 's'.repeat(33), 'S'.repeat(32)])
      expect(verify(signSandboxTicket(ticket() as SandboxTicket, other)), other).toBeUndefined();
    for (const short of ['', 's', 's'.repeat(31)])
      expect(() => signSandboxTicket(ticket() as SandboxTicket, short)).toThrow();
  });

  it('refuses signed payloads that are not a ticket object', () => {
    for (const payload of ['null', '[]', '{}', '1', '"x"', 'true', '{', '', '\0', '[null]'])
      expect(verify(signText(HEADER, payload)), payload).toBeUndefined();
    for (const field of ['sandboxId', 'appName', 'mode', 'exp'])
      for (const value of [undefined, null, '', 0, true, {}, []])
        expect(
          verify(signText(HEADER, JSON.stringify(ticket({ [field]: value })))),
          `${field}: ${JSON.stringify(value)}`,
        ).toBeUndefined();
  });

  // RegExp.test() converts its argument, so a missing machineId would become the machine "undefined".
  it.each([undefined, null, 0, true])(
    'refuses a signed machineId that is not a string: %j',
    (machineId) => {
      expect(verify(signText(HEADER, JSON.stringify(ticket({ machineId }))))).toBeUndefined();
    },
  );
  // Buffer.from() skips characters outside the alphabet, so one signature would have many spellings.
  it.each(['=', '!', '\u00e9'])('refuses a signature followed by %j', (suffix) => {
    expect(verify(sign(ticket()) + suffix)).toBeUndefined();
  });

  it('accepts an expiry only within the next 90 seconds', () => {
    for (let offset = -100; offset <= 200; offset += 1)
      expect(verify(sign(ticket({ exp: NOW + offset }))) !== undefined, `exp ${offset}`).toBe(
        offset > 0 && offset <= 90,
      );
    for (const exp of [
      ...[0, -1, NOW + 60.5, String(NOW + 60), (NOW + 60) * 1000, [NOW + 60]],
      ...[Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, Number.NaN, Infinity],
    ])
      expect(verify(sign(ticket({ exp }))), String(exp)).toBeUndefined();
    // Beyond what a JavaScript number holds.
    const text = JSON.stringify(ticket()).replace(String(NOW + 60), '1e999');
    expect(verify(signText(HEADER, text))).toBeUndefined();
  });

  it('refuses unknown modes', () => {
    for (const mode of ['SHELL', 'Exec', 'exec ', 'exec\n', 'shell,exec', 'root', '__proto__'])
      expect(verify(sign(ticket({ mode }))), JSON.stringify(mode)).toBeUndefined();
    for (const mode of ['shell', 'exec'])
      expect(verify(sign(ticket({ mode })))).toEqual(ticket({ mode }));
  });

  it('refuses signed values that could add to the replay header', () => {
    for (const text of INJECTIONS)
      for (const change of [
        ...[{ appName: appName + text }, { appName: text + appName }, { appName: text }],
        ...[{ machineId: `m1${text}` }, { machineId: `${text}m1` }, { machineId: text }],
        // Consistent with each other, so only the form of the ID gives them away.
        { sandboxId: sandboxId + text, appName: appName + text },
        { sandboxId: text + sandboxId, appName: `ad-sbx-${text}${sandboxId}` },
      ])
        expect(verify(sign(ticket(change))), JSON.stringify(change)).toBeUndefined();
    const upper = sandboxId.toUpperCase();
    for (const change of [
      { sandboxId: upper, appName: `ad-sbx-${upper}` },
      { sandboxId: 'abcdef01-2345-4678-89ab-cdef01234568' },
      { appName: 'agent-drive-router' },
      { machineId: 'm'.repeat(65) },
    ])
      expect(verify(sign(ticket(change))), JSON.stringify(change)).toBeUndefined();
    expect(verify(sign(ticket({ machineId: 'm'.repeat(64) })))).toBeDefined();
  });

  it('drops claims it does not know and refuses oversized tickets', () => {
    expect(verify(sign(ticket({ admin: true, app: 'other' })))).toEqual(ticket());
    expect(verify(sign(ticket({ padding: 'x'.repeat(2048) })))).toBeUndefined();
  });
});

// ---------------------------------------------------------------- router over real sockets

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    (server as Partial<HttpServer>).closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** Sends an upgrade request byte for byte, and returns everything the router answers. */
function send(
  port: number,
  headers: string[],
  { path = '/ws', method = 'GET', upgrade = 'websocket' } = {},
) {
  return new Promise<string>((resolve) => {
    let answer = '';
    const socket = connect(port, '127.0.0.1');
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => {
      answer += chunk;
    });
    // The router may reset a connection it refuses to read; 'close' still follows.
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(answer));
    socket.write(
      [
        `${method} ${path} HTTP/1.1`,
        'Host: router',
        'Connection: Upgrade',
        `Upgrade: ${upgrade}`,
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
        '\r\n',
      ].join('\r\n'),
      'latin1',
    );
  });
}
const status = (answer: string) => Number(/^HTTP\/1\.1 (\d{3}) /u.exec(answer)?.[1]);
const protocol = (value: string) => `Sec-WebSocket-Protocol: ${value}`;
const live = (change: Record<string, unknown> = {}) =>
  sign(ticket({ exp: Math.floor(Date.now() / 1000) + 60, ...change }));

/** Header sets that must not be accepted, although most of them contain a valid ticket. */
const badHeaders = (token: string): string[][] => [
  [],
  [protocol('')],
  [protocol('ad-ticket')],
  [protocol('ad-ticket.')],
  [protocol(token)],
  [protocol(`AD-TICKET.${token}`)],
  [protocol(`ad-ticket ${token}`)],
  [protocol(`ad-ticket:${token}`)],
  [protocol(`bearer.${token}`)],
  [protocol(`xad-ticket.${token}`)],
  [protocol(`ad-ticket.ad-ticket.${token}`)],
  [protocol(`ad-ticket.${token}, chat`)],
  [protocol(`ad-ticket.${token},chat`)],
  [protocol(`chat, ad-ticket.${token}`)],
  [protocol(`chat,ad-ticket.${token}`)],
  [protocol(`ad-ticket.${token}, ad-ticket.${token}`)],
  [protocol(`ad-ticket.${token}`), protocol('chat')],
  [protocol('chat'), protocol(`ad-ticket.${token}`)],
  [protocol(`ad-ticket.${token}`), protocol(`ad-ticket.${token}`)],
  [protocol(`ad-ticket.${token}${'A'.repeat(4000)}`)],
  [`Authorization: Bearer ${token}`],
  [`Cookie: ticket=${token}`],
  [`X-Sec-WebSocket-Protocol: ad-ticket.${token}`],
  [protocol(`ad-ticket.${live({ exp: Math.floor(Date.now() / 1000) - 1 })}`)],
  ...INJECTIONS.flatMap((text) => [
    [protocol(`ad-ticket.${live({ machineId: `m1${text}` })}`)],
    [protocol(`ad-ticket.${live({ appName: appName + text })}`)],
  ]),
];

describe('router fuzz', () => {
  it('replays only a single, well-formed protocol, and nothing it was sent leaks out', async () => {
    const port = await listen(createRouter({ secret, directTarget: undefined }));
    const token = live();
    for (const headers of badHeaders(token)) {
      const answer = await send(port, headers);
      const label = headers.join(' | ').slice(0, 200);
      expect(status(answer), label).toBe(401);
      expect(answer, label).not.toMatch(/fly-replay|evil|ad-sbx/iu);
    }
    const good = await send(port, [protocol(`ad-ticket.${token}`)]);
    const state = deriveReplayState(sandboxId, secret);
    expect(good).toContain(
      `\r\nfly-replay: app=${appName};instance=148e21ea7e4089;state=${state}\r\n`,
    );
  });

  it('never takes a ticket from the URL', async () => {
    const port = await listen(createRouter({ secret, directTarget: undefined }));
    const token = live();
    // With a valid header too: the path alone must be enough to refuse.
    for (const path of [
      ...[`/ws?ticket=${token}`, `/ws?ad-ticket.${token}`, '/ws?', '/ws?x=1', `/ws;t=${token}`],
      ...[`/ws/${token}`, `/${token}`, `/ws%3Fticket=${token}`, `/?ticket=${token}`],
      ...['/ws/', '//ws', '/WS', '/./ws', '/x/../ws', '/%77s', '/', '/healthz', 'http://router/ws'],
    ])
      for (const headers of [[], [protocol(`ad-ticket.${token}`)]]) {
        const answer = await send(port, headers, { path });
        expect(status(answer), path).toBe(404);
        expect(answer, path).not.toMatch(/fly-replay/iu);
      }
  });

  it('refuses other methods and upgrades', async () => {
    const port = await listen(createRouter({ secret, directTarget: undefined }));
    const headers = [protocol(`ad-ticket.${live()}`)];
    for (const change of [
      ...[{ method: 'POST' }, { method: 'PUT' }, { method: 'OPTIONS' }],
      ...[{ upgrade: 'h2c' }, { upgrade: 'websocket, h2c' }, { upgrade: 'websockets' }],
    ]) {
      const answer = await send(port, headers, change);
      expect(status(answer), JSON.stringify(change)).toBe(400);
      expect(answer).not.toMatch(/fly-replay/iu);
    }
  });

  it('survives oversized and illegal headers', async () => {
    const port = await listen(createRouter({ secret, directTarget: undefined }));
    const token = live();
    for (const headers of [
      [protocol(`ad-ticket.${token}`), `X-Padding: ${'x'.repeat(64 * 1024)}`],
      [protocol(`ad-ticket.${'A'.repeat(64 * 1024)}`)],
      [protocol(`ad-ticket.${token}\0`)],
      [protocol(`ad-ticket.${token}`), 'X-Bad\0Name: 1'],
      [protocol(`ad-ticket.${token}`), 'no colon here'],
    ])
      expect(await send(port, headers)).not.toMatch(/fly-replay|101 Switching/iu);
    expect(status(await send(port, [protocol(`ad-ticket.${token}`)]))).toBe(409);
  });

  it('opens no connection to the sandbox until the ticket is valid', async () => {
    let connections = 0;
    const target = await listen(
      createServer((socket) => {
        connections += 1;
        socket.on('error', () => undefined);
        socket.destroy();
      }),
    );
    const port = await listen(createRouter({ secret, directTarget: `127.0.0.1:${target}` }));
    const token = live();
    for (const headers of badHeaders(token)) expect(status(await send(port, headers))).toBe(401);
    expect(status(await send(port, [], { path: `/ws?ticket=${token}` }))).toBe(404);
    expect(connections).toBe(0);
    await send(port, [protocol(`ad-ticket.${token}`)]);
    expect(connections).toBe(1);
  });
});

// ---------------------------------------------------------------- ad-sandboxd: Device Seal

describe('device seal fuzz', () => {
  const driveId = '33333333-3333-4333-8333-33333333abcd';
  const driveKey = Buffer.alloc(32, 7).toString('base64url');
  type Seal = { epk: string; iv: string; ct: string };

  async function sealed(key = driveKey) {
    const ecdh = createECDH('prime256v1');
    const seal = await sealDriveKey(ecdh.generateKeys('base64url'), driveId, key);
    const refuse = (change: Record<string, unknown>, label: string) =>
      expect(() => unsealDriveKey(ecdh, driveId, { ...seal, ...change }), label).toThrow();
    return { ecdh, seal, refuse };
  }
  const FIELDS = ['epk', 'iv', 'ct'] as const;

  it('refuses every point that does not start with 0x04, or is off the curve', async () => {
    const { ecdh, seal, refuse } = await sealed();
    expect(unsealDriveKey(ecdh, driveId, seal)).toBe(driveKey);
    const point = Buffer.from(seal.epk, 'base64url');
    for (let first = 0; first < 256; first += 1) {
      if (first === 4) continue;
      const changed = Buffer.from(point);
      changed[0] = first;
      refuse({ epk: changed.toString('base64url') }, `first byte ${first}`);
    }
    const compressed = Buffer.concat([Buffer.from([2 + (point[64]! & 1)]), point.subarray(1, 33)]);
    refuse({ epk: compressed.toString('base64url') }, 'compressed');
    for (const fill of [0, 1, 0xff])
      refuse(
        { epk: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, fill)]).toString('base64url') },
        `filled with ${fill}`,
      );
  });

  it('refuses a flip of any single bit and every truncation of each field', async () => {
    const { seal, refuse } = await sealed();
    for (const field of FIELDS) {
      const bytes = Buffer.from(seal[field], 'base64url');
      for (let bit = 0; bit < bytes.length * 8; bit += 1)
        refuse({ [field]: flipped(bytes, bit).toString('base64url') }, `${field}, bit ${bit}`);
      for (let length = 0; length < bytes.length; length += 1)
        refuse(
          { [field]: bytes.subarray(0, length).toString('base64url') },
          `${field}, ${length} bytes`,
        );
      refuse(
        { [field]: Buffer.concat([bytes, Buffer.alloc(1)]).toString('base64url') },
        `${field}, one byte more`,
      );
    }
  });

  it('refuses text that is not canonical base64url, and values that are not text', async () => {
    const { seal, refuse } = await sealed();
    for (const field of FIELDS) {
      const value = seal[field];
      for (const bad of [
        ...[`${value}=`, `${value}==`, ` ${value}`, `${value}\n`, `${value}\0`, `${value}.`],
        ...[`${value.slice(0, 5)}\r\n${value.slice(5)}`, 'A'.repeat(5000), '', '=', '\u00e9'],
        ...[undefined, null, 0, true, [value], {}, Buffer.from(value, 'base64url')],
      ])
        refuse({ [field]: bad }, `${field}: ${String(bad).slice(0, 100)}`);
    }
  });

  it('refuses a missing seal', async () => {
    const { ecdh } = await sealed();
    for (const value of [undefined, null, '', 'x', 1, [], {}])
      expect(() => unsealDriveKey(ecdh, driveId, value), String(value)).toThrow();
  });

  it('refuses a seal for another drive or another sandbox', async () => {
    const { ecdh, seal } = await sealed();
    for (const other of [
      ...['33333333-3333-4333-8333-33333333abce', driveId.toUpperCase(), `${driveId} `, ''],
      ...[driveId.slice(0, -1), `${driveId}\0`],
    ])
      expect(() => unsealDriveKey(ecdh, other, seal), JSON.stringify(other)).toThrow();
    const another = await sealed();
    expect(() => unsealDriveKey(another.ecdh, driveId, seal)).toThrow();
  });

  it('refuses fields mixed from two seals for the same sandbox', async () => {
    const { ecdh, refuse } = await sealed();
    const other: Seal = await sealDriveKey(ecdh.getPublicKey('base64url'), driveId, driveKey);
    for (const field of FIELDS) refuse({ [field]: other[field] }, field);
  });

  it('refuses a well-sealed value that is not a canonical 32-byte key', async () => {
    const random = prng(3);
    const bad = [
      ...['', 'short', `${driveKey}=`, `${driveKey}\n`, `${driveKey}AA`, 'x\0', '$(id)'],
      // The same bytes as `driveKey`, with the unused bits of the last character set.
      driveKey.slice(0, -1) + String.fromCharCode(driveKey.charCodeAt(42) + 1),
      ...[16, 31, 33, 64].map((length) => random.bytes(length).toString('base64url')),
    ];
    for (const key of bad) {
      const { refuse } = await sealed(key);
      refuse({}, JSON.stringify(key));
    }
  });
});
