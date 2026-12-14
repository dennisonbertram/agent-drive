/** Upload bandwidth cap (`--limit-rate` / AGENT_DRIVE_LIMIT_RATE): a token bucket in bytes. */

export const MIN_RATE = 16 * 1024;
export const MAX_RATE = 10 * 1024 ** 3;
const UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** Bytes sent per bucket withdrawal, so a slow cap still moves data several times a second. */
const SLICE_BYTES = 64 * 1024;

/** Parse "2m", "500k", "1.5g" or plain bytes into bytes per second. `name` labels the error. */
export function parseRate(text: string, name = '--limit-rate'): number {
  const match = /^(\d+(?:\.\d+)?)([kmg]?)$/iu.exec(text.trim());
  const bytes = match ? Math.floor(Number(match[1]) * UNITS[match[2]!.toLowerCase()]!) : NaN;
  if (!(bytes >= MIN_RATE && bytes <= MAX_RATE))
    throw new Error(
      `${name} must be an upload speed in bytes per second from 16k to 10g, such as 2m (got ${JSON.stringify(text)}).`,
    );
  return bytes;
}

export type RateClock = {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function abortReason(signal: AbortSignal) {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

const realClock: RateClock = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortReason(signal));
      const done = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const timer = setTimeout(done, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortReason(signal!));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

/**
 * One bucket per client caps the total upload rate of everything that client sends, including
 * concurrent uploads. Each `take` reserves its bytes up front (the balance may go negative) and
 * waits until the reservation is paid back, so concurrent callers queue fairly without a lock.
 * Bursts are bounded by `capacity` (an eighth of a second of rate, at least one slice).
 */
export class RateLimiter {
  private readonly capacity: number;
  private tokens: number;
  private last: number;

  constructor(
    readonly bytesPerSecond: number,
    private readonly clock: RateClock = realClock,
  ) {
    if (!(bytesPerSecond >= MIN_RATE && bytesPerSecond <= MAX_RATE))
      throw new RangeError('The upload rate is out of range.');
    this.capacity = Math.max(SLICE_BYTES, bytesPerSecond / 8);
    this.tokens = this.capacity;
    this.last = clock.now();
  }

  async take(bytes: number, signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
    const now = this.clock.now();
    this.tokens = Math.min(
      this.capacity,
      this.tokens + ((now - this.last) * this.bytesPerSecond) / 1000,
    );
    this.last = now;
    this.tokens -= bytes;
    if (this.tokens >= 0) return;
    try {
      await this.clock.sleep(Math.ceil((-this.tokens * 1000) / this.bytesPerSecond), signal);
    } catch (error) {
      this.tokens += bytes; // Unsent bytes are not charged.
      throw error;
    }
  }

  /** Yield `source` in slices, each sent only once the bucket allows it. */
  async *throttle(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, signal?: AbortSignal) {
    for await (const chunk of source) {
      for (let offset = 0; offset < chunk.byteLength; offset += SLICE_BYTES) {
        const slice = chunk.subarray(offset, Math.min(chunk.byteLength, offset + SLICE_BYTES));
        await this.take(slice.byteLength, signal);
        yield slice;
      }
    }
  }
}
