import { DecryptCommand, GenerateDataKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AwsKmsSandboxCipher, InMemorySandboxCipher, type SandboxSecretContext } from './kms';
import { sandboxSecretCipher } from './runtime';

const driveKey = Buffer.alloc(32, 7).toString('base64url');
const context = (): SandboxSecretContext => ({
  sandboxId: randomUUID(),
  accountId: randomUUID(),
  driveId: randomUUID(),
});
const ARN = 'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-4111-8111-111111111111';

/** KMS as the cipher sees it. With `lax` it ignores the encryption context, so only AAD is left. */
function fakeKms(lax = false) {
  const keys = new Map<string, { plaintext: Buffer; context: string }>();
  const calls: (GenerateDataKeyCommand | DecryptCommand)[] = [];
  const send = async (command: GenerateDataKeyCommand | DecryptCommand) => {
    calls.push(command);
    if (command instanceof GenerateDataKeyCommand) {
      const plaintext = randomBytes(32);
      const blob = randomBytes(184);
      const bound = JSON.stringify(command.input.EncryptionContext);
      keys.set(blob.toString('hex'), { plaintext, context: bound });
      return { KeyId: ARN, Plaintext: Uint8Array.from(plaintext), CiphertextBlob: blob };
    }
    const found = keys.get(Buffer.from(command.input.CiphertextBlob!).toString('hex'));
    if (!found || (!lax && found.context !== JSON.stringify(command.input.EncryptionContext)))
      throw new Error('InvalidCiphertextException for account 111122223333');
    return { Plaintext: Uint8Array.from(found.plaintext) };
  };
  return { client: { send } as unknown as Pick<KMSClient, 'send'>, calls };
}

const failure = { code: 'internal_error', status: 503 };

afterEach(() => vi.unstubAllEnvs());

describe.each([
  ['in memory', () => new InMemorySandboxCipher()],
  ['AWS KMS', () => new AwsKmsSandboxCipher('alias/sandboxes', fakeKms().client)],
  ['AWS KMS, by AAD alone', () => new AwsKmsSandboxCipher('alias/sandboxes', fakeKms(true).client)],
])('sandbox secret envelope (%s)', (_name, make) => {
  it('round-trips a drive key in the documented format', async () => {
    const cipher = make();
    const bound = context();
    const secret = await cipher.encrypt(driveKey, bound);
    const { ciphertext } = secret;
    expect(ciphertext[0]).toBe(1);
    expect(ciphertext).toHaveLength(1 + 12 + 2 + ciphertext.readUInt16BE(13) + 32 + 16);
    expect(ciphertext.includes(Buffer.from(driveKey, 'base64url'))).toBe(false);
    expect(await cipher.decrypt(secret, bound)).toBe(driveKey);
    expect((await cipher.encrypt(driveKey, bound)).ciphertext).not.toEqual(ciphertext);
  });

  it('does not open for another sandbox, account or drive', async () => {
    const cipher = make();
    const bound = context();
    const secret = await cipher.encrypt(driveKey, bound);
    for (const field of ['sandboxId', 'accountId', 'driveId'] as const)
      await expect(
        cipher.decrypt(secret, { ...bound, [field]: randomUUID() }),
        field,
      ).rejects.toMatchObject(failure);
  });

  it('does not open after any part was changed or cut off', async () => {
    const cipher = make();
    const bound = context();
    const { kmsKeyId, ciphertext } = await cipher.encrypt(driveKey, bound);
    // Version, IV, length, wrapped data key, ciphertext, tag.
    for (const at of [0, 1, 14, 15, ciphertext.length - 48, ciphertext.length - 1]) {
      const changed = Buffer.from(ciphertext);
      changed[at]! ^= 1;
      await expect(
        cipher.decrypt({ kmsKeyId, ciphertext: changed }, bound),
        `byte ${at}`,
      ).rejects.toMatchObject(failure);
    }
    for (const length of [0, 1, 14, 15, ciphertext.length - 1])
      await expect(
        cipher.decrypt({ kmsKeyId, ciphertext: ciphertext.subarray(0, length) }, bound),
      ).rejects.toMatchObject(failure);
  });

  it('refuses anything but a canonical 32-byte key', async () => {
    for (const bad of ['', 'short', `${driveKey}=`, `${driveKey}AA`])
      await expect(make().encrypt(bad, context())).rejects.toMatchObject(failure);
  });
});

describe('AwsKmsSandboxCipher', () => {
  it('binds the context in KMS, and unwraps with the key that wrapped', async () => {
    const { client, calls } = fakeKms();
    const cipher = new AwsKmsSandboxCipher('alias/sandboxes', client);
    const bound = context();
    const secret = await cipher.encrypt(driveKey, bound);
    expect(secret.kmsKeyId).toBe(ARN);
    await cipher.decrypt(secret, bound);
    expect(calls.map(({ input }) => input)).toMatchObject([
      { KeyId: 'alias/sandboxes', KeySpec: 'AES_256', EncryptionContext: bound },
      { KeyId: ARN, EncryptionContext: bound },
    ]);
  });

  it('says nothing about why KMS refused', async () => {
    const { client } = fakeKms();
    const secret = await new AwsKmsSandboxCipher('k', client).encrypt(driveKey, context());
    const error = await new AwsKmsSandboxCipher('k', client)
      .decrypt(secret, context())
      .catch((reason: Error) => reason);
    expect(String(error)).not.toMatch(/InvalidCiphertext|111122223333/u);
  });
});

describe('sandboxSecretCipher', () => {
  it('fails with 503 until a KMS key and complete credentials are configured', () => {
    vi.stubEnv('SANDBOX_SECRETS_KMS_KEY_ID', '');
    expect(() => sandboxSecretCipher()).toThrow(expect.objectContaining(failure));
    vi.stubEnv('SANDBOX_SECRETS_KMS_KEY_ID', ARN);
    vi.stubEnv('SANDBOX_SECRETS_KMS_ACCESS_KEY_ID', 'synthetic');
    vi.stubEnv('SANDBOX_SECRETS_KMS_SECRET_ACCESS_KEY', '');
    expect(() => sandboxSecretCipher()).toThrow(expect.objectContaining(failure));
    vi.stubEnv('SANDBOX_SECRETS_KMS_SECRET_ACCESS_KEY', 'synthetic');
    expect(sandboxSecretCipher()).toBeInstanceOf(AwsKmsSandboxCipher);
  });
});
