import { describe, expect, it, vi } from 'vitest';
import {
  cleanupExpiredUploads,
  createOpportunisticUploadCleanup,
  maybeCleanupExpiredUploads,
} from './upload-cleanup';

const db = vi.hoisted(() => ({
  claimed: [] as { id: string; staging_key: string; stop_retrying_abort?: boolean }[],
  statements: [] as string[],
}));
vi.mock('../db/client', () => {
  const query = vi.fn(async (sql: string) => {
    db.statements.push(sql.trim().split(/\s+/u)[0]!);
    return { rows: [], rowCount: 1 };
  });
  return {
    getPool: () => ({ query }),
    withTransaction: async (run: (client: unknown) => unknown) =>
      run({ query: async () => ({ rows: db.claimed }) }),
  };
});

describe('opportunistic expired upload cleanup', () => {
  it('exposes a per-process entry point for put handlers', () => {
    expect(typeof maybeCleanupExpiredUploads).toBe('function');
  });

  it('runs on the first call and skips calls inside the interval', async () => {
    let clock = 1_000_000;
    const run = vi.fn(async () => 0);
    const warn = vi.fn();
    const maybe = createOpportunisticUploadCleanup({ run, warn, now: () => clock });

    await expect(maybe()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    clock += 59_999;
    await expect(maybe()).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(1);

    clock += 1;
    await expect(maybe()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('runs at most once while one cleanup is in flight and the trigger awaits it', async () => {
    let release!: () => void;
    const gate = new Promise<number>((resolve) => {
      release = () => resolve(0);
    });
    const run = vi.fn(() => gate);
    const maybe = createOpportunisticUploadCleanup({ run, warn: vi.fn(), now: () => 0 });

    const first = maybe();
    const second = maybe();
    const third = maybe();
    expect(run).toHaveBeenCalledTimes(1);

    await expect(second).resolves.toBe(false);
    await expect(third).resolves.toBe(false);

    // The caller that performs the cleanup must await it: `first` is still pending.
    let finished = false;
    void first.then(() => {
      finished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);

    release();
    await expect(first).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('reports a sanitized warning on failure and retries after a bounded delay', async () => {
    let clock = 0;
    const run = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('connect to postgres://agent:supersecret@db.internal:5432 failed'),
      )
      .mockResolvedValue(0);
    const warn = vi.fn();
    const maybe = createOpportunisticUploadCleanup({ run, warn, now: () => clock });

    // The failing cleanup must not fail the upload.
    await expect(maybe()).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).not.toContain('supersecret');
    expect(message).not.toContain('postgres://');
    expect(message).not.toContain('db.internal');

    // A follow-up call inside the retry delay is skipped.
    clock += 1_000;
    await expect(maybe()).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(1);

    // After the bounded delay the next call retries, well before the full interval.
    clock += 4_000;
    await expect(maybe()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not let a failed attempt block concurrent callers as in-flight', async () => {
    let clock = 0;
    const run = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(0);
    const maybe = createOpportunisticUploadCleanup({ run, warn: vi.fn(), now: () => clock });

    await expect(maybe()).resolves.toBe(true);
    clock += 5_000;
    await expect(maybe()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('explicit expired upload cleanup', () => {
  it('still enforces the batch limit before touching the database', async () => {
    await expect(cleanupExpiredUploads(0)).rejects.toThrow(RangeError);
    await expect(cleanupExpiredUploads(101)).rejects.toThrow(RangeError);
    await expect(cleanupExpiredUploads(1.5)).rejects.toThrow(RangeError);
  });
});

describe('expired multipart uploads', () => {
  it('aborts unfinished multipart uploads on the staging key before deleting it', async () => {
    db.claimed = [{ id: 'i1', staging_key: 'staging/a/d/i1' }];
    db.statements = [];
    const order: string[] = [];
    const removed = await cleanupExpiredUploads(1, undefined, {
      abortMultipartUploads: async (key) => void order.push(`abort ${key}`),
      deleteObject: async (key) => void order.push(`delete ${key}`),
    });
    expect(removed).toBe(1);
    expect(order).toEqual(['abort staging/a/d/i1', 'delete staging/a/d/i1']);
    expect(db.statements.at(-1)).toBe('DELETE');
  });

  it('keeps the intent for a later retry when the abort fails', async () => {
    db.claimed = [{ id: 'i2', staging_key: 'staging/a/d/i2', stop_retrying_abort: false }];
    db.statements = [];
    const warn = vi.fn();
    const deleted: string[] = [];
    const removed = await cleanupExpiredUploads(1, undefined, {
      abortMultipartUploads: async () => {
        throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' });
      },
      deleteObject: async (key) => void deleted.push(key),
      warn,
    });
    expect(removed).toBe(0);
    expect(deleted).toEqual([]);
    expect(db.statements).not.toContain('DELETE');
    expect(db.statements.at(-1)).toBe('UPDATE');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('gives up retrying the abort a week after expiry and removes the intent', async () => {
    db.claimed = [{ id: 'i3', staging_key: 'staging/a/d/i3', stop_retrying_abort: true }];
    const deleted: string[] = [];
    const removed = await cleanupExpiredUploads(1, undefined, {
      abortMultipartUploads: async () => {
        throw new Error('AccessDenied');
      },
      deleteObject: async (key) => void deleted.push(key),
      warn: vi.fn(),
    });
    expect(removed).toBe(1);
    expect(deleted).toEqual(['staging/a/d/i3']);
  });
});
