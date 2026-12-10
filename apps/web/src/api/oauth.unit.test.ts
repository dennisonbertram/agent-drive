import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { recoveryCode, unwrapDriveKey, validRedirectUri, wrapDriveKey } from './oauth';

const secret = 'x'.repeat(40);
const account = '11111111-1111-4111-8111-111111111111';
const drive = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const driveKey = randomBytes(32).toString('base64url');

describe('drive key escrow', () => {
  it('round-trips and is 61 bytes with version 1', () => {
    const wrapped = wrapDriveKey(driveKey, account, drive, secret);
    expect(Buffer.from(wrapped, 'base64url')).toHaveLength(61);
    expect(Buffer.from(wrapped, 'base64url')[0]).toBe(1);
    expect(wrapped).not.toContain(driveKey);
    expect(unwrapDriveKey(wrapped, account, drive, secret)).toBe(driveKey);
  });

  it('binds the account, the drive and the secret', () => {
    const wrapped = wrapDriveKey(driveKey, account, drive, secret);
    expect(() => unwrapDriveKey(wrapped, other, drive, secret)).toThrow();
    expect(() => unwrapDriveKey(wrapped, account, other, secret)).toThrow();
    expect(() => unwrapDriveKey(wrapped, account, drive, 'y'.repeat(40))).toThrow();
    const tampered = Buffer.from(wrapped, 'base64url');
    tampered[20]! ^= 1;
    expect(() => unwrapDriveKey(tampered.toString('base64url'), account, drive, secret)).toThrow();
  });

  it('rejects a malformed drive key', () => {
    expect(() => wrapDriveKey('short', account, drive, secret)).toThrow();
    expect(() => wrapDriveKey(`${driveKey.slice(0, 42)}=`, account, drive, secret)).toThrow();
  });
});

describe('locked drive key wraps (v2)', () => {
  const token = `adk_${randomBytes(30).toString('hex')}`;
  const lock = { kind: 'token' as const, credential: token };

  it('round-trips with version 2 and needs the credential as well as the secret', () => {
    const wrapped = wrapDriveKey(driveKey, account, drive, secret, lock);
    const bytes = Buffer.from(wrapped, 'base64url');
    expect(bytes).toHaveLength(61);
    expect(bytes[0]).toBe(2);
    expect(unwrapDriveKey(wrapped, account, drive, secret, lock)).toBe(driveKey);
    // The secret alone (the legacy path) cannot open it.
    expect(() => unwrapDriveKey(wrapped, account, drive, secret)).toThrow();
    expect(() =>
      unwrapDriveKey(wrapped, account, drive, secret, { kind: 'token', credential: `${token}x` }),
    ).toThrow();
    expect(() => unwrapDriveKey(wrapped, account, drive, 'y'.repeat(40), lock)).toThrow();
    // The stored token hash is not the credential.
    const hash = createHash('sha256').update(token).digest('hex');
    expect(() =>
      unwrapDriveKey(wrapped, account, drive, secret, { kind: 'token', credential: hash }),
    ).toThrow();
  });

  it('binds the kind, the account and the drive', () => {
    const wrapped = wrapDriveKey(driveKey, account, drive, secret, lock);
    expect(() =>
      unwrapDriveKey(wrapped, account, drive, secret, { kind: 'code', credential: token }),
    ).toThrow();
    expect(() => unwrapDriveKey(wrapped, other, drive, secret, lock)).toThrow();
    expect(() => unwrapDriveKey(wrapped, account, other, secret, lock)).toThrow();
  });

  it('derives a stable recovery code per salt that the stored data cannot produce', () => {
    const code = recoveryCode(driveKey, account, drive, 'salt-1');
    expect(code).toMatch(/^adr_[A-Za-z0-9_-]{43}$/u);
    expect(recoveryCode(driveKey, account, drive, 'salt-1')).toBe(code);
    expect(recoveryCode(driveKey, account, drive, 'salt-2')).not.toBe(code);
    expect(recoveryCode(driveKey, account, other, 'salt-1')).not.toBe(code);
    expect(recoveryCode(randomBytes(32).toString('base64url'), account, drive, 'salt-1')).not.toBe(
      code,
    );
  });
});

describe('redirect URIs', () => {
  it.each([
    'https://claude.ai/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect?x=1',
    'http://localhost:33418/callback',
    'http://127.0.0.1:8080/cb',
    'http://[::1]:9000/cb',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'com.example.app:/oauth2redirect',
  ])('accepts %s', (uri) => expect(validRedirectUri(uri)).toBe(uri));

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'blob:https://example.com/uuid',
    'about:blank',
    'http://example.com/cb',
    'https://example.com/cb#frag',
    'https://user:pass@example.com/cb',
    'https://example.com/a b',
    'not a url',
    '',
    `https://example.com/${'a'.repeat(2100)}`,
    42,
  ])('rejects %s', (uri) => expect(validRedirectUri(uri)).toBeNull());
});
