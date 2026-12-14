import { describe, expect, it } from 'vitest';
import {
  decryptWithFileKey,
  generateDriveKey,
  unwrapFileKey,
} from '../../../../packages/agent-drive/src/crypto';
import { createTraceInbox } from '../../../../packages/agent-drive/src/trace-inbox';
import { parseRequestFragment, sanitizeRequestFileName, sealRequestFile } from './request';

const driveId = '11111111-2222-4333-8444-555555555555';

describe('file request helpers', () => {
  it('reads only a canonical P-256 point from #p=', async () => {
    const inbox = await createTraceInbox(driveId, generateDriveKey());
    expect(parseRequestFragment(`#p=${inbox.publicKey}`)).toBe(inbox.publicKey);
    expect(parseRequestFragment('')).toBeNull();
    expect(parseRequestFragment(`#k=${inbox.publicKey}`)).toBeNull();
    expect(parseRequestFragment(`#p=${inbox.publicKey.slice(1)}`)).toBeNull();
    // A first byte other than 0x04 is not an uncompressed point.
    expect(parseRequestFragment(`#p=A${inbox.publicKey.slice(1)}`)).toBeNull();
    // Exactly one p and nothing else: an injected earlier or extra parameter is refused.
    expect(parseRequestFragment(`#p=${inbox.publicKey}&p=${inbox.publicKey}`)).toBeNull();
    expect(parseRequestFragment(`#x=1&p=${inbox.publicKey}`)).toBeNull();
    expect(parseRequestFragment(`#p=${inbox.publicKey}&k=1`)).toBeNull();
  });

  it('keeps one safe path segment', () => {
    expect(sanitizeRequestFileName('report.pdf')).toBe('report.pdf');
    expect(sanitizeRequestFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeRequestFileName('C:\\Users\\me\\a.txt')).toBe('a.txt');
    expect(sanitizeRequestFileName('..')).toBe('file');
    expect(sanitizeRequestFileName('.env')).toBe('env');
    expect(sanitizeRequestFileName('a\u0000b\nc\u202e.txt')).toBe('abc.txt');
    expect(sanitizeRequestFileName('   ')).toBe('file');
    for (const adversarial of [
      ' . ',
      '. .',
      ' ..',
      '. ..',
      '.\u0000.',
      ' . .agent-drive',
      '\u202e..',
    ]) {
      const out = sanitizeRequestFileName(adversarial);
      expect(out, JSON.stringify(adversarial)).not.toMatch(/^\.|^\s|\s$/u);
      expect(['.', '..']).not.toContain(out);
    }
    expect(sanitizeRequestFileName(' . .agent-drive')).toBe('agent-drive');
    expect(sanitizeRequestFileName(`${'a'.repeat(119)} .x`)).not.toMatch(/\s$/u);
    const long = sanitizeRequestFileName(`${'x'.repeat(300)}.tar.gz`);
    expect(Array.from(long)).toHaveLength(120);
    expect(long.endsWith('.gz')).toBe(true);
    expect(Array.from(sanitizeRequestFileName('é'.repeat(200)))).toHaveLength(120);
  });

  it('seals a file that the drive key opens through the inbox, and nothing else does', async () => {
    const driveKey = generateDriveKey();
    const record = await createTraceInbox(driveId, driveKey);
    const plaintext = Uint8Array.from({ length: 1024 * 1024 + 17 }, (_, i) => (i * 31) % 251);
    const sealed = await sealRequestFile(new Blob([plaintext]), { driveId, ...record });
    expect(sealed.wrappedKey).toHaveLength(183);
    const ciphertext = new Uint8Array(await sealed.ciphertext.arrayBuffer());
    expect(ciphertext.length).toBe(sealed.ciphertextSize);
    const inbox = { driveId, ...record };
    const fileKey = await unwrapFileKey(sealed.wrappedKey, driveKey, inbox);
    expect(await decryptWithFileKey(ciphertext, fileKey)).toEqual(plaintext);
    await expect(unwrapFileKey(sealed.wrappedKey, generateDriveKey(), inbox)).rejects.toThrow();
    await expect(
      unwrapFileKey(sealed.wrappedKey, driveKey, {
        ...inbox,
        driveId: '11111111-2222-4333-8444-666666666666',
      }),
    ).rejects.toThrow();
  }, 30_000);

  it('seals an empty file', async () => {
    const driveKey = generateDriveKey();
    const record = await createTraceInbox(driveId, driveKey);
    const sealed = await sealRequestFile(new Blob([]), { driveId, ...record });
    expect(sealed.ciphertextSize).toBe(41);
  });
});
