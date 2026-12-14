// File request links: helpers shared by the /r/<id> sender page and the API. The sender seals
// each file with the existing ADRV v1 body format and envelope v2 (trace inbox); nothing here
// defines a new primitive. See docs/plans/file-requests.md.
import { encodeBase64Url, decodeBase64Url } from '../../../../packages/agent-drive/src/crypto';
import { encryptedSize, sealStream } from '../../../../packages/agent-drive/src/crypto-format';
import { sealFileKeyToInbox } from '../../../../packages/agent-drive/src/trace-inbox';

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;
export const MAX_REQUEST_NAME_LENGTH = 120;
const MiB = 1024 * 1024;
/** Defaults and caps for one link. File sizes are plaintext; the total counts stored ciphertext. */
export const REQUEST_LIMITS = {
  maxFiles: { default: 20, max: 1000 },
  maxFileBytes: { default: 100 * MiB, max: 4 * 1024 * MiB },
  maxTotalBytes: { default: 1024 * MiB, max: 50 * 1024 * MiB },
} as const;

/**
 * The inbox public key from a fragment that is exactly `#p=<87 characters>`, or null. Any other
 * or repeated parameter is refused, so nothing can place a different key ahead of the real one.
 */
export function parseRequestFragment(hash: string) {
  const value = /^#?p=([A-Za-z0-9_-]{87})$/u.exec(hash)?.[1];
  if (!value) return null;
  try {
    const bytes = decodeBase64Url(value);
    return bytes.length === 65 && bytes[0] === 4 ? value : null;
  } catch {
    return null;
  }
}

/**
 * The single path segment an upload is stored under. Keeps only the last segment of whatever the
 * browser reports, drops control characters, separators and leading dots, and never returns
 * `.`/`..` or an empty name. Server-side, this is the only name ever joined to the folder.
 */
export function sanitizeRequestFileName(name: string) {
  const last = String(name).normalize('NFC').split(/[/\\]/u).pop() ?? '';
  // Leading whitespace and dots go together, so no trim can expose another dot: the result never
  // starts with `.` (no `.`, `..`, hidden names or `.agent-drive`).
  const strip = (value: string) => value.replace(/^[\s.]+/u, '').trimEnd();
  let clean = strip(
    last.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, ''),
  );
  if (Array.from(clean).length > MAX_REQUEST_NAME_LENGTH) {
    const chars = Array.from(clean);
    const dot = clean.lastIndexOf('.');
    const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : '';
    clean = strip(chars.slice(0, MAX_REQUEST_NAME_LENGTH - Array.from(ext).length).join('') + ext);
  }
  return clean || 'file';
}

export type RequestInbox = { driveId: string; keyId: string; publicKey: string };

/** Encrypts one file for the drive's inbox. The file key never leaves this function. */
export async function sealRequestFile(file: Blob, inbox: RequestInbox) {
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  try {
    const key = await crypto.subtle.importKey('raw', fileKey, 'AES-GCM', false, ['encrypt']);
    const wrappedKey = await sealFileKeyToInbox(encodeBase64Url(fileKey), inbox);
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const source = file.stream() as unknown as AsyncIterable<Uint8Array>;
    for await (const frame of sealStream(
      source,
      file.size,
      key,
      crypto.getRandomValues(new Uint8Array(8)),
    ))
      parts.push(frame as Uint8Array<ArrayBuffer>);
    const ciphertext = new Blob(parts);
    if (ciphertext.size !== encryptedSize(file.size))
      throw new Error('The encrypted file has an unexpected size.');
    return { ciphertext, ciphertextSize: ciphertext.size, wrappedKey };
  } finally {
    fileKey.fill(0);
  }
}
