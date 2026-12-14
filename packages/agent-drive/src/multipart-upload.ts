/**
 * Resumable large uploads: ciphertext goes up in fixed-size parts of one S3 multipart upload.
 * Each part is held in memory until storage accepts it, so a dropped connection or failed part
 * is retried with the exact same bytes; nothing is re-encrypted and no key touches disk.
 */
import { AgentDriveApiError } from './client.js';

/** Ciphertext above this size uses a multipart upload instead of one PUT. */
export const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
/** Every part but the last is exactly this size (R2 requires equal-sized parts). */
export const PART_BYTES = 8 * 1024 * 1024;
/** A single PUT expected to run longer than this also goes part by part (slow `--limit-rate`). */
export const SINGLE_PUT_MAX_SECONDS = 300;
const MAX_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 30_000;

export type PartTarget = { uploadId: string; uploadUrl: string };
export type UploadedPart = { partNumber: number; etag: string };

export type MultipartDeps = {
  /** Fresh presigned URL for one part; starts the multipart upload when uploadId is undefined. */
  requestPart: (partNumber: number, uploadId: string | undefined) => Promise<PartTarget>;
  /** PUT one part's bytes to the URL and return the storage ETag. */
  sendPart: (uploadUrl: string, bytes: Uint8Array) => Promise<string>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
};

/** Re-chunks a byte stream into `partBytes`-sized parts; only the last may be shorter. */
export async function* splitParts(
  source: AsyncIterable<Uint8Array>,
  partBytes = PART_BYTES,
): AsyncGenerator<Uint8Array> {
  let part = new Uint8Array(partBytes);
  let filled = 0;
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const take = Math.min(partBytes - filled, chunk.byteLength - offset);
      part.set(chunk.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === partBytes) {
        yield part;
        part = new Uint8Array(partBytes);
        filled = 0;
      }
    }
  }
  if (filled > 0) yield part.subarray(0, filled);
}

/** True when the failure may pass: network errors, storage errors, 408, 429 and 5xx API errors. */
function retryable(error: unknown) {
  if (error instanceof AgentDriveApiError)
    return (
      error.code === 'storage_error' ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500
    );
  return !(error instanceof Error && error.name === 'AbortError');
}

function backoffMs(attempt: number, error: unknown) {
  const exponential = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempt - 1));
  const retryAfter =
    error instanceof AgentDriveApiError && error.retryAfter ? error.retryAfter * 1000 : 0;
  return Math.max(exponential, retryAfter);
}

function abortReason(signal: AbortSignal) {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function defaultSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Uploads `source` part by part into the multipart upload `uploadId` (or a new one), retrying a
 * failed part with backoff using the same buffered bytes and a freshly presigned URL. Each part
 * request also keeps the server-side intent from expiring. Returns the ETags to complete with.
 */
export async function uploadParts(
  source: AsyncIterable<Uint8Array>,
  deps: MultipartDeps,
  options: { uploadId?: string; partBytes?: number } = {},
) {
  let uploadId = options.uploadId;
  const parts: UploadedPart[] = [];
  let partNumber = 0;
  for await (const bytes of splitParts(source, options.partBytes ?? PART_BYTES)) {
    partNumber += 1;
    const etag = await withRetry(async () => {
      const target = await deps.requestPart(partNumber, uploadId);
      uploadId ??= target.uploadId;
      return deps.sendPart(target.uploadUrl, bytes);
    }, deps);
    parts.push({ partNumber, etag });
  }
  if (uploadId === undefined || parts.length === 0)
    throw new AgentDriveApiError('storage_error', 502, 'The multipart upload had no parts.');
  return { uploadId, parts };
}

/** Runs `attempt` until it succeeds, with backoff, while the failure is retryable. */
export async function withRetry<T>(
  attempt: () => Promise<T>,
  deps: Pick<MultipartDeps, 'sleep' | 'signal'>,
): Promise<T> {
  const sleep = deps.sleep ?? defaultSleep;
  for (let tries = 1; ; tries++) {
    if (deps.signal?.aborted) throw abortReason(deps.signal);
    try {
      return await attempt();
    } catch (error) {
      if (deps.signal?.aborted) throw abortReason(deps.signal);
      if (tries >= MAX_ATTEMPTS || !retryable(error)) throw error;
      await sleep(backoffMs(tries, error), deps.signal);
    }
  }
}
