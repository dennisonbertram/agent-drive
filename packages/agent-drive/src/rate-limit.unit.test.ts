import { describe, expect, it } from 'vitest';
import { MIN_RATE, parseRate, RateLimiter, type RateClock } from './rate-limit.js';

function fakeClock() {
  let time = 0;
  const clock: RateClock & { time: () => number } = {
    now: () => time,
    time: () => time,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason;
      time += ms;
    },
  };
  return clock;
}

async function* chunks(count: number, size: number) {
  for (let i = 0; i < count; i++) yield new Uint8Array(size);
}

describe('parseRate', () => {
  it('accepts k/m/g suffixes (1024-based, any case), decimals and plain bytes', () => {
    expect(parseRate('2m')).toBe(2 * 1024 * 1024);
    expect(parseRate('500K')).toBe(500 * 1024);
    expect(parseRate('1.5m')).toBe(1.5 * 1024 * 1024);
    expect(parseRate('1g')).toBe(1024 ** 3);
    expect(parseRate('65536')).toBe(65536);
    expect(parseRate(' 16k ')).toBe(MIN_RATE);
  });

  it.each(['', '0', '-1m', 'fast', '2mb', '1k', '16383', '11g', 'Infinity', '1e9'])(
    'rejects %j with a one-sentence error naming the source',
    (value) => {
      expect(() => parseRate(value, 'AGENT_DRIVE_LIMIT_RATE')).toThrow(
        /^AGENT_DRIVE_LIMIT_RATE must be an upload speed in bytes per second from 16k to 10g, such as 2m/u,
      );
    },
  );
});

describe('RateLimiter', () => {
  it('honors the rate within tolerance over a long upload', async () => {
    const clock = fakeClock();
    const rate = 1024 * 1024;
    const limiter = new RateLimiter(rate, clock);
    let sent = 0;
    for await (const slice of limiter.throttle(chunks(10, 1024 * 1024))) sent += slice.byteLength;
    expect(sent).toBe(10 * 1024 * 1024);
    // The initial burst allowance (rate / 8) is the only bytes sent "for free".
    const seconds = clock.time() / 1000;
    expect(seconds).toBeGreaterThanOrEqual(10 - 1 / 8 - 0.01);
    expect(seconds).toBeLessThanOrEqual(10);
  });

  it('bounds bursts: no window carries more than capacity plus rate x window', async () => {
    const clock = fakeClock();
    const rate = 256 * 1024;
    const limiter = new RateLimiter(rate, clock);
    const log: { at: number; bytes: number }[] = [];
    for await (const slice of limiter.throttle(chunks(8, 300 * 1024)))
      log.push({ at: clock.time(), bytes: slice.byteLength });
    const capacity = Math.max(64 * 1024, rate / 8);
    for (let i = 0; i < log.length; i++) {
      let bytes = 0;
      for (let j = i; j < log.length; j++) {
        bytes += log[j]!.bytes;
        const window = (log[j]!.at - log[i]!.at) / 1000;
        expect(bytes).toBeLessThanOrEqual(capacity + rate * window + 1);
      }
    }
    expect(Math.max(...log.map((entry) => entry.bytes))).toBeLessThanOrEqual(64 * 1024);
  });

  it('shares one budget across concurrent uploads', async () => {
    const clock = fakeClock();
    const rate = 1024 * 1024;
    const limiter = new RateLimiter(rate, clock);
    const drain = async () => {
      for await (const _ of limiter.throttle(chunks(4, 1024 * 1024))) void _;
    };
    await Promise.all([drain(), drain()]);
    expect(clock.time() / 1000).toBeGreaterThanOrEqual(8 - 1 / 8 - 0.01);
  });

  it('rejects with the abort reason while waiting and refunds the unsent bytes', async () => {
    let hang = true;
    const waits: number[] = [];
    const clock: RateClock = {
      now: () => 0,
      sleep: (ms, signal) => {
        waits.push(ms);
        if (!hang) return Promise.resolve();
        return new Promise((_resolve, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
    };
    const limiter = new RateLimiter(MIN_RATE, clock);
    await limiter.take(64 * 1024); // drains the starting burst
    const controller = new AbortController();
    const waiting = limiter.take(64 * 1024, controller.signal);
    controller.abort(new Error('stop'));
    await expect(waiting).rejects.toThrow('stop');
    hang = false;
    // After the refund the next wait is for its own 64 KiB only (4 s at 16 KiB/s), not 8 s.
    await limiter.take(64 * 1024);
    expect(waits).toEqual([4000, 4000]);
  });

  it('fails fast on an already-aborted signal without touching the clock', async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(MIN_RATE, clock);
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    await expect(limiter.take(1, controller.signal)).rejects.toThrow('gone');
    expect(clock.time()).toBe(0);
  });
});
