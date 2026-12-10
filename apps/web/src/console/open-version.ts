import {
  decryptWithFileKeyStream,
  envelopeVersion,
  unwrapFileKey,
} from '../../../../packages/agent-drive/src/crypto.ts';
import type { TraceInboxRecord } from '../../../../packages/agent-drive/src/trace-inbox.ts';
import { validateDownloadUrl } from '../share/url';
import { MISSING_INBOX, inboxFor } from './share-link';

type Api = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;

/** Per-drive memo of the trace inbox request, so many opens fetch it once. */
export type InboxCache = Map<string, Promise<TraceInboxRecord | null>>;

export function loadInbox(api: Api, cache: InboxCache, driveId: string) {
  let pending = cache.get(driveId);
  if (!pending) {
    // The shared fetch is deliberately not bound to any caller's AbortSignal: one waiter's
    // abort must not reject the lookup another request is still awaiting. Each caller stops
    // waiting through `withAbort` instead.
    pending = api<{ inbox: TraceInboxRecord | null }>(
      `drives/${encodeURIComponent(driveId)}/trace-inbox`,
      'GET',
    ).then((result) => result.inbox);
    // A settled lookup is not remembered: a failed request is retried, and a resolved "no
    // inbox" must not hide an inbox created later — in this tab or another. Callers already
    // awaiting `pending` still share it, so in-flight deduplication is unaffected.
    pending.then(
      (record) => {
        if (record === null && cache.get(driveId) === pending) cache.delete(driveId);
      },
      () => {
        if (cache.get(driveId) === pending) cache.delete(driveId);
      },
    );
    cache.set(driveId, pending);
  }
  return pending;
}

/** Collect a verified stream only when the caller has a strict plaintext budget, such as Preview. */
export async function openVersion(
  api: Api,
  driveId: string,
  metadata: { wrappedKey: string; downloadUrl: string; ciphertextSize: number },
  key: string,
  inboxCache: InboxCache,
  maxPlaintextBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxPlaintextBytes) || maxPlaintextBytes < 0)
    throw new Error('The preview size limit is invalid.');
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const bytes of openVersionStream(api, driveId, metadata, key, inboxCache, signal)) {
      if (total + bytes.byteLength > maxPlaintextBytes) {
        bytes.fill(0);
        throw new Error('This file is too large to preview. Download it to view the full file.');
      }
      chunks.push(bytes);
      total += bytes.byteLength;
    }
    const plaintext = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      plaintext.set(chunk, offset);
      offset += chunk.byteLength;
      chunk.fill(0);
    }
    return plaintext;
  } catch (error) {
    for (const chunk of chunks) chunk.fill(0);
    throw error;
  }
}

async function* responseChunks(
  response: Response,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  const body = response.body;
  if (!body) throw new Error('This browser could not stream the encrypted file.');
  const reader = body.getReader();
  let complete = false;
  const cancel = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException('The download was canceled.', 'AbortError');
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new DOMException('The download was canceled.', 'AbortError');
      if (done) {
        complete = true;
        return;
      }
      if (value?.byteLength) yield value;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!complete) await reader.cancel(signal?.reason).catch(() => undefined);
    reader.releaseLock();
  }
}

function canceled(signal?: AbortSignal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The download was canceled.', 'AbortError');
}

/**
 * Awaits a shared lookup under the caller's signal: the cached promise itself cannot be
 * aborted for every waiter, so the loser of the race just stops waiting on it.
 */
function withAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  if (signal.aborted) return Promise.reject(canceled(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(canceled(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Streams an authenticated version to its caller without buffering the full ciphertext. */
export async function* openVersionStream(
  api: Api,
  driveId: string,
  metadata: { wrappedKey: string; downloadUrl: string; ciphertextSize: number },
  key: string,
  inboxCache: InboxCache,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  const url = validateDownloadUrl(metadata.downloadUrl);
  const expectedCiphertextBytes = Number(metadata.ciphertextSize);
  if (!Number.isSafeInteger(expectedCiphertextBytes) || expectedCiphertextBytes < 1)
    throw new Error('The encrypted file size is invalid. Reload the file list and try again.');

  // Start the v2 inbox request while ciphertext is arriving, as in openVersion.
  const pendingInbox =
    envelopeVersion(metadata.wrappedKey) === 2 ? loadInbox(api, inboxCache, driveId) : undefined;
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    });
  } catch {
    if (signal?.aborted) throw canceled(signal);
    throw new Error('The encrypted file could not be downloaded.');
  }
  if (!response.ok) {
    // This function still owns the body: nothing downstream will read it.
    await response.body?.cancel().catch(() => undefined);
    throw new Error('The encrypted file could not be downloaded.');
  }

  // Until responseChunks takes over below, this generator owns the response body: a failure
  // while resolving the inbox or unwrapping the key cancels it so the connection is not left
  // hanging. Once responseChunks iterates, its own finally owns the reader.
  let fileKey: string;
  try {
    let inbox;
    if (pendingInbox) {
      const record = await withAbort(pendingInbox, signal);
      if (!record) throw new Error(MISSING_INBOX);
      inbox = inboxFor(driveId, record);
    }
    fileKey = await unwrapFileKey(metadata.wrappedKey, key, inbox);
    if (signal?.aborted) throw canceled(signal);
  } catch (error) {
    await response.body?.cancel(signal?.reason).catch(() => undefined);
    throw error;
  }
  try {
    yield* decryptWithFileKeyStream(
      responseChunks(response, signal),
      fileKey,
      expectedCiphertextBytes,
    );
  } catch (error) {
    // If the decryptor failed before its first pull, responseChunks never took the body and
    // this generator still owns it. Once responseChunks iterated, its own finally already
    // cancelled the reader — a second cancel on a locked or settled body is a no-op.
    await response.body?.cancel(signal?.reason).catch(() => undefined);
    throw error;
  }
}
