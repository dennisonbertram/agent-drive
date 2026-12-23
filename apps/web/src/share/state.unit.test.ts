import { describe, expect, it } from 'vitest';
import { shareDisplayError, shouldFetchMetadata } from './state';

describe('share page state', () => {
  it('fetches metadata once the fragment is known, with or without a key', () => {
    expect(shouldFetchMetadata(null)).toBe(false);
    expect(shouldFetchMetadata('')).toBe(true);
    expect(shouldFetchMetadata('#k=abc')).toBe(true);
  });

  it('shows the server answer for a keyless link instead of missing-key', () => {
    expect(shareDisplayError('revoked', 'share_revoked', null, '')).toEqual({
      message: 'revoked',
      code: 'share_revoked',
    });
  });

  it('shows missing-key for a keyless link with no server error, and nothing before hydration', () => {
    expect(shareDisplayError(null, '', null, '').code).toBe('missing-key');
    expect(shareDisplayError(null, '', null, null)).toEqual({ message: null, code: '' });
    expect(shareDisplayError(null, '', 'key', '#k=key')).toEqual({ message: null, code: '' });
  });
});
