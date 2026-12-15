import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config';

// Pages where one click approves an agent, grants an assistant, or unlocks the account key.
describe('anti-framing headers', () => {
  it.each(['/authorize', '/connect', '/console'])('%s cannot be framed', async (source) => {
    const rules = await nextConfig.headers!();
    const headers = rules.find((rule) => rule.source === source)?.headers ?? [];
    expect(headers).toContainEqual({ key: 'X-Frame-Options', value: 'DENY' });
    expect(headers).toContainEqual({
      key: 'Content-Security-Policy',
      value: "frame-ancestors 'none'",
    });
  });
});
