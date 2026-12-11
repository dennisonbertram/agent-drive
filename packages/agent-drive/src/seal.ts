import { webcrypto } from 'node:crypto';
import { decodeBase64Url } from './crypto.js';

const { subtle } = webcrypto;
const text = new TextEncoder();
const curve = { name: 'ECDH', namedCurve: 'P-256' } as const;

export type SealedDriveKey = { epk: string; iv: string; ct: string };

// Small field-specific bounds applied before any allocation or curve import: an uncompressed
// P-256 point is 65 bytes (~88 base64url chars), the GCM IV is 12 bytes (16 chars), and a
// sealed drive key is far smaller than the ciphertext cap.
const MAX_SEAL_FIELD_CHARS = { epk: 96, iv: 32, ct: 4096 } as const;
const P256_PUBLIC_KEY_BYTES = 65;
const UNCOMPRESSED_POINT_PREFIX = 0x04;
const SEAL_IV_BYTES = 12;

function decodeSealField(value: string, maxChars: number, what: string) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars)
    throw new Error(`Invalid ${what}.`);
  // decodeBase64Url accepts only canonical unpadded base64url (decode + re-encode equality).
  return decodeBase64Url(value);
}

function decodeSealPublicKey(value: string, what: string) {
  const bytes = decodeSealField(value, MAX_SEAL_FIELD_CHARS.epk, what);
  if (bytes.length !== P256_PUBLIC_KEY_BYTES || bytes[0] !== UNCOMPRESSED_POINT_PREFIX)
    throw new Error(`Invalid ${what}.`);
  return bytes;
}

/** HKDF salt and the label used as both HKDF info and AES-GCM AAD. Default is the device seal. */
export type SealContext = { salt: string; label: string };

const deviceContext = (driveId: string): SealContext => ({
  salt: 'agent-drive-device-v1',
  label: driveId,
});

export async function generateDeviceKeyPair() {
  const pair = await subtle.generateKey(curve, true, ['deriveBits']);
  const publicKey = Buffer.from(await subtle.exportKey('raw', pair.publicKey)).toString(
    'base64url',
  );
  return { privateKey: pair.privateKey, publicKey };
}

// Reverses the browser-side sealing in docs/agent-login.md section 4.
export async function unsealDriveKey(
  privateKey: webcrypto.CryptoKey,
  driveId: string,
  sealed: SealedDriveKey,
  context: SealContext = deviceContext(driveId),
) {
  const epk = await subtle.importKey(
    'raw',
    decodeSealPublicKey(sealed.epk, 'ephemeral public key'),
    curve,
    false,
    [],
  );
  const iv = decodeSealField(sealed.iv, MAX_SEAL_FIELD_CHARS.iv, 'IV');
  if (iv.length !== SEAL_IV_BYTES) throw new Error('Invalid IV.');
  const ct = decodeSealField(sealed.ct, MAX_SEAL_FIELD_CHARS.ct, 'sealed payload');
  const bits = await subtle.deriveBits({ name: 'ECDH', public: epk }, privateKey, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: text.encode(context.salt),
      info: text.encode(context.label),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const plain = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: text.encode(context.label),
    },
    aes,
    ct,
  );
  return new TextDecoder().decode(plain);
}

// Seals a drive key to the device public key in docs/agent-login.md section 4 (the browser recipe).
export async function sealDriveKey(
  devicePublicKey: string,
  driveId: string,
  secret: string,
  context: SealContext = deviceContext(driveId),
): Promise<SealedDriveKey> {
  const agent = await subtle.importKey(
    'raw',
    decodeSealPublicKey(devicePublicKey, 'device public key'),
    curve,
    false,
    [],
  );
  const eph = await subtle.generateKey(curve, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: agent }, eph.privateKey, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: text.encode(context.salt),
      info: text.encode(context.label),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: text.encode(context.label) },
    aes,
    text.encode(secret),
  );
  const b64 = (bytes: ArrayBuffer) => Buffer.from(bytes).toString('base64url');
  return {
    epk: b64(await subtle.exportKey('raw', eph.publicKey)),
    iv: b64(iv.buffer),
    ct: b64(ct),
  };
}
