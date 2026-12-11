import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, rename, rm, stat } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { Writable } from 'node:stream';
import { decodeDriveKey, decryptWithFileKeyStream } from './crypto.js';
import { plaintextSize } from './crypto-format.js';
import { DEFAULT_API_URL } from './config.js';
import { AgentDriveApiError, isLoopback, readJsonCapped, validateUrl } from './client.js';
import {
  assertDestinationUnchanged,
  destinationStat,
  type DestinationSnapshot,
} from './node-transfer.js';
import { assertTrustedStagingParent, ensurePrivateDirectory } from './private-directory.js';

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;

// Share metadata is a small JSON document (name, sizes, expiry, one storage URL).
const MAX_SHARE_METADATA_BYTES = 16 * 1024;

export type ParsedShareUrl = {
  origin: string;
  shareId: string;
  fileKey: string;
};

export type PublicShareMetadata = {
  name: string;
  ciphertextSize: number;
  expiresAt: string;
  downloadUrl: string;
};

function invalidShareUrl(reason: string) {
  return new Error(`Invalid share URL: ${reason}`);
}

// ---- Public-destination policy for distinct ciphertext origins ----
//
// A presigned storage URL may legitimately live on a different origin than the share API, but it
// must not aim ciphertext egress at a private or local destination. The checks below inspect the
// URL literal only: they do not resolve DNS, so DNS rebinding remains possible and is not
// prevented by this policy.

// IANA IPv4 special-purpose ranges that are not public unicast destinations.
const IPV4_BLOCKED: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 "this network" (includes the unspecified address)
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x64400000, 10], // 100.64.0.0/10 CGNAT shared address space
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 documentation (TEST-NET-1)
  [0xc01fc400, 24], // 192.31.196.0/24 AS112-v4
  [0xc034c100, 24], // 192.52.193.0/24 AMT
  [0xc0586300, 24], // 192.88.99.0/24 6to4 relay anycast (deprecated)
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 documentation (TEST-NET-2)
  [0xcb007100, 24], // 203.0.113.0/24 documentation (TEST-NET-3)
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved (includes 255.255.255.255)
];

// Hostname suffixes that only resolve locally, inside private naming schemes, or are reserved
// for documentation/testing and can never be a real storage destination (RFC 2606/6761).
const PRIVATE_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.home',
  '.corp',
  '.localdomain',
  '.intranet',
  '.test',
  '.example',
  '.invalid',
  '.example.com',
  '.example.net',
  '.example.org',
] as const;

function ipv4ToInt(host: string) {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255))
    return undefined;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function inIpv4Range(value: number, base: number, bits: number) {
  const shift = 32 - bits;
  return Math.floor(value / 2 ** shift) === Math.floor(base / 2 ** shift);
}

function isPublicIpv4Int(value: number) {
  return !IPV4_BLOCKED.some(([base, bits]) => inIpv4Range(value, base, bits));
}

// Parses an IPv6 literal (no brackets) into its eight 16-bit groups, including '::' compression
// and an embedded dotted-quad tail. Returns undefined for malformed input.
function parseIpv6(host: string): number[] | undefined {
  const halves = host.split('::');
  if (halves.length > 2) return undefined;
  const groups = (text: string): number[] | undefined => {
    if (text === '') return [];
    const out: number[] = [];
    for (const part of text.split(':')) {
      if (part.includes('.')) {
        const v4 = ipv4ToInt(part);
        if (v4 === undefined) return undefined;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(part)) return undefined;
        out.push(Number.parseInt(part, 16));
      }
    }
    return out;
  };
  const head = groups(halves[0] ?? '');
  const tail = halves.length === 2 ? groups(halves[1] ?? '') : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

// IANA "IPv6 Global Unicast Address Space" allocations (table last updated 2025-10-10). Every
// prefix inside 2000::/3 that the table does not list as ALLOCATED is reserved for future
// allocation, so this list — not the /3 mask — decides what is a plausible public destination.
// Entries already filtered above (2001::/23 special-purpose, 2002::/16 6to4, and the reserved
// documentation ranges) stay rejected before this list is consulted.
const IPV6_ALLOCATED: ReadonlyArray<readonly [string, number]> = [
  ['2001::', 23],
  ['2001:200::', 23],
  ['2001:400::', 23],
  ['2001:600::', 23],
  ['2001:800::', 22],
  ['2001:c00::', 23],
  ['2001:e00::', 23],
  ['2001:1200::', 23],
  ['2001:1400::', 22],
  ['2001:1800::', 23],
  ['2001:1a00::', 23],
  ['2001:1c00::', 22],
  ['2001:2000::', 19],
  ['2001:4000::', 23],
  ['2001:4200::', 23],
  ['2001:4400::', 23],
  ['2001:4600::', 23],
  ['2001:4800::', 23],
  ['2001:4a00::', 23],
  ['2001:4c00::', 23],
  ['2001:5000::', 20],
  ['2001:8000::', 19],
  ['2001:a000::', 20],
  ['2001:b000::', 20],
  ['2002::', 16], // 6to4 — handled by the embedded-IPv4 branch before this list is consulted
  ['2003::', 18],
  ['2400::', 12],
  ['2410::', 12],
  ['2600::', 12],
  ['2610::', 23],
  ['2620::', 23],
  ['2630::', 12],
  ['2800::', 12],
  ['2a00::', 12],
  ['2a10::', 12],
  ['2c00::', 12],
];

const IPV6_ALLOCATED_PREFIXES = IPV6_ALLOCATED.map(([text, bits]) => {
  const groups = parseIpv6(text);
  if (!groups) throw new Error(`Invalid IANA IPv6 prefix: ${text}`);
  return { groups, bits };
});

function isAllocatedIpv6(groups: number[]) {
  return IPV6_ALLOCATED_PREFIXES.some(({ groups: network, bits }) => {
    const whole = Math.floor(bits / 16);
    const rest = bits % 16;
    for (let i = 0; i < whole; i++) if (groups[i] !== network[i]) return false;
    if (rest === 0) return true;
    const mask = (0xffff << (16 - rest)) & 0xffff;
    return ((groups[whole] ?? 0) & mask) === ((network[whole] ?? 0) & mask);
  });
}

function isPublicIpv6(groups: number[]) {
  if (groups.length !== 8) return false;
  const [g0 = 0, g1 = 0, g2 = 0, , , g5 = 0, g6 = 0, g7 = 0] = groups;
  // Unspecified (::) and loopback (::1).
  if (groups.every((g) => g === 0)) return false;
  if (groups.slice(0, 7).every((g) => g === 0) && g7 === 1) return false;
  // IPv4-mapped (::ffff:0:0/96) and well-known NAT64 (64:ff9b::/96) embed an IPv4 address; the
  // embedded address must itself be public. Only the exact /96 prefix is global — local-use
  // NAT64 (64:ff9b:1::/48) and every other non-/96 address in this space is reserved.
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (!groups.slice(2, 6).every((g) => g === 0)) return false;
    return isPublicIpv4Int((((g6 << 16) | g7) >>> 0) as number);
  }
  if (groups.slice(0, 5).every((g) => g === 0) && g5 === 0xffff)
    return isPublicIpv4Int((((g6 << 16) | g7) >>> 0) as number);
  // 6to4 (2002::/16) embeds an IPv4 address in groups 1-2.
  if (g0 === 0x2002) return isPublicIpv4Int((((g1 << 16) | g2) >>> 0) as number);
  if ((g0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g0 & 0xfe00) === 0xfc00) return false; // fc00::/7 unique-local
  if ((g0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0) return false; // 2001::/23 IETF special-purpose
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // 2001:db8::/32 documentation
  if ((g0 & 0xfff0) === 0x3ff0) return false; // 3fff::/20 documentation
  // Only prefixes IANA lists as allocated global unicast are plausible public destinations;
  // reserved IETF space — outside 2000::/3 (200::/8, 4000::/3) and the unallocated gaps inside
  // it (2d00::/8, 3000::/5, 3ffe::/16, …) — fails closed.
  return isAllocatedIpv6(groups);
}

// Whether a distinct ciphertext origin is a plausible public destination. IP literals must be
// public unicast; hostnames must be dotted public names, not localhost or private/local forms.
function isPublicDownloadHost(hostname: string) {
  const host = hostname
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '')
    .toLowerCase();
  const kind = isIP(host);
  if (kind === 4) {
    const value = ipv4ToInt(host);
    return value !== undefined && isPublicIpv4Int(value);
  }
  if (kind === 6) {
    const groups = parseIpv6(host);
    return groups !== undefined && isPublicIpv6(groups);
  }
  if (!host.includes('.')) return false;
  return !PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Parses an Agent Drive share link (`https://host/s/<id>#k=<key>` or `<id>#k=<key>`). */
export function parseShareUrl(input: string, fallbackApiUrl = DEFAULT_API_URL): ParsedShareUrl {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('A share URL (https://.../s/<id>#k=<key>) is required.');
  let origin: string;
  let shareId: string;
  let fragment: string;
  if (/^https?:\/\//iu.test(trimmed)) {
    let parsed: URL;
    try {
      // Transport policy shared with the API client: HTTPS, or exact loopback HTTP for
      // development, and never URL credentials. This validates the URL as given; it does not
      // resolve DNS, so it cannot by itself prevent DNS rebinding.
      parsed = validateUrl(trimmed, false);
    } catch (error) {
      throw invalidShareUrl(error instanceof Error ? error.message : 'unsupported URL');
    }
    const match = /^\/s\/([A-Za-z0-9_-]{22})\/?$/u.exec(parsed.pathname);
    if (!match)
      throw new Error('Invalid share URL path. Expected https://<host>/s/<shareId>#k=<key>.');
    origin = parsed.origin;
    shareId = match[1]!;
    fragment = parsed.hash.replace(/^#/u, '');
  } else {
    const [rawId, rawFragment] = trimmed.split('#');
    if (!rawId || !SHARE_ID_PATTERN.test(rawId) || !rawFragment)
      throw new Error('Invalid share URL. Expected https://<host>/s/<shareId>#k=<key>.');
    try {
      origin = validateUrl(fallbackApiUrl, true).origin;
    } catch (error) {
      throw invalidShareUrl(error instanceof Error ? error.message : 'unsupported API URL');
    }
    shareId = rawId;
    fragment = rawFragment;
  }
  const params = new URLSearchParams(fragment);
  const fileKey = params.get('k')?.trim() ?? '';
  if (!fileKey) throw new Error('Share URL is missing the decryption key fragment (#k=<key>).');
  if (params.size !== 1 || params.getAll('k').length !== 1)
    throw new Error('Invalid share URL fragment: expected exactly #k=<key>.');
  // Validate key format eagerly before any network call.
  decodeDriveKey(fileKey);
  return { origin, shareId, fileKey };
}

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  let exhausted = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        exhausted = true;
        break;
      }
      if (next.value) yield next.value;
    }
  } finally {
    // releaseLock alone leaves the response body streaming; cancel it on every early exit.
    if (!exhausted) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// ---- Pinned-DNS transport for distinct ciphertext origins ----
//
// The public-destination policy above validates the URL literal, but a hostname can still
// resolve to a private address. For the one server-supplied distinct HTTPS ciphertext request,
// this transport resolves the name once, requires EVERY returned address to be public, and
// connects to exactly that validated address. The original hostname is preserved for the Host
// header, TLS SNI and certificate verification, and the presigned query string is untouched.
// The pin covers the single lookup used for this connection; it does not protect against a DNS
// answer that changes after the connection is made.
export type CipherAddress = { address: string; family: number };
export type CipherLookupAll = (hostname: string) => Promise<readonly CipherAddress[]>;
export type CipherReply = {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
};
export type CipherTransportOptions = {
  // Set ONLY when the caller has proven both the share source origin and the configured API
  // origin are trusted: lets the pinned lookup accept private addresses for an explicitly
  // trusted HTTPS destination (a configured internal API). Untrusted callers never set it,
  // so every resolved address still has to be public for them.
  allowPrivateAddresses?: boolean;
};
export type CipherTransport = (
  url: URL,
  signal: AbortSignal | undefined,
  options?: CipherTransportOptions,
) => Promise<CipherReply>;
export type CipherTransportDeps = {
  lookupAll?: CipherLookupAll;
  request?: typeof httpsRequest;
};

const defaultCipherLookupAll: CipherLookupAll = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

function isPublicCipherAddress(answer: CipherAddress) {
  if (answer.family === 4) {
    const value = ipv4ToInt(answer.address);
    return value !== undefined && isPublicIpv4Int(value);
  }
  if (answer.family === 6) {
    const groups = parseIpv6(answer.address);
    return groups !== undefined && isPublicIpv6(groups);
  }
  return false;
}

function abortReason(signal: AbortSignal) {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : (new DOMException('The operation was aborted.', 'AbortError') as unknown as Error);
}

// DNS resolution is not abortable, but the wait for it is: an aborted signal settles the
// transport immediately instead of queueing behind a slow or hung lookup. The underlying
// lookup promise stays subscribed through the race, so its later settle is handled.
function lookupWithAbort(
  lookupAll: CipherLookupAll,
  hostname: string,
  signal: AbortSignal | undefined,
) {
  const pending = lookupAll(hostname);
  if (!signal) return pending;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<Awaited<ReturnType<CipherLookupAll>>>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (answers) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(answers);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(error);
      },
    );
  });
}

// Connect attempts are bounded even when DNS returned more answers: every answer is
// validated up front, but only the first few may be dialed — enough to ride out a dead
// address without letting a long answer list stretch the exchange indefinitely.
const MAX_CIPHER_CONNECT_ATTEMPTS = 4;

// DNS answers arrive in resolver order — often every IPv6 candidate before any IPv4 —
// which could spend the whole attempt budget on one family while a working address of the
// other family sits untried. Interleave families deterministically (stable within each
// family, families ordered by first appearance) so neither family starves the other. This
// reorders only already-validated answers; it never introduces an unvalidated address.
function interleaveAddressFamilies(answers: readonly CipherAddress[]): CipherAddress[] {
  const groups = new Map<number, CipherAddress[]>();
  for (const answer of answers) {
    const group = groups.get(answer.family);
    if (group) group.push(answer);
    else groups.set(answer.family, [answer]);
  }
  const ordered = [...groups.values()];
  const interleaved: CipherAddress[] = [];
  for (let round = 0; interleaved.length < answers.length; round++) {
    let progressed = false;
    for (const group of ordered) {
      const answer = group[round];
      if (answer !== undefined) {
        interleaved.push(answer);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return interleaved;
}

/** HTTPS transport that connects to a single DNS-validated address. */
export function createCipherTransport(deps: CipherTransportDeps = {}): CipherTransport {
  const lookupAll = deps.lookupAll ?? defaultCipherLookupAll;
  const request = deps.request ?? httpsRequest;
  return async (url, signal, transportOptions) => {
    const allowPrivate = transportOptions?.allowPrivateAddresses === true;
    const hostname = url.hostname.replace(/^\[|\]$/gu, '');
    if (signal?.aborted) throw abortReason(signal);
    // Fail closed: a lookup error or an empty answer set rejects before a socket is
    // opened. Unless the caller proved a trusted private destination, ANY non-public
    // candidate — including one private address mixed among public ones — also rejects.
    const answers = await lookupWithAbort(lookupAll, hostname, signal);
    if (answers.length === 0)
      throw new Error('Share download host did not resolve to any address.');
    if (!allowPrivate)
      for (const answer of answers)
        if (!isPublicCipherAddress(answer))
          throw new Error('Share download host resolves to a non-public address.');
    // Every resolved address passed validation above (public, or trusted-private), so
    // each is a safe connect target. Attempts run sequentially over that fixed,
    // family-interleaved set — never re-resolving, so no unvalidated address can slip
    // in — and stop at the first response or terminal failure.
    const attemptOrder = interleaveAddressFamilies(answers);
    return await new Promise<CipherReply>((resolvePromise, rejectPromise) => {
      let settled = false;
      let res: IncomingMessage | undefined;
      let currentReq: ClientRequest | undefined;
      // ONE abort listener covers the whole exchange — every fallback attempt included —
      // so listeners never accumulate per attempt and releaseAbort always removes the
      // same registration. It reads currentReq/res at fire time, so it always destroys
      // whichever attempt is in flight.
      const abortSig = signal;
      const onAbort =
        abortSig === undefined
          ? undefined
          : () => {
              const reason = abortReason(abortSig);
              // Destroy both ends: the request socket and the response body still streaming.
              currentReq?.destroy(reason);
              res?.destroy(reason);
            };
      // Abort ownership is released only when the exchange is fully over — never at the
      // response headers, while the ciphertext body may still be streaming. 'close' on the
      // response covers EOF, stream error, caller cancellation, and destroy; a request that
      // dies before any response releases through the request's own 'error'/'close'.
      const releaseAbort = () => {
        if (abortSig && onAbort) abortSig.removeEventListener('abort', onAbort);
      };
      const settle = (complete: () => void) => {
        if (settled) return;
        settled = true;
        complete();
      };
      const attempt = (index: number): void => {
        if (settled) return;
        if (signal?.aborted) {
          settle(() => rejectPromise(abortReason(signal)));
          releaseAbort();
          return;
        }
        const pinned = attemptOrder[index]!;
        let attemptDone = false;
        const options = {
          method: 'GET',
          // No connection pooling: a pooled socket would bypass lookup entirely and could
          // reuse a connection opened for different resolved addresses.
          agent: false,
          // The socket connects to exactly the validated address; Host, SNI and certificate
          // verification still use the URL's hostname. Node calls lookup with all:true when
          // autoSelectFamily is in play and expects an array of candidates back; the pinned
          // answer must satisfy BOTH callback shapes.
          lookup: (
            _hostname: string,
            lookupOptions: { all?: boolean } | undefined,
            callback: (
              error: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number,
            ) => void,
          ) => {
            if (lookupOptions?.all === true) {
              callback(null, [{ address: pinned.address, family: pinned.family }]);
            } else {
              callback(null, pinned.address, pinned.family);
            }
          },
          ...(isIP(hostname) ? {} : { servername: hostname }),
        };
        // A request that dies before any response is a connect-level failure: fall back to
        // the next validated answer, bounded by the answer count. Once a response arrived
        // the exchange is settled and later socket errors belong to the body stream.
        const failAttempt = (error: Error) => {
          if (settled || attemptDone) return;
          attemptDone = true;
          if (signal?.aborted) {
            settle(() => rejectPromise(abortReason(signal)));
            releaseAbort();
            return;
          }
          if (index + 1 < attemptOrder.length && index + 1 < MAX_CIPHER_CONNECT_ATTEMPTS) {
            attempt(index + 1);
            return;
          }
          settle(() => rejectPromise(error));
          releaseAbort();
        };
        // request() and the listener/end setup can throw synchronously; route that through
        // the same attempt-failure path so the next validated answer is tried and the
        // shared abort listener stays owned by the exchange.
        let req: ClientRequest | undefined;
        try {
          req = request(url, options as RequestOptions, (incoming) => {
            attemptDone = true;
            res = incoming;
            // Belt for the web-stream adapter: an 'error' with no listener would crash the
            // process if the consumer already walked away; toWeb still receives every event.
            incoming.on('error', () => undefined);
            incoming.once('close', releaseAbort);
            const status = incoming.statusCode ?? 0;
            if (status >= 300 && status < 400) {
              // Destroy rather than drain: a redirect body is unbounded and is never used,
              // so resuming it would download attacker-controlled bytes for no reason.
              incoming.destroy();
              settle(() =>
                rejectPromise(new Error('Share download URL redirected; refusing to follow.')),
              );
              return;
            }
            settle(() =>
              resolvePromise({
                ok: status >= 200 && status < 300,
                status,
                body: Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>,
              }),
            );
          });
          currentReq = req;
          req.on('error', (error) => failAttempt(error as Error));
          req.on('close', () => {
            // failAttempt owns attemptDone; a request that closes before any response is a
            // connect-level failure eligible for fallback.
            if (attemptDone || res !== undefined || settled) return;
            failAttempt(new Error('Share download connection closed before a response.'));
          });
          // The shared listener was registered once for the whole exchange; an already-
          // aborted signal still destroys this attempt's request, whose 'error'/'close'
          // then settles the rejection through failAttempt.
          if (signal?.aborted) {
            req.destroy(abortReason(signal));
            return;
          }
          req.end();
        } catch (error) {
          // end() (or listener setup) threw after the request was allocated: destroy it so
          // no socket or late response survives into the fallback attempt.
          req?.destroy();
          failAttempt(error as Error);
        }
      };
      if (abortSig && onAbort) abortSig.addEventListener('abort', onAbort, { once: true });
      attempt(0);
    });
  };
}

const defaultCipherTransport = createCipherTransport();

// Response statuses that must carry a null body; the transport-wrapped metadata reply is
// rebuilt as a Response so the shared JSON reader and error mapping stay identical.
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

// The origin of the explicitly configured API is the ONLY trusted destination: it alone may
// receive plaintext-HTTP requests or access that bypasses public-address validation (e.g. a
// loopback development server). A share link's own origin is server-supplied data and never
// earns trust merely by being named in the URL.
function trustedApiOriginFor(apiUrl: string | undefined): string | undefined {
  try {
    return validateUrl(apiUrl ?? DEFAULT_API_URL, true).origin;
  } catch {
    return undefined;
  }
}

// Trust decides whether a server-supplied URL may reach a PRIVATE destination — never
// whether its request is DNS-pinned. An ordinary unpinned fetch is allowed only for a
// trusted configured origin serving PLAINTEXT HTTP: that is the one destination shape the
// pinned HTTPS transport cannot serve at all. Every HTTPS destination — public or private,
// trusted or not — is pinned; private address resolution is unlocked separately through
// CipherTransportOptions.allowPrivateAddresses, which only a fully trusted exchange sets.
function plainFetchAllowed(url: URL, trusted: boolean) {
  return trusted && url.protocol !== 'https:';
}

async function fetchShareMetadata(
  endpoint: string,
  plain: boolean,
  transportOptions: CipherTransportOptions | undefined,
  signal: AbortSignal | undefined,
  transport: CipherTransport,
): Promise<Response> {
  if (plain) {
    return fetch(endpoint, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
  }
  // Every other metadata endpoint is a server-supplied URL, so it goes through the
  // pinned-DNS transport — every resolved address is validated before a socket opens,
  // and no connection is reused across attempts.
  const reply = await transport(new URL(endpoint), signal, transportOptions);
  const status = reply.status >= 200 && reply.status <= 599 ? reply.status : 502;
  // A null-body status discards the transport stream: cancel it so the underlying
  // response body and socket are released instead of leaking unread.
  if (reply.body !== null && NULL_BODY_STATUSES.has(status))
    await reply.body.cancel().catch(() => undefined);
  return new Response(reply.body === null || NULL_BODY_STATUSES.has(status) ? null : reply.body, {
    status,
  });
}

function isLoopbackHttpOrigin(origin: string) {
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && isLoopback(url.hostname);
  } catch {
    return false;
  }
}

// An origin is trusted when it IS the configured API origin — or, in loopback development
// (the configured API itself is an http loopback origin), any other loopback http origin:
// the local API, MinIO, and a dev share server legitimately live on different ports of the
// same machine. The exemption never activates for a configured remote or HTTPS API, so it
// cannot be triggered by a share link naming its own origin.
function originTrusted(origin: string, apiUrl: string | undefined): boolean {
  const trustedApiOrigin = trustedApiOriginFor(apiUrl);
  if (trustedApiOrigin === undefined) return false;
  if (origin === trustedApiOrigin) return true;
  return isLoopbackHttpOrigin(trustedApiOrigin) && isLoopbackHttpOrigin(origin);
}

// The share METADATA source must be the configured API origin itself — an exact match,
// with no loopback-peer exemption: a configured loopback API must not make an
// attacker-chosen loopback port a trusted metadata source. The loopback-http peer
// exemption in originTrusted applies only to the ciphertext destination, and only after
// this metadata exchange already succeeded against the trusted API origin.
function shareOriginTrust(parsed: ParsedShareUrl, apiUrl: string | undefined): boolean {
  const trustedApiOrigin = trustedApiOriginFor(apiUrl);
  const trusted = trustedApiOrigin !== undefined && parsed.origin === trustedApiOrigin;
  if (!trusted && new URL(parsed.origin).protocol !== 'https:')
    throw new Error('Share download URL must use HTTPS.');
  return trusted;
}

async function fetchPublicShare(
  parsed: ParsedShareUrl,
  signal?: AbortSignal,
  maxPlaintextBytes?: number,
  transport: CipherTransport = defaultCipherTransport,
  apiUrl?: string,
) {
  const shareTrusted = shareOriginTrust(parsed, apiUrl);
  const endpoint = `${parsed.origin}/api/shares/${encodeURIComponent(parsed.shareId)}`;
  const metaUrl = new URL(endpoint);
  // The metadata endpoint sits on the share source origin itself; private resolution is
  // allowed only when that source is trusted (for HTTPS that means it IS the configured
  // API origin — the loopback-http peer exemption never applies to HTTPS).
  const metaResponse = await fetchShareMetadata(
    endpoint,
    plainFetchAllowed(metaUrl, shareTrusted),
    shareTrusted && metaUrl.protocol === 'https:' ? { allowPrivateAddresses: true } : undefined,
    signal,
    transport,
  );
  const body = (await readJsonCapped(metaResponse, MAX_SHARE_METADATA_BYTES)) as {
    error?: { code?: string; message?: string };
  } & Partial<PublicShareMetadata>;
  if (!metaResponse.ok) {
    throw new AgentDriveApiError(
      body.error?.code ?? 'share_error',
      metaResponse.status,
      body.error?.message ?? `Share download failed (${metaResponse.status}).`,
    );
  }
  if (!body.downloadUrl || typeof body.ciphertextSize !== 'number' || !body.name) {
    throw new Error('Share API returned incomplete share metadata.');
  }
  // The ciphertext URL is server-supplied and may point at a distinct presigned storage origin.
  // Plaintext HTTP and private destinations are allowed ONLY when the share source itself
  // is trusted AND the destination origin is trusted — an untrusted share can never
  // inherit the configured API's loopback/private exemption to aim ciphertext egress at a
  // local service. Every other URL must be public HTTPS; URL parsing validates the string
  // as given and does not resolve DNS, so it cannot by itself prevent DNS rebinding.
  const cipherUrl = validateUrl(body.downloadUrl, false);
  const cipherTrusted = shareTrusted && originTrusted(cipherUrl.origin, apiUrl);
  if (!cipherTrusted) {
    if (cipherUrl.protocol !== 'https:') throw new Error('Share download URL must use HTTPS.');
    if (!isPublicDownloadHost(cipherUrl.hostname))
      throw new Error('Share download URL must use a public HTTPS origin.');
  }
  // Validate the declared ciphertext size — and therefore the plaintext bound — before any
  // ciphertext bytes are fetched.
  const expectedPlaintextBytes = plaintextSize(body.ciphertextSize);
  if (maxPlaintextBytes !== undefined && expectedPlaintextBytes > maxPlaintextBytes)
    throw new Error('Binary or large output requires --output.');
  const cipherResponse: CipherReply = plainFetchAllowed(cipherUrl, cipherTrusted)
    ? await fetch(cipherUrl, {
        method: 'GET',
        redirect: 'error',
        ...(signal ? { signal } : {}),
      })
    : await transport(
        cipherUrl,
        signal,
        // Trusted HTTPS destinations keep hostname SNI/Host and the pinned lookup, but may
        // resolve to private addresses — only when BOTH the share source and the API
        // origin are trusted, which cipherTrusted already proves.
        cipherTrusted ? { allowPrivateAddresses: true } : undefined,
      );
  if (!cipherResponse.ok || !cipherResponse.body) {
    await cipherResponse.body?.cancel().catch(() => undefined);
    throw new Error(`Could not download shared ciphertext (${cipherResponse.status}).`);
  }
  const cipherBody = cipherResponse.body;
  const plaintext = decryptWithFileKeyStream(
    streamChunks(cipherBody),
    parsed.fileKey,
    body.ciphertextSize,
  );
  return {
    metadata: {
      name: body.name,
      ciphertextSize: body.ciphertextSize,
      expiresAt: body.expiresAt ?? '',
      plaintextBytes: expectedPlaintextBytes,
    },
    plaintext,
    cancel: () => cipherBody.cancel().catch(() => undefined),
  };
}

function abortError(signal: AbortSignal) {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function parentChangedError(directory: string) {
  return new Error(`Output directory changed during download: ${directory}`);
}

// Probes that the destination directory supports hard links before any ciphertext is fetched,
// so filesystems that cannot publish atomically fail before egress rather than after download.
async function assertHardLinkSupported(directory: string) {
  const probe = join(directory, `.agent-drive-linkprobe-${randomUUID()}`);
  const probeLink = `${probe}.link`;
  let created = false;
  // Only a link THIS invocation created may be removed: when link() fails because probeLink
  // already exists, that pathname belongs to someone else and must be left alone.
  let linked = false;
  try {
    const handle = await open(
      probe,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
    await handle.close();
    try {
      await link(probe, probeLink);
      linked = true;
    } catch (error) {
      throw new Error(
        `Output directory does not support atomic no-replace publication: ${directory} (${(error as Error).message})`,
      );
    }
  } finally {
    if (created) await rm(probe, { force: true }).catch(() => undefined);
    if (linked) await rm(probeLink, { force: true }).catch(() => undefined);
  }
}

export async function downloadShareToFile(
  shareUrl: string,
  outputPath: string,
  options: {
    overwrite?: boolean;
    apiUrl?: string;
    signal?: AbortSignal;
    cipherTransport?: CipherTransport;
  } = {},
) {
  // A trailing platform separator would make basename() collapse to the parent name, so an
  // output like `report/` could overwrite the file `report`. Reject it before any path work.
  if (/[\\/]$/u.test(outputPath))
    throw new Error(`Output path must not end with a path separator: ${outputPath}`);
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  const overwrite = options.overwrite ?? false;
  // The requested parent directory itself must be a real directory: lstat checks the final
  // path component and rejects a symlink outright rather than writing through it. realpath
  // below still resolves symlinked ancestors (e.g. /var → /private/var) and the inode snapshot
  // detects a replaced directory; a parent swap landing between the final check and
  // publication cannot be fully excluded — Node has no dirfd-relative rename/link, so the
  // checks below are the strongest portable approximation.
  const outputDirectory = dirname(outputPath);
  const parentEntry = await lstat(outputDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new Error(`Output directory does not exist: ${outputDirectory}`);
    throw error;
  });
  if (parentEntry.isSymbolicLink())
    throw new Error(`Refusing to write through a symlinked output directory: ${outputDirectory}`);
  if (!parentEntry.isDirectory())
    throw new Error(`Output path parent is not a directory: ${outputDirectory}`);
  const parentReal = await realpath(outputDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new Error(`Output directory does not exist: ${outputDirectory}`);
    throw error;
  });
  const parentInfo = await stat(parentReal);
  const parentUnchanged = async () => {
    const [real, current] = await Promise.all([
      realpath(outputDirectory).catch(() => undefined),
      stat(parentReal).catch(() => undefined),
    ]);
    return (
      real === parentReal &&
      current !== undefined &&
      current.dev === parentInfo.dev &&
      current.ino === parentInfo.ino
    );
  };
  const assertParentUnchanged = async () => {
    if (!(await parentUnchanged())) throw parentChangedError(outputDirectory);
  };
  const destinationPath = join(parentReal, basename(outputPath));
  const initialDestination = await destinationStat(destinationPath);
  if (initialDestination?.isSymbolicLink()) throw new Error('Refusing to write through a symlink.');
  if (initialDestination && !initialDestination.isFile())
    throw new Error('Output path must be a regular file.');
  if (initialDestination && !overwrite) {
    const error = new Error(
      `Output already exists: ${outputPath} (use --output ${outputPath} to overwrite)`,
    ) as NodeJS.ErrnoException;
    error.code = 'EEXIST';
    throw error;
  }
  const expectedDestination: DestinationSnapshot | undefined = initialDestination
    ? {
        dev: initialDestination.dev,
        ino: initialDestination.ino,
        mode: initialDestination.mode & 0o777,
      }
    : undefined;
  // Prove the staging parent AND every ancestor resists rename/delete of its entries by
  // other local users BEFORE any ciphertext egress: an owner-only directory or a
  // correctly-owned sticky shared directory passes at each level; anything else fails
  // closed so plaintext is never staged where another user could swap the verified staging
  // directory or redirect the output path by renaming an ancestor.
  await assertTrustedStagingParent(parentReal);
  // Publication is a no-replace hard link unless overwriting an existing regular file. Probe
  // link support now so unsupported filesystems fail before ciphertext egress.
  const willPublishByLink = !(overwrite && expectedDestination);
  if (willPublishByLink) await assertHardLinkSupported(parentReal);
  const share = await fetchPublicShare(
    parsed,
    options.signal,
    undefined,
    options.cipherTransport ?? defaultCipherTransport,
    options.apiUrl,
  );
  // Plaintext is staged in a random private directory next to the destination: the helper
  // creates it owner-only (0700 on POSIX, a current-user-only DACL on Windows) and verifies
  // that, so no other local user can read or swap the staged file. Every temporary path stays
  // inside it and only this exact directory is removed.
  const stagingDir = join(parentReal, `.agent-drive-share-${randomUUID()}`);
  const tempPath = join(stagingDir, 'payload.bin');
  let stagingReady = false;
  let stagingId: { dev: number; ino: number } | undefined;
  // Set the moment the publication operation itself succeeds — BEFORE the pathname
  // verification below. Once link()/rename() has run, the staged inode already has a name at
  // the destination (or was moved there): a watcher that swaps destinationPath before the
  // lstat must not let the catch path scrub the published inode. A publication call that
  // throws (e.g. EEXIST) never reaches this flag, so failed publications still scrub.
  let committed = false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  // Node has no dirfd-relative open/rename, so the staging path can be re-resolved by another
  // local user with write access to the parent at any await point. The helper returns the
  // verified inode identity; every later path use must still resolve to it. A mismatch means
  // the entry was swapped — fail closed rather than operate on the replacement.
  const stagingMatches = async () => {
    const id = stagingId;
    if (id === undefined) return false;
    const entry = await lstat(stagingDir).then(
      (s) => (s.isDirectory() && !s.isSymbolicLink() ? s : undefined),
      () => undefined,
    );
    return entry !== undefined && entry.dev === id.dev && entry.ino === id.ino;
  };
  try {
    await assertParentUnchanged();
    await assertDestinationUnchanged(destinationPath, expectedDestination);
    // Marked before the helper runs so a failure after mkdir still removes the exact staging
    // directory it may have created; rm() on a symlink removes only the link itself.
    stagingReady = true;
    const stagingInfo = await ensurePrivateDirectory(stagingDir);
    stagingId = { dev: stagingInfo.dev, ino: stagingInfo.ino };
    // Verify the staging path still resolves to the verified inode before creating payload.bin
    // at all — open() resolves the directory by pathname.
    if (!(await stagingMatches())) throw new Error('Staging directory changed during download.');
    handle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    // The open resolved stagingDir by path: if the entry was swapped after verification the
    // file now lives in a foreign directory. Writes would still go to the opened inode, but
    // plaintext must not be staged outside the verified private directory — check before the
    // first byte is written.
    if (!(await stagingMatches())) {
      await handle.close();
      handle = undefined;
      throw new Error('Staging directory changed during download.');
    }
    let bytesWritten = 0;
    for await (const chunk of share.plaintext) {
      if (options.signal?.aborted) throw abortError(options.signal);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const res = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (res.bytesWritten === 0) throw new Error('Short write while saving shared file.');
        offset += res.bytesWritten;
      }
      bytesWritten += chunk.byteLength;
    }
    await handle.sync();
    // The open handle pins the verified inode: the staged path must still resolve to it, and
    // after publication the destination must be that same inode — a swapped staged entry
    // cannot be published under the verified identity. The handle stays open until after the
    // inode checks so cleanup can still scrub the plaintext if unlink cannot be verified.
    const stagedStat = await handle.stat();
    const stagedEntry = await lstat(tempPath);
    if (
      !stagedEntry.isFile() ||
      stagedEntry.dev !== stagedStat.dev ||
      stagedEntry.ino !== stagedStat.ino
    )
      throw new Error('Staged plaintext changed during download.');
    if (options.signal?.aborted) throw abortError(options.signal);
    await assertParentUnchanged();
    if (!(await stagingMatches())) throw new Error('Staging directory changed during download.');
    // Recheck immediately before publication. Residual race, irreducible with Node's APIs:
    // rename(2) cannot compare-and-swap the destination inode, so a same-UID process (the
    // only principal still able to write the trusted parent — other users were excluded by
    // assertTrustedStagingParent) can substitute destinationPath between this check and the
    // rename, and the rename would then replace that substitute. Such a process can already
    // delete or replace the destination itself, so no privilege boundary is crossed; the
    // post-rename inode check below still verifies OUR staged file is what got published.
    // Closing this fully needs dirfd-relative or CAS rename APIs (renameat2/openat2), which
    // Node does not expose — a native addon would require owner approval.
    await assertDestinationUnchanged(destinationPath, expectedDestination);
    if (options.signal?.aborted) throw abortError(options.signal);
    if (overwrite && expectedDestination) {
      await rename(tempPath, destinationPath);
    } else {
      // A hard link publishes a new file without replacing a path created during the download.
      await link(tempPath, destinationPath);
    }
    // The publication operation succeeded: the staged inode is now reachable at the
    // destination. Commit BEFORE the pathname verification — if a same-UID watcher moved or
    // replaced destinationPath in between, the inode check below fails closed but the
    // published plaintext must NOT be scrubbed: it is already the user's file (wherever the
    // watcher moved it), and truncating it would destroy delivered output.
    committed = true;
    const published = await lstat(destinationPath);
    if (
      !published.isFile() ||
      published.dev !== stagedStat.dev ||
      published.ino !== stagedStat.ino
    ) {
      // Whatever sits at the destination is NOT the verified staged inode — it belongs to
      // another writer (or was swapped in after publication). It is not ours to remove:
      // deleting it could destroy a file this process never created.
      throw new Error('Published file does not match the verified staged plaintext.');
    }
    // Verified publication is the commit point: from here the output file exists and is
    // correct, so a later abort must not turn it into a reported failure. The staging path
    // may still have been swapped since the last check: only remove it by path while it
    // still resolves to the verified inode. On a mismatch the directory is left in place —
    // after publication its payload.bin is the same inode as the output file, so there is
    // no separate plaintext copy to scrub, and deleting by path could remove a foreign
    // directory.
    const stagingIntact = await stagingMatches();
    // Publication already committed: a close error here must not report failure for a file
    // that is correctly in place.
    await handle.close().catch(() => undefined);
    handle = undefined;
    let cleanupWarning: string | undefined;
    if (stagingIntact) {
      try {
        await rm(stagingDir, { recursive: true, force: true });
      } catch (cleanupError) {
        cleanupWarning = `Downloaded file was published to ${outputPath}, but removing the plaintext staging directory ${stagingDir} failed: ${(cleanupError as Error).message}`;
      }
    } else {
      cleanupWarning = `Downloaded file was published to ${outputPath}, but the staging directory ${stagingDir} was replaced during download and could not be removed.`;
    }
    stagingReady = false;
    return {
      name: share.metadata.name,
      path: outputPath,
      bytes: bytesWritten,
      expiresAt: share.metadata.expiresAt,
      ...(cleanupWarning ? { cleanupWarning } : {}),
    };
  } catch (error) {
    try {
      await share.cancel();
      if (stagingReady) {
        // Publication has not happened on this path, so payload.bin is never the user's
        // output file: zero the plaintext through the still-open handle FIRST — it follows
        // the inode even if the directory was moved — because a successful rm only unlinks
        // the name and the data blocks may persist on disk. After commit the staged inode
        // IS the published file, so scrubbing is skipped entirely; the handle is still
        // closed in the finally below.
        const openHandle = committed ? undefined : handle;
        if (openHandle) {
          await openHandle.truncate(0).catch(() => undefined);
          await openHandle.sync().catch(() => undefined);
          await openHandle.close().catch(() => undefined);
          handle = undefined;
        }
        // Removing by path is only trustworthy while the parent is intact AND the staging
        // path still resolves to the verified private directory: if either was renamed or
        // replaced, rm(stagingDir) can report success while deleting a foreign directory or
        // leaving plaintext behind under the moved one. Verify before trusting it.
        const parentIntact = await parentUnchanged();
        let removed = false;
        if (stagingId !== undefined) {
          if (await stagingMatches()) {
            try {
              await rm(stagingDir, { recursive: true, force: true });
              removed = await lstat(stagingDir).then(
                () => false,
                (statError: NodeJS.ErrnoException) => statError.code === 'ENOENT',
              );
            } catch {
              removed = false;
            }
          }
        } else {
          // The helper never returned a verified identity, so there is no inode to pin: an
          // unverifiable directory at the path is left alone rather than deleted
          // sight-unseen. Only an absent path counts as clean.
          removed = await lstat(stagingDir).then(
            () => false,
            (statError: NodeJS.ErrnoException) => statError.code === 'ENOENT',
          );
        }
        if (!removed || !parentIntact) {
          stagingReady = false;
          const report = new Error(
            `Download failed and the plaintext staging directory could not be fully removed: ${stagingDir}. ` +
              `Plaintext may remain; remove it manually. (${(error as Error).message})`,
          );
          report.cause = error;
          throw report;
        }
      }
    } finally {
      // The payload handle is released on EVERY failure exit — including the cleanup-
      // failure report thrown above, which previously bypassed the close entirely. Only
      // the pre-publication path truncates; after commit the staged inode IS the output.
      if (handle) await handle.close().catch(() => undefined);
      handle = undefined;
    }
    throw error;
  }
}

// Writes one chunk to the output stream, settling on the write callback, 'drain', 'error',
// premature 'close', or caller abort. Listeners are NOT removed the moment the promise
// settles: an aborted or drained write can still have a callback or 'error' emit outstanding
// (e.g. EPIPE), and stripping the 'error' listener first would surface it as an unhandled
// error. Every listener stays until the write callback reports back — the last possible
// terminal signal — then the whole set is removed on that macrotask. A write callback that
// reports an error schedules a deferred settle so a following 'error' emit (which Node
// delivers before setImmediate) is still absorbed, while a custom Writable that reports only
// through the callback still settles instead of hanging.
function writeChunk(output: Writable, chunk: Uint8Array, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    // writableClosed exists at runtime on Node Writables but is missing from older typings.
    const alreadyClosed =
      output.destroyed || (output as { writableClosed?: boolean }).writableClosed === true;
    if (alreadyClosed) {
      reject(new Error('Output stream is closed.'));
      return;
    }
    let settled = false;
    let drainRegistered = false;
    let drained = false;
    let abortRegistered = false;
    let writeReported = false;
    let deferredCleanup: NodeJS.Immediate | undefined;
    const cleanup = () => {
      if (deferredCleanup) clearImmediate(deferredCleanup);
      output.off('error', onError);
      output.off('close', onClose);
      if (drainRegistered) output.off('drain', onDrain);
      if (abortRegistered) signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => {
      finish(err);
      cleanup();
    };
    const onDrain = () => {
      drained = true;
      finish();
      // 'drain' means the buffer emptied; if the write callback already ran this was the
      // last outstanding signal, otherwise the callback path above cleans up.
      if (writeReported) cleanup();
    };
    const onClose = () => {
      finish(new Error('Output stream closed during download.'));
      cleanup();
    };
    const onAbort = () =>
      finish(signal ? abortError(signal) : new Error('The operation was aborted.'));
    output.once('error', onError);
    output.once('close', onClose);
    if (signal) {
      if (signal.aborted) {
        finish(abortError(signal));
        cleanup();
        return;
      }
      abortRegistered = true;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let ok: boolean;
    try {
      ok = output.write(chunk, (err) => {
        writeReported = true;
        if (err) {
          // The write failed: settle on the next macrotask so a same-tick 'error' emit is
          // absorbed by the still-attached listener first (Node emits it before immediates).
          if (!settled && deferredCleanup === undefined)
            deferredCleanup = setImmediate(() => {
              finish(err as Error);
              cleanup();
            });
          else deferredCleanup ??= setImmediate(cleanup);
          return;
        }
        finish();
        // Backpressured and 'drain' has not fired yet: that is still the outstanding terminal
        // signal, so the listeners stay until it arrives.
        if (!ok && !drained) return;
        cleanup();
      });
    } catch (err) {
      finish(err as Error);
      cleanup();
      return;
    }
    if (!ok) {
      drainRegistered = true;
      output.once('drain', onDrain);
    }
  });
}

export async function downloadShareToStream(
  shareUrl: string,
  output: Writable,
  options: { apiUrl?: string; signal?: AbortSignal; cipherTransport?: CipherTransport } = {},
) {
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  const share = await fetchPublicShare(
    parsed,
    options.signal,
    undefined,
    options.cipherTransport ?? defaultCipherTransport,
    options.apiUrl,
  );
  try {
    for await (const chunk of share.plaintext) {
      if (options.signal?.aborted) throw abortError(options.signal);
      await writeChunk(output, chunk, options.signal);
    }
  } catch (error) {
    // A rejected, failed, or aborted output must not leave the ciphertext body streaming.
    await share.cancel();
    throw error;
  }
}

// The inline-text path never returns more than this; callers may only tighten the cap.
const MAX_INLINE_TEXT_BYTES = 1024 * 1024;

export async function downloadShareToText(
  shareUrl: string,
  options: {
    apiUrl?: string;
    signal?: AbortSignal;
    maxBytes?: number;
    cipherTransport?: CipherTransport;
  } = {},
) {
  const maxBytes = options.maxBytes ?? MAX_INLINE_TEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_INLINE_TEXT_BYTES)
    throw new Error(
      `maxBytes must be a nonnegative safe integer no larger than ${MAX_INLINE_TEXT_BYTES}.`,
    );
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  const shareTrusted = shareOriginTrust(parsed, options.apiUrl);
  // Check size with metadataOnly=1 first so oversized inline shares fail before authorizing download egress.
  const metaEndpoint = `${parsed.origin}/api/shares/${encodeURIComponent(parsed.shareId)}?metadataOnly=1`;
  const metaUrl = new URL(metaEndpoint);
  const precheck = await fetchShareMetadata(
    metaEndpoint,
    plainFetchAllowed(metaUrl, shareTrusted),
    shareTrusted && metaUrl.protocol === 'https:' ? { allowPrivateAddresses: true } : undefined,
    options.signal,
    options.cipherTransport ?? defaultCipherTransport,
  );
  const precheckBody = (await readJsonCapped(precheck, MAX_SHARE_METADATA_BYTES)) as {
    error?: { code?: string; message?: string };
    ciphertextSize?: number;
  };
  if (!precheck.ok) {
    throw new AgentDriveApiError(
      precheckBody.error?.code ?? 'share_error',
      precheck.status,
      precheckBody.error?.message ?? `Share download failed (${precheck.status}).`,
    );
  }
  if (
    typeof precheckBody.ciphertextSize === 'number' &&
    plaintextSize(precheckBody.ciphertextSize) > maxBytes
  ) {
    throw new Error('Binary or large output requires --output.');
  }
  // fetchPublicShare rejects the authoritative ciphertextSize against maxBytes before the
  // ciphertext GET starts, even when the metadataOnly precheck reported a smaller size.
  const share = await fetchPublicShare(
    parsed,
    options.signal,
    maxBytes,
    options.cipherTransport ?? defaultCipherTransport,
    options.apiUrl,
  );
  const { plaintext } = share;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of plaintext) {
    length += chunk.byteLength;
    if (length > maxBytes) throw new Error('Binary or large output requires --output.');
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Binary output requires --output.');
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) {
    throw new Error('Binary output requires --output.');
  }
  return text;
}
