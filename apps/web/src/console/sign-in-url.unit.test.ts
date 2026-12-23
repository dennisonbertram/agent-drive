import { describe, expect, it } from 'vitest';
import { signInUrl } from './sign-in-url';

describe('signInUrl', () => {
  it('keeps the pairing code page in redirect_url', () => {
    expect(signInUrl('/connect', '?code=ABCD-EFGH')).toBe(
      '/sign-in?redirect_url=%2Fconnect%3Fcode%3DABCD-EFGH',
    );
  });
  it('works without a query', () => {
    expect(signInUrl('/connect')).toBe('/sign-in?redirect_url=%2Fconnect');
  });
});
