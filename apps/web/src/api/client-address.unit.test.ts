import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressBudget, trustedClientAddress } from './validation';

const headers = (value?: string) => {
  const h = new Headers();
  if (value !== undefined) h.set('x-forwarded-for', value);
  return h;
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('trustedClientAddress', () => {
  it('accepts the single address Vercel writes to x-forwarded-for', () => {
    vi.stubEnv('VERCEL', '1');
    expect(trustedClientAddress(headers('203.0.113.7'))).toBe('203.0.113.7');
    expect(trustedClientAddress(headers('2001:db8::1'))).toBe('2001:db8::1');
    expect(trustedClientAddress(headers(' 203.0.113.7 '))).toBe('203.0.113.7');
  });

  it('falls back on absent, malformed, or ambiguous multi-value input', () => {
    vi.stubEnv('VERCEL', '1');
    for (const value of [
      undefined,
      '',
      'not-an-ip',
      '203.0.113.7:8080',
      '203.0.113.7, 10.0.0.1',
      '10.0.0.1, 203.0.113.7',
      'unknown',
    ]) {
      expect(trustedClientAddress(headers(value))).toBe('unknown');
    }
  });

  it('ignores x-forwarded-for entirely off Vercel', () => {
    // Self-hosted and other runtimes cannot prove the header was not
    // client-supplied, so every request shares the coarse bucket.
    for (const vercel of [undefined, '0', 'true']) {
      if (vercel === undefined) vi.stubEnv('VERCEL', '');
      else vi.stubEnv('VERCEL', vercel);
      expect(trustedClientAddress(headers('203.0.113.7'))).toBe('unknown');
      expect(trustedClientAddress(headers('2001:db8::1'))).toBe('unknown');
      expect(trustedClientAddress(headers())).toBe('unknown');
    }
  });
});

describe('addressBudget', () => {
  it('keeps per-address budgets and enlarges only the shared unknown bucket', () => {
    expect(addressBudget('203.0.113.7', 20)).toBe(20);
    expect(addressBudget('unknown', 20)).toBe(500);
  });
});
