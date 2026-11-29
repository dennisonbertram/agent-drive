import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import { decodeDriveKey, decryptWithFileKeyStream } from './crypto.js';
import { plaintextSize } from './crypto-format.js';
import { DEFAULT_API_URL } from './config.js';
import { AgentDriveApiError } from './client.js';

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;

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
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Invalid share URL. Expected https://<host>/s/<shareId>#k=<key>.');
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
    origin = new URL(fallbackApiUrl).origin;
    shareId = rawId;
    fragment = rawFragment;
  }
  const params = new URLSearchParams(fragment);
  const fileKey = params.get('k')?.trim() ?? '';
  if (!fileKey) throw new Error('Share URL is missing the decryption key fragment (#k=<key>).');
  // Validate key format eagerly before any network call.
  decodeDriveKey(fileKey);
  return { origin, shareId, fileKey };
}

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value) yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchPublicShare(parsed: ParsedShareUrl, signal?: AbortSignal) {
  const endpoint = `${parsed.origin}/api/shares/${encodeURIComponent(parsed.shareId)}`;
  const metaResponse = await fetch(endpoint, {
    method: 'GET',
    headers: { accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  const body = (await metaResponse.json().catch(() => ({}))) as {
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
  const cipherResponse = await fetch(body.downloadUrl, {
    method: 'GET',
    ...(signal ? { signal } : {}),
  });
  if (!cipherResponse.ok || !cipherResponse.body) {
    throw new Error(`Could not download shared ciphertext (${cipherResponse.status}).`);
  }
  const expectedPlaintextBytes = plaintextSize(body.ciphertextSize);
  const plaintext = decryptWithFileKeyStream(
    streamChunks(cipherResponse.body),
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
  };
}

export async function downloadShareToFile(
  shareUrl: string,
  outputPath: string,
  options: { overwrite?: boolean; apiUrl?: string; signal?: AbortSignal } = {},
) {
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  const existing = await lstat(outputPath).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? null : Promise.reject(error),
  );
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile())
      throw new Error(`Refusing to write to non-file destination: ${outputPath}`);
    if (!options.overwrite)
      throw new Error(
        `Output already exists: ${outputPath} (use --output ${outputPath} to overwrite)`,
      );
  }
  const { metadata, plaintext } = await fetchPublicShare(parsed, options.signal);
  const tempPath = join(dirname(outputPath), `.agent-drive-share-${randomUUID()}.tmp`);
  const handle = await open(
    tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  let bytesWritten = 0;
  try {
    for await (const chunk of plaintext) {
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
    await rename(tempPath, outputPath);
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  return {
    name: metadata.name,
    path: outputPath,
    bytes: bytesWritten,
    expiresAt: metadata.expiresAt,
  };
}

export async function downloadShareToStream(
  shareUrl: string,
  output: Writable,
  options: { apiUrl?: string; signal?: AbortSignal } = {},
) {
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  const { plaintext } = await fetchPublicShare(parsed, options.signal);
  for await (const chunk of plaintext) {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      output.once('error', onError);
      const ok = output.write(chunk, (err) => {
        output.off('error', onError);
        if (err) reject(err);
        else if (ok) resolve();
      });
      if (!ok) {
        output.once('drain', () => {
          output.off('error', onError);
          resolve();
        });
      }
    });
  }
}

export async function downloadShareToText(
  shareUrl: string,
  options: { apiUrl?: string; signal?: AbortSignal; maxBytes?: number } = {},
) {
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const parsed = parseShareUrl(shareUrl, options.apiUrl);
  // Check size with metadataOnly=1 first so oversized inline shares fail before authorizing download egress.
  const metaEndpoint = `${parsed.origin}/api/shares/${encodeURIComponent(parsed.shareId)}?metadataOnly=1`;
  const precheck = await fetch(metaEndpoint, {
    method: 'GET',
    headers: { accept: 'application/json' },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const precheckBody = (await precheck.json().catch(() => ({}))) as {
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
  const { metadata, plaintext } = await fetchPublicShare(parsed, options.signal);
  if (metadata.plaintextBytes > maxBytes) {
    throw new Error('Binary or large output requires --output.');
  }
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
