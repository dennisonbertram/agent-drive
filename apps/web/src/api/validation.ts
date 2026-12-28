import { createPublicKey } from 'node:crypto';
import { isIP } from 'node:net';
import { ApiError } from './errors';

export const MAX_BODY_BYTES = 256 * 1024;
// Percent-encoding can expand a 1024-character Unicode path to 9216 characters.
export const MAX_QUERY_LENGTH = 16 * 1024;
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
export const MAX_PAGE_SIZE = 100;
// A folder cursor holds one path of up to 1,024 characters (3 bytes each in UTF-8), base64url.
export const MAX_CHILD_CURSOR = 6144;

export function secureTransportAllowed(protocol: string, environment: string | undefined) {
  return environment !== 'production' || protocol === 'https:';
}

/**
 * The client address for rate limiting and audit hashing. Only Vercel's own
 * ingress may vouch for `x-forwarded-for`: it overwrites the header with the
 * client's public IP, so a single syntactically valid address is trustworthy
 * there. On any other runtime (self-hosted, a proxy chain, a test harness) the
 * header is caller-supplied and proves nothing, so every request shares the
 * coarse 'unknown' bucket. If a proxy is ever placed in front of Vercel its
 * overwrite contract must be configured and verified before trusting the
 * header — never pick an arbitrary leftmost element of a list, and never
 * invent a trusted custom header.
 */
export function trustedClientAddress(headers: Headers) {
  if (process.env.VERCEL !== '1') return 'unknown';
  const value = headers.get('x-forwarded-for')?.trim();
  if (!value || value.includes(',')) return 'unknown';
  return isIP(value) ? value : 'unknown';
}

/**
 * Off Vercel every caller shares the 'unknown' address, so a per-address budget
 * would become one small global limit. The shared bucket gets a larger, explicit
 * budget instead; the spoofable header is still ignored.
 */
export function addressBudget(address: string, perAddress: number) {
  return address === 'unknown' ? perAddress * 25 : perAddress;
}

export function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError('validation_error', 'The JSON body must be an object.');
  }
  return value as Record<string, unknown>;
}

export async function readBoundedBodyBytes(
  request: Request,
  tooLargeMessage = 'The JSON body is too large.',
  readErrorMessage = 'The JSON body could not be read.',
): Promise<Uint8Array> {
  const contentLength = Number(request.headers.get('content-length') ?? 0);
  if (contentLength > MAX_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    throw new ApiError('validation_error', tooLargeMessage);
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new ApiError('validation_error', tooLargeMessage);
      }
      chunks.push(value);
    }
  } catch {
    if (reader && length > MAX_BODY_BYTES) {
      throw new ApiError('validation_error', tooLargeMessage);
    }
    throw new ApiError('validation_error', readErrorMessage);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBodyBytes(request);
  try {
    return objectBody(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    throw new ApiError('validation_error', 'The request body must be valid JSON.');
  }
}

export function stringField(
  body: Record<string, unknown>,
  name: string,
  options: { required?: boolean; max?: number } = {},
): string | undefined {
  const value = body[name];
  if (value === undefined && !options.required) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError('validation_error', `${name} must be a non-empty string.`);
  }
  const max = options.max ?? 256;
  if (value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ApiError('validation_error', `${name} is too long or contains control characters.`);
  }
  return value;
}

// The internal agent behind the web console. No client may choose this name or receive a key for it.
export const CONSOLE_AGENT_NAME = '__console__';

// Names starting with '__' are reserved for internal agents and may not be chosen by clients.
export function isReservedAgentName(name: string) {
  return name.trim().startsWith('__');
}

export const RESERVED_AGENT_NAME_MESSAGE = 'Names starting with two underscores are reserved.';

// Control characters, and format characters such as bidi overrides, that can disguise a name
// on the approval page. A zero-width joiner between two emoji is allowed: it makes one emoji.
export function hasDisguisingCharacters(name: string) {
  const joinedEmoji =
    /(?<=\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]?)\u200D(?=\p{Extended_Pictographic})/gu;
  return /[\p{Cc}\p{Cf}]/u.test(name.replace(joinedEmoji, ''));
}

export function optionalString(body: Record<string, unknown>, name: string, max = 256) {
  const value = body[name];
  if (value === undefined || value === null) return undefined;
  return stringField(body, name, { max });
}

export function uuid(value: string | undefined, name: string): string {
  if (
    !value ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  ) {
    throw new ApiError('validation_error', `${name} must be a UUID.`);
  }
  return value;
}

export function canonicalPath(value: unknown, name = 'path'): string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 1024) {
    throw new ApiError('validation_error', `${name} must be an absolute POSIX path.`);
  }
  if (
    !value.startsWith('/') ||
    value.includes('\u0000') ||
    value.includes('\\') ||
    value.includes('//') ||
    value.endsWith('/') ||
    value
      .split('/')
      .some((part, index) => index > 0 && (part === '.' || part === '..' || part === ''))
  ) {
    throw new ApiError('validation_error', `${name} must be a canonical absolute POSIX path.`);
  }
  return value;
}

export function prefix(value: string | null): string {
  if (!value) return '';
  if (value === '/') return '/';
  if (
    !value.startsWith('/') ||
    value.length > 1024 ||
    value.includes('\u0000') ||
    value.includes('//') ||
    value.includes('\\')
  ) {
    throw new ApiError('validation_error', 'prefix must be a canonical absolute POSIX prefix.');
  }
  return value.endsWith('/') ? value : `${value}/`;
}

export function tags(body: Record<string, unknown>): string[] {
  const value = body.tags;
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    value.some(
      (item) =>
        typeof item !== 'string' ||
        item.length === 0 ||
        item.length > 64 ||
        item.includes('\u0000'),
    )
  ) {
    throw new ApiError('validation_error', 'tags must contain at most 32 short strings.');
  }
  return [...new Set(value as string[])];
}

export function writePaths(body: Record<string, unknown>): string[] {
  const value = body.writePaths;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16)
    throw new ApiError('validation_error', 'writePaths must contain at most 16 paths.');
  return [...new Set(value.map((item) => canonicalPath(item, 'writePaths')))];
}

/**
 * A key may hand out only what it holds. Needs `delegate`; never grants manage or delegate;
 * a path-restricted caller must name write paths inside its own. Not applied to manage callers.
 */
export function assertDelegation(
  auth: { driveIds: string[]; scopes: string[]; writePaths: string[] },
  requested: { driveIds: string[]; scopes: string[]; writePaths: string[] },
) {
  if (!auth.scopes.includes('delegate'))
    throw new ApiError('permission_denied', 'The API key needs the delegate scope.');
  const grantable = ['read', 'write', 'delete', 'share'];
  const ok =
    requested.driveIds.every((id) => auth.driveIds.includes(id)) &&
    requested.scopes.every((s) => grantable.includes(s) && auth.scopes.includes(s)) &&
    (auth.writePaths.length === 0 ||
      (requested.writePaths.length > 0 &&
        requested.writePaths.every((p) => withinWritePaths(auth.writePaths, p))));
  if (!ok) throw new ApiError('permission_denied', 'A key cannot grant more than it holds.');
}

/** An empty list means no restriction. A path matches itself and anything beneath it. */
export function withinWritePaths(paths: string[], path: string) {
  return paths.length === 0 || paths.some((p) => path === p || path.startsWith(`${p}/`));
}

export function boundedSize(value: unknown, name: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > MAX_UPLOAD_BYTES
  ) {
    throw new ApiError('validation_error', `${name} must be a positive bounded integer.`);
  }
  return value;
}

export function page(url: URL) {
  const parsed = Number(url.searchParams.get('limit') ?? 50);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw new ApiError('validation_error', `limit must be between 1 and ${MAX_PAGE_SIZE}.`);
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor && cursor.length > MAX_CHILD_CURSOR)
    throw new ApiError('validation_error', 'cursor is too long.');
  return { limit: parsed, cursor: cursor ?? undefined };
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export type CursorPayload = { value: string; id: string };

export function decodeCursor(
  value: string | undefined,
  kind: 'name' | 'path' | 'timestamp' | 'share' | 'seq' | 'child',
  childSort: ListSort = 'path',
): (CursorPayload & { bind?: string }) | undefined {
  if (!value) return undefined;
  if (value.length > (kind === 'child' ? MAX_CHILD_CURSOR : 2048))
    throw new ApiError('validation_error', 'cursor is too long.');
  try {
    if (kind === 'child') return decodeChildCursor(value, childSort);
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.toString('base64url') !== value) throw new Error('non-canonical cursor');
    const parsed: unknown = JSON.parse(decoded.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('invalid cursor');
    const record = parsed as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      typeof record.value !== 'string' ||
      record.value.length === 0 ||
      record.value.length > (kind === 'path' ? 1024 : 128) ||
      // Postgres text parameters cannot hold NUL; a forged cursor must not reach one as a 500.
      record.value.includes('\u0000') ||
      typeof record.id !== 'string' ||
      !(kind === 'share'
        ? /^[A-Za-z0-9_-]{22}$/u.test(record.id)
        : /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
            record.id,
          ))
    ) {
      throw new Error('invalid cursor');
    }
    if (kind === 'path') canonicalPath(record.value, 'cursor path');
    if ((kind === 'timestamp' || kind === 'share') && Number.isNaN(Date.parse(record.value)))
      throw new Error('invalid timestamp');
    if (kind === 'seq') {
      if (!/^\d{1,19}$/u.test(record.value)) throw new Error('invalid seq');
      const seq = BigInt(record.value);
      if (seq < 1n || seq > 9223372036854775807n) throw new Error('seq out of range');
    }
    return { value: record.value, id: record.id };
  } catch {
    throw new ApiError('validation_error', 'cursor is invalid.');
  }
}

export type ListSort = 'path' | 'modified';

export function listSort(value: string | null): ListSort {
  if (value === null || value === 'path') return 'path';
  if (value === 'modified') return 'modified';
  throw new ApiError('validation_error', 'sort must be path or modified.');
}

export function listDelimiter(value: string | null): boolean {
  if (value === null) return false;
  if (value === '/') return true;
  throw new ApiError('validation_error', 'delimiter must be /.');
}

// Strict microsecond ISO timestamp as written by the list queries; impossible dates fail.
export function isoMicros(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u.test(value)) return false;
  const ms = `${value.slice(0, 23)}Z`;
  const time = Date.parse(ms);
  return !Number.isNaN(time) && new Date(time).toISOString() === ms;
}

// Folder-listing cursor {k: child key, t?: created_at (modified sort), b: binding hash of drive,
// folder and sort}. The key is stored once. A cursor from the other sort fails here; one from
// another drive or folder fails the binding check in the handler.
function decodeChildCursor(value: string, sort: ListSort) {
  const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const record = parsed as Record<string, unknown>;
  if (
    Buffer.from(value, 'base64url').toString('base64url') !== value ||
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(record).length !== (sort === 'modified' ? 3 : 2) ||
    typeof record.k !== 'string' ||
    !record.k.startsWith('/') ||
    record.k.length > 1025 ||
    record.k.includes('\u0000') ||
    typeof record.b !== 'string' ||
    !/^[A-Za-z0-9_-]{16}$/u.test(record.b) ||
    (sort === 'modified' && (typeof record.t !== 'string' || !isoMicros(record.t)))
  )
    throw new Error('invalid cursor');
  return {
    value: sort === 'modified' ? (record.t as string) : record.k,
    id: record.k,
    bind: record.b,
  };
}

export function escapedLike(value: string): string {
  if (value.length > 128) throw new ApiError('validation_error', 'q is too long.');
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`;
}

export function escapeLikeLiteral(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function queryValue(url: URL, name: string, max = 256) {
  const value = url.searchParams.get(name);
  if (value !== null && (value.length > max || value.includes('\u0000'))) {
    throw new ApiError('validation_error', `${name} is too long or invalid.`);
  }
  return value;
}

function canonicalBytes(value: unknown, name: string, maxChars = 1024): Buffer {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars)
    throw new ApiError('validation_error', `${name} must be unpadded base64url.`);
  const bytes = Buffer.from(value, 'base64url');
  if (!/^[A-Za-z0-9_-]+$/u.test(value) || bytes.toString('base64url') !== value)
    throw new ApiError('validation_error', `${name} must be canonical unpadded base64url.`);
  return bytes;
}

/** Rejects fields outside `allowed`. The server stores opaque records and only checks structure. */
export function onlyFields(body: Record<string, unknown>, allowed: string[], name = 'body') {
  const unknown = Object.keys(body).find((field) => !allowed.includes(field));
  if (unknown !== undefined)
    throw new ApiError('validation_error', `Unknown field in ${name}: ${unknown.slice(0, 64)}.`);
}

/**
 * A raw uncompressed P-256 point: 65 bytes starting with 0x04, and really on the curve — the
 * browser's WebCrypto import enforces the same, so an off-curve point could never be opened.
 */
export function ecPointField(value: unknown, name: string): string {
  const bytes = canonicalBytes(value, name);
  if (bytes.length !== 65 || bytes[0] !== 4)
    throw new ApiError('validation_error', `${name} must be a 65-byte uncompressed point.`);
  try {
    createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: bytes.subarray(1, 33).toString('base64url'),
        y: bytes.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
  } catch {
    throw new ApiError('validation_error', `${name} must be a valid P-256 point.`);
  }
  return value as string;
}

export function fixedBytesField(value: unknown, name: string, length: number): string {
  if (canonicalBytes(value, name).length !== length)
    throw new ApiError('validation_error', `${name} must be ${length} bytes.`);
  return value as string;
}

/** Wrapped account private key, format 1: 0x01 || iv(12) || ciphertext with tag (16 + 32..256). */
export function wrappedPrivateKeyField(value: unknown, name = 'wrappedPrivateKey'): string {
  const bytes = canonicalBytes(value, name);
  if (bytes[0] !== 1 || bytes.length < 1 + 12 + 16 + 32 || bytes.length > 1 + 12 + 16 + 256)
    throw new ApiError('validation_error', `${name} has an invalid format or length.`);
  return value as string;
}

export const ACCOUNT_KEY_KDF_NAME = 'PBKDF2-SHA256';

export function kdfField(value: unknown) {
  const kdf = objectBody(value);
  onlyFields(kdf, ['name', 'iterations', 'salt'], 'kdf');
  if (kdf.name !== ACCOUNT_KEY_KDF_NAME)
    throw new ApiError('validation_error', `kdf.name must be "${ACCOUNT_KEY_KDF_NAME}".`);
  const iterations = kdf.iterations;
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < 600_000 ||
    iterations > 2_000_000
  )
    throw new ApiError(
      'validation_error',
      'kdf.iterations must be an integer from 600000 to 2000000.',
    );
  return { iterations, salt: fixedBytesField(kdf.salt, 'kdf.salt', 16) };
}

/** Drive key sealed to the account key: { epk (65 bytes), iv (12), ct (43 + 16 tag) }. */
export function sealedSlotField(value: unknown) {
  const sealed = objectBody(value);
  onlyFields(sealed, ['epk', 'iv', 'ct'], 'sealed');
  return {
    epk: ecPointField(sealed.epk, 'sealed.epk'),
    iv: fixedBytesField(sealed.iv, 'sealed.iv', 12),
    ct: fixedBytesField(sealed.ct, 'sealed.ct', 59),
  };
}

export type PasskeyWrap = { credentialId: string; iv: string; ciphertext: string };

/**
 * Account private key wrapped under a WebAuthn PRF passkey: { credentialId (1..1023 bytes,
 * the WebAuthn credential-id bound), iv (12), ciphertext (AES-GCM-wrapped PKCS8, 48..272) }.
 * The server stores the wrap opaquely; the credential and key material never leave the browser.
 */
export function passkeyWrapField(value: unknown): PasskeyWrap {
  const passkey = objectBody(value);
  onlyFields(passkey, ['credentialId', 'iv', 'ciphertext'], 'passkey');
  // 1023 bytes is 1364 canonical base64url characters; the byte bound below is what counts.
  const credentialId = canonicalBytes(passkey.credentialId, 'passkey.credentialId', 1364);
  if (credentialId.length > 1023)
    throw new ApiError('validation_error', 'passkey.credentialId must be at most 1023 bytes.');
  // 272 bytes is 363 canonical base64url characters; 48 is the shortest wrapped PKCS8.
  const ciphertext = canonicalBytes(passkey.ciphertext, 'passkey.ciphertext', 363);
  if (ciphertext.length < 48)
    throw new ApiError('validation_error', 'passkey.ciphertext must be at least 48 bytes.');
  return {
    credentialId: passkey.credentialId as string,
    iv: fixedBytesField(passkey.iv, 'passkey.iv', 12),
    ciphertext: passkey.ciphertext as string,
  };
}

export function positiveRevision(value: unknown, name: string, nullable: boolean): number | null {
  if (value === null && nullable) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new ApiError(
      'validation_error',
      `${name} must be a positive integer${nullable ? ' or null' : ''}.`,
    );
  return value;
}
