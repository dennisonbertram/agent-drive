// The public WebSocket entry point for sandboxes. It checks the ticket that the control plane
// signed (apps/web/src/sandboxes/ticket.ts) and then hands the connection to that sandbox's
// ad-sandboxd. Node 24, no dependencies.
//
// On Fly it answers with `fly-replay`, and Fly Proxy sends the original request to the machine, so
// session bytes never pass through this process. The organization must allow replays between
// networks, because every sandbox has its own:
//   fly orgs cross-network-replays enable --org ORG
//
// With SANDBOX_DIRECT_TARGET=HOST:PORT it opens the connection itself and copies bytes both ways,
// for local use and tests. Either way ad-sandboxd sends a ping every 20 seconds, and the client's
// pongs return through the same path, which keeps Fly's 60-second idle timeout from closing it.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';

const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
/** Tickets live 60 seconds; this allows for a clock that is slightly behind. */
const MAX_LIFETIME_SEC = 90;
const CONNECT_TIMEOUT_MS = 10_000;

/** Returns the ticket, or undefined for anything that is not exactly a valid, current one. */
export function verifyTicket(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return undefined;
  const [header, payload, signature, extra] = token.split('.');
  // The header is fixed, so a ticket cannot choose its own algorithm.
  if (header !== HEADER || !payload || !signature || extra !== undefined) return undefined;
  const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  // Buffer.from() skips characters outside the alphabet; accept only the one canonical spelling.
  if (given.toString('base64url') !== signature) return undefined;
  let ticket;
  try {
    ticket = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    return undefined;
  }
  const { sandboxId, appName, machineId, mode, exp } = ticket ?? {};
  const seconds = now / 1000;
  if (!Number.isInteger(exp) || exp <= seconds || exp > seconds + MAX_LIFETIME_SEC)
    return undefined;
  // RegExp.test() would convert anything else to a string first.
  if ([sandboxId, appName, machineId].some((value) => typeof value !== 'string')) return undefined;
  // These values go into a response header, so their form is checked as well as their signature.
  if (
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(sandboxId) ||
    appName !== `ad-sbx-${sandboxId}` ||
    !/^[A-Za-z0-9-]{1,64}$/u.test(machineId) ||
    (mode !== 'shell' && mode !== 'exec')
  )
    return undefined;
  return { sandboxId, appName, machineId, mode, exp };
}

/**
 * Proves to ad-sandboxd that a connection came through this router. The same as `deriveReplayState`
 * in apps/web/src/sandboxes/ticket.ts, which gives the value to the sandbox's machine.
 */
export function deriveReplayState(sandboxId, secret) {
  return createHmac('sha256', secret).update(`replay-state:${sandboxId}`).digest('base64url');
}

export function createRouter({ secret, directTarget }) {
  if (typeof secret !== 'string' || secret.length < 32)
    throw new Error('FLY_ROUTER_SIGNING_SECRET must have at least 32 characters.');
  const target = directTarget && new URL(`tcp://${directTarget}`);
  if (target && (!target.hostname || !target.port))
    throw new Error('SANDBOX_DIRECT_TARGET must be HOST:PORT.');

  const server = createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404).end();
  });

  server.on('upgrade', (req, client, head) => {
    client.on('error', () => client.destroy());
    const answer = (status, headers = []) =>
      client.end(
        [
          `HTTP/1.1 ${status}`,
          ...headers,
          'Content-Length: 0',
          'Cache-Control: no-store',
          'Connection: close',
          '\r\n',
        ].join('\r\n'),
      );
    // No query string either: a ticket must never end up in a URL, where proxies would log it.
    if (req.url !== '/ws') return answer('404 Not Found');
    if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket')
      return answer('400 Bad Request');
    // Exactly one protocol: ad-sandboxd accepts the first one it is offered.
    const token = /^ad-ticket\.(\S+)$/u.exec(req.headers['sec-websocket-protocol'] ?? '')?.[1];
    const ticket = verifyTicket(token, secret);
    if (!ticket) return answer('401 Unauthorized');

    const state = deriveReplayState(ticket.sandboxId, secret);

    if (!target)
      // Fly Proxy replaces this response. The sandbox completes the upgrade, not this process.
      return answer('409 Conflict', [
        `fly-replay: app=${ticket.appName};instance=${ticket.machineId};state=${state}`,
      ]);

    const upstream = connect(Number(target.port), target.hostname.replace(/^\[|\]$/gu, ''));
    let connected = false;
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy());
    upstream.on('connect', () => {
      connected = true;
      upstream.setTimeout(0);
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      const lines = [`GET ${req.url} HTTP/1.1`];
      for (let index = 0; index < req.rawHeaders.length; index += 2)
        // Only the router may say this, as Fly Proxy does when it replays.
        if (req.rawHeaders[index].toLowerCase() !== 'fly-replay-src')
          lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`);
      lines.push(`fly-replay-src: state=${state}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => upstream.destroy());
    upstream.on('close', () => {
      if (connected) client.destroySoon();
      else answer('502 Bad Gateway');
    });
    client.on('close', () => upstream.destroy());
  });
  return server;
}

if (import.meta.main) {
  const server = createRouter({
    secret: process.env.FLY_ROUTER_SIGNING_SECRET,
    directTarget: process.env.SANDBOX_DIRECT_TARGET,
  });
  server.listen(Number(process.env.PORT ?? 8080), '::');
  // As PID 1, Node ignores these unless they are handled.
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}
