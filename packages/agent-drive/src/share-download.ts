import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, rename, rm, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import { decodeDriveKey, decryptWithFileKeyStream } from './crypto.js';
import { plaintextSize } from './crypto-format.js';
import { DEFAULT_API_URL } from './config.js';
import { AgentDriveApiError, readJsonCapped, validateUrl } from './client.js';
import {
  assertDestinationUnchanged,
  destinationStat,
  type DestinationSnapshot,
} from './node-transfer.js';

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
  // Only global unicast (2000::/3) is a plausible public destination; reserved IETF space
  // outside it (e.g. 200::/8, 4000::/3) fails closed.
  return (g0 & 0xe000) === 0x2000;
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

async function fetchPublicShare(
  parsed: ParsedShareUrl,
  signal?: AbortSignal,
  maxPlaintextBytes?: number,
) {
  const endpoint = `${parsed.origin}/api/shares/${encodeURIComponent(parsed.shareId)}`;
  const metaResponse = await fetch(endpoint, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    ...(signal ? { signal } : {}),
  });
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
  // The ciphertext URL is server-supplied and may point at a distinct presigned storage origin:
  // HTTPS is allowed anywhere public, while plaintext HTTP is allowed only for exact loopback
  // origins, and only when the share origin itself is a loopback development server — a remote
  // share must never downgrade to HTTP. URL parsing validates the string as given; it does not
  // resolve DNS, so it cannot by itself prevent DNS rebinding.
  const cipherUrl = validateUrl(body.downloadUrl, false);
  const shareIsHttpLoopback = new URL(parsed.origin).protocol === 'http:';
  if (cipherUrl.protocol === 'http:' && !shareIsHttpLoopback)
    throw new Error('Share download URL must use HTTPS.');
  // A distinct HTTPS storage origin must be a public destination: private/loopback/link-local/
  // unspecified/multicast/reserved IP literals and local hostname forms are rejected before
  // ciphertext egress. The share origin itself is exempt because it is the origin the user
  // configured. DNS rebinding remains possible — this checks the URL literal only.
  if (
    cipherUrl.protocol === 'https:' &&
    cipherUrl.origin !== parsed.origin &&
    !isPublicDownloadHost(cipherUrl.hostname)
  )
    throw new Error('Share download URL must use a public HTTPS origin.');
  // Validate the declared ciphertext size — and therefore the plaintext bound — before any
  // ciphertext bytes are fetched.
  const expectedPlaintextBytes = plaintextSize(body.ciphertextSize);
  if (maxPlaintextBytes !== undefined && expectedPlaintextBytes > maxPlaintextBytes)
    throw new Error('Binary or large output requires --output.');
  const cipherResponse = await fetch(cipherUrl, {
    method: 'GET',
    redirect: 'error',
    ...(signal ? { signal } : {}),
  });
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
    } catch (error) {
      throw new Error(
        `Output directory does not support atomic no-replace publication: ${directory} (${(error as Error).message})`,
      );
    }
  } finally {
    if (created) await rm(probe, { force: true }).catch(() => undefined);
    await rm(probeLink, { force: true }).catch(() => undefined);
  }
}

export async function downloadShareToFile(
  shareUrl: string,
  outputPath: string,
  options: { overwrite?: boolean; apiUrl?: string; signal?: AbortSignal } = {},
) {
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
  const assertParentUnchanged = async () => {
    const [real, current] = await Promise.all([
      realpath(outputDirectory).catch(() => undefined),
      stat(parentReal).catch(() => undefined),
    ]);
    if (
      real !== parentReal ||
      current === undefined ||
      current.dev !== parentInfo.dev ||
      current.ino !== parentInfo.ino
    )
      throw parentChangedError(outputDirectory);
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
  // Publication is a no-replace hard link unless overwriting an existing regular file. Probe
  // link support now so unsupported filesystems fail before ciphertext egress.
  const willPublishByLink = !(overwrite && expectedDestination);
  if (willPublishByLink) await assertHardLinkSupported(parentReal);
  const share = await fetchPublicShare(parsed, options.signal);
  // The temporary file lives in the destination directory so publication stays on one
  // filesystem; it is private (0600) and created with O_EXCL|O_NOFOLLOW.
  const tempPath = join(parentReal, `.agent-drive-share-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let created = false;
  try {
    await assertParentUnchanged();
    await assertDestinationUnchanged(destinationPath, expectedDestination);
    handle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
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
    await handle.close();
    handle = undefined;
    if (options.signal?.aborted) throw abortError(options.signal);
    await assertParentUnchanged();
    // Recheck immediately before publication; rename still cannot atomically compare-and-swap,
    // so a swap landing in this window remains a residual race.
    await assertDestinationUnchanged(destinationPath, expectedDestination);
    if (overwrite && expectedDestination) {
      await rename(tempPath, destinationPath);
    } else {
      // A hard link publishes a new file without replacing a path created during the download.
      await link(tempPath, destinationPath);
      created = false;
      try {
        await rm(tempPath);
      } catch (cleanupError) {
        return {
          name: share.metadata.name,
          path: outputPath,
          bytes: bytesWritten,
          expiresAt: share.metadata.expiresAt,
          cleanupWarning: `Downloaded file was published to ${outputPath}, but removing the temporary file ${tempPath} failed: ${(cleanupError as Error).message}`,
        };
      }
    }
    created = false;
    return {
      name: share.metadata.name,
      path: outputPath,
      bytes: bytesWritten,
      expiresAt: share.metadata.expiresAt,
    };
  } catch (error) {
    await share.cancel();
    if (handle) await handle.close().catch(() => undefined);
    if (created) {
      try {
        await rm(tempPath, { force: true });
      } catch (cleanupError) {
        // The download already failed; if the plaintext temp file also cannot be removed
        // (for example the parent directory was swapped mid-download), say so explicitly
        // rather than leaving an unexplained private file behind. The primary failure is
        // preserved as the cause.
        const report = new Error(
          `Download failed and the plaintext temporary file could not be removed: ${tempPath}. ` +
            `Remove it manually. (${(error as Error).message})`,
        );
        report.cause = error;
        throw report;
      }
    }
    throw error;
  }
}

// Writes one chunk to the output stream, settling on the write callback, 'drain', 'error',
// premature 'close', or caller abort — whichever comes first — and removing every listener on
// every terminal path. A write callback that reports an error does not settle immediately:
// Node streams also emit 'error' for the same failure, and settling first would strip the
// listener before that emit. The callback error is kept as a fallback so a custom Writable
// that reports only through the callback still settles on the next macrotask instead of
// hanging.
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
    let abortRegistered = false;
    let callbackErrorFallback: NodeJS.Immediate | undefined;
    const finish = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      if (callbackErrorFallback) clearImmediate(callbackErrorFallback);
      output.off('error', onError);
      output.off('close', onClose);
      if (drainRegistered) output.off('drain', onDrain);
      if (abortRegistered) signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => finish(err);
    const onDrain = () => finish();
    const onClose = () => finish(new Error('Output stream closed during download.'));
    const onAbort = () =>
      finish(signal ? abortError(signal) : new Error('The operation was aborted.'));
    output.once('error', onError);
    output.once('close', onClose);
    if (signal) {
      if (signal.aborted) {
        finish(abortError(signal));
        return;
      }
      abortRegistered = true;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let ok: boolean;
    try {
      ok = output.write(chunk, (err) => {
        if (err) {
          if (!settled && callbackErrorFallback === undefined)
            callbackErrorFallback = setImmediate(() => finish(err as Error));
          return;
        }
        if (ok) finish();
      });
    } catch (err) {
      finish(err as Error);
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
  options: { apiUrl?: string; signal?: AbortSignal } = {},
) {
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  const share = await fetchPublicShare(parsed, options.signal);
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
  options: { apiUrl?: string; signal?: AbortSignal; maxBytes?: number } = {},
) {
  const maxBytes = options.maxBytes ?? MAX_INLINE_TEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_INLINE_TEXT_BYTES)
    throw new Error(
      `maxBytes must be a nonnegative safe integer no larger than ${MAX_INLINE_TEXT_BYTES}.`,
    );
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  // Check size with metadataOnly=1 first so oversized inline shares fail before authorizing download egress.
  const metaEndpoint = `${parsed.origin}/api/shares/${encodeURIComponent(parsed.shareId)}?metadataOnly=1`;
  const precheck = await fetch(metaEndpoint, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    ...(options.signal ? { signal: options.signal } : {}),
  });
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
  const share = await fetchPublicShare(parsed, options.signal, maxBytes);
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
