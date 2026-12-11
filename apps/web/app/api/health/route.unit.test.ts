import { describe, expect, it } from 'vitest';
import { checkHealth } from './route';

describe('GET /api/health', () => {
  it('returns 200 and db=ok when database ping succeeds', async () => {
    const res = await checkHealth(async () => ({ rows: [{ '?column?': 1 }] }));
    expect(res).toEqual({ status: 200, body: { ok: true, db: 'ok' } });
  });

  it('returns 503 and db=error without leaking internal errors when database ping fails', async () => {
    const res = await checkHealth(async () => {
      throw new Error('password authentication failed for user "postgres"');
    });
    expect(res).toEqual({ status: 503, body: { ok: false, db: 'error' } });
  });
});
