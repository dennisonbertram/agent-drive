import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sealDriveKey, unsealDriveKey } from './seal.js';

const { subtle } = webcrypto;
const text = new TextEncoder();
const b64 = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes as ArrayBuffer).toString('base64url');

// Browser-side recipe from docs/agent-login.md section 4.
async function seal(agentPublic: Uint8Array, driveId: string, secret: string) {
  const agent = await subtle.importKey(
    'raw',
    agentPublic,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: agent }, eph.privateKey, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: text.encode('agent-drive-device-v1'),
      info: text.encode(driveId),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: text.encode(driveId) },
    aes,
    text.encode(secret),
  );
  return { epk: b64(await subtle.exportKey('raw', eph.publicKey)), iv: b64(iv), ct: b64(ct) };
}

describe('unsealDriveKey', () => {
  it('round-trips and binds to the drive id', async () => {
    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    const sealed = await seal(pub, 'drive-1', 'adk-secret-key');
    expect(await unsealDriveKey(pair.privateKey, 'drive-1', sealed)).toBe('adk-secret-key');
    await expect(unsealDriveKey(pair.privateKey, 'drive-2', sealed)).rejects.toThrow();
    const other = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    await expect(unsealDriveKey(other.privateKey, 'drive-1', sealed)).rejects.toThrow();
  });
});

describe('sealDriveKey', () => {
  it('round-trips with unsealDriveKey and binds to the drive id', async () => {
    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const pub = Buffer.from(await subtle.exportKey('raw', pair.publicKey)).toString('base64url');
    const sealed = await sealDriveKey(pub, 'drive-1', 'adk-secret-key');
    expect(JSON.stringify(sealed)).not.toContain('adk-secret-key');
    expect(await unsealDriveKey(pair.privateKey, 'drive-1', sealed)).toBe('adk-secret-key');
    await expect(unsealDriveKey(pair.privateKey, 'drive-2', sealed)).rejects.toThrow();
  });

  it('rejects a malformed device public key before sealing', async () => {
    await expect(sealDriveKey(b64(new Uint8Array(65)), 'drive-1', 'k')).rejects.toThrow();
    await expect(sealDriveKey('!!!', 'drive-1', 'k')).rejects.toThrow();
  });
});

describe('unsealDriveKey field validation', () => {
  async function devicePair() {
    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const publicKey = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    return { privateKey: pair.privateKey, publicKey };
  }

  it('accepts a canonical seal and rejects noncanonical or oversized fields', async () => {
    const { privateKey, publicKey } = await devicePair();
    const good = await seal(publicKey, 'drive-1', 'adk-secret-key');
    expect(await unsealDriveKey(privateKey, 'drive-1', good)).toBe('adk-secret-key');
    const withField = (patch: Partial<typeof good>) =>
      unsealDriveKey(privateKey, 'drive-1', { ...good, ...patch });
    // Canonical unpadded base64url only: padding and non-alphabet bytes are refused.
    await expect(withField({ iv: `${good.iv}=` })).rejects.toThrow(/base64url/iu);
    await expect(withField({ ct: `${good.ct}!` })).rejects.toThrow(/base64url/iu);
    await expect(withField({ epk: `${good.epk}==` })).rejects.toThrow(/base64url/iu);
    // Bounded before allocation or curve import.
    await expect(withField({ epk: 'A'.repeat(512) })).rejects.toThrow();
    await expect(withField({ iv: 'A'.repeat(4096) })).rejects.toThrow();
    await expect(withField({ ct: 'A'.repeat(1_000_000) })).rejects.toThrow();
  });

  it('requires a 12-byte IV and a 65-byte 0x04-prefixed P-256 point', async () => {
    const { privateKey, publicKey } = await devicePair();
    const good = await seal(publicKey, 'drive-1', 'adk-secret-key');
    const withField = (patch: Partial<typeof good>) =>
      unsealDriveKey(privateKey, 'drive-1', { ...good, ...patch });
    await expect(withField({ iv: b64(new Uint8Array(16)) })).rejects.toThrow(/IV/u);
    await expect(withField({ iv: b64(new Uint8Array(11)) })).rejects.toThrow(/IV/u);
    // Wrong length entirely.
    await expect(withField({ epk: b64(new Uint8Array(64)) })).rejects.toThrow(/ephemeral/u);
    // Right length, wrong prefix.
    const noPrefix = new Uint8Array(65);
    noPrefix.set(publicKey.subarray(1), 1);
    await expect(withField({ epk: b64(noPrefix) })).rejects.toThrow(/ephemeral/u);
    // 0x04-prefixed but not a curve point.
    const offCurve = webcrypto.getRandomValues(new Uint8Array(65));
    offCurve[0] = 0x04;
    await expect(withField({ epk: b64(offCurve) })).rejects.toThrow();
  });
});
