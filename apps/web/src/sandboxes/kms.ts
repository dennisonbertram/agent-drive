import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ApiError } from '../api/errors';

// Drive keys of sandboxes that may wake unattended, as stored in sandbox_secrets.ciphertext:
//   0x01 || iv(12) || wrappedDataKeyLen(2, big endian) || wrappedDataKey || ciphertext || tag(16)
// Each one is encrypted under its own data key, which only KMS can unwrap.

/** The sandbox a stored key belongs to. A ciphertext copied to any other row does not open. */
export type SandboxSecretContext = { sandboxId: string; accountId: string; driveId: string };
export type SandboxSecret = { kmsKeyId: string; ciphertext: Buffer };

export interface SandboxSecretCipher {
  encrypt(driveKey: string, context: SandboxSecretContext): Promise<SandboxSecret>;
  decrypt(secret: SandboxSecret, context: SandboxSecretContext): Promise<string>;
}

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + IV_BYTES + 2;

/** One error for every cause: details could describe the key or the account. */
const failed = () =>
  new ApiError('internal_error', 'The stored drive key could not be processed.', 503);

const contextFields = (context: SandboxSecretContext) => ({
  purpose: 'agent-drive-sandbox-secret-v1',
  sandboxId: context.sandboxId,
  accountId: context.accountId,
  driveId: context.driveId,
});

const associatedData = (context: SandboxSecretContext) =>
  Buffer.from(Object.values(contextFields(context)).join(':'));

function seal(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array) {
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES }).setAAD(aad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function open(key: Uint8Array, iv: Uint8Array, sealed: Uint8Array, aad: Uint8Array) {
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
    .setAAD(aad)
    .setAuthTag(sealed.subarray(-TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(0, -TAG_BYTES)), decipher.final()]);
}

type DataKey = { kmsKeyId: string; plaintext: Uint8Array; wrapped: Uint8Array };

abstract class EnvelopeCipher implements SandboxSecretCipher {
  protected abstract generateDataKey(context: SandboxSecretContext): Promise<DataKey>;
  protected abstract unwrapDataKey(
    wrapped: Uint8Array,
    kmsKeyId: string,
    context: SandboxSecretContext,
  ): Promise<Uint8Array>;

  async encrypt(driveKey: string, context: SandboxSecretContext): Promise<SandboxSecret> {
    let dataKey: DataKey | undefined;
    const raw = Buffer.from(driveKey, 'base64url');
    try {
      if (raw.length !== KEY_BYTES || raw.toString('base64url') !== driveKey) throw failed();
      dataKey = await this.generateDataKey(context);
      if (dataKey.plaintext.length !== KEY_BYTES || dataKey.wrapped.length > 0xffff) throw failed();
      const header = Buffer.alloc(HEADER_BYTES);
      header[0] = VERSION;
      const iv = randomBytes(IV_BYTES);
      iv.copy(header, 1);
      header.writeUInt16BE(dataKey.wrapped.length, 1 + IV_BYTES);
      return {
        kmsKeyId: dataKey.kmsKeyId,
        ciphertext: Buffer.concat([
          header,
          dataKey.wrapped,
          seal(dataKey.plaintext, iv, raw, associatedData(context)),
        ]),
      };
    } catch {
      throw failed();
    } finally {
      raw.fill(0);
      dataKey?.plaintext.fill(0);
    }
  }

  async decrypt(secret: SandboxSecret, context: SandboxSecretContext): Promise<string> {
    let dataKey: Uint8Array | undefined;
    let raw: Buffer | undefined;
    try {
      const { ciphertext } = secret;
      if (ciphertext.length < HEADER_BYTES || ciphertext[0] !== VERSION) throw failed();
      const bodyStart = HEADER_BYTES + ciphertext.readUInt16BE(1 + IV_BYTES);
      if (ciphertext.length !== bodyStart + KEY_BYTES + TAG_BYTES) throw failed();
      dataKey = await this.unwrapDataKey(
        ciphertext.subarray(HEADER_BYTES, bodyStart),
        secret.kmsKeyId,
        context,
      );
      raw = open(
        dataKey,
        ciphertext.subarray(1, 1 + IV_BYTES),
        ciphertext.subarray(bodyStart),
        associatedData(context),
      );
      return raw.toString('base64url');
    } catch {
      throw failed();
    } finally {
      raw?.fill(0);
      dataKey?.fill(0);
    }
  }
}

export class AwsKmsSandboxCipher extends EnvelopeCipher {
  constructor(
    private readonly keyId: string,
    private readonly client: Pick<KMSClient, 'send'>,
  ) {
    super();
  }

  protected async generateDataKey(context: SandboxSecretContext): Promise<DataKey> {
    const { Plaintext, CiphertextBlob, KeyId } = await this.client.send(
      new GenerateDataKeyCommand({
        KeyId: this.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: contextFields(context),
      }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    if (!Plaintext || !CiphertextBlob) throw failed();
    // The key's ARN, so that a secret still opens after the alias moves to a new key.
    return { kmsKeyId: KeyId ?? this.keyId, plaintext: Plaintext, wrapped: CiphertextBlob };
  }

  protected async unwrapDataKey(
    wrapped: Uint8Array,
    kmsKeyId: string,
    context: SandboxSecretContext,
  ) {
    const { Plaintext } = await this.client.send(
      new DecryptCommand({
        KeyId: kmsKeyId,
        CiphertextBlob: wrapped,
        EncryptionContext: contextFields(context),
      }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    if (!Plaintext) throw failed();
    return Plaintext;
  }
}

/** For tests: the same envelope, with the data key wrapped by a key that lives in this object. */
export class InMemorySandboxCipher extends EnvelopeCipher {
  private readonly masterKey = randomBytes(KEY_BYTES);

  protected async generateDataKey(context: SandboxSecretContext): Promise<DataKey> {
    const plaintext = randomBytes(KEY_BYTES);
    const iv = randomBytes(IV_BYTES);
    const sealed = seal(this.masterKey, iv, plaintext, associatedData(context));
    return { kmsKeyId: 'in-memory', plaintext, wrapped: Buffer.concat([iv, sealed]) };
  }

  protected async unwrapDataKey(
    wrapped: Uint8Array,
    _kmsKeyId: string,
    context: SandboxSecretContext,
  ) {
    return open(
      this.masterKey,
      wrapped.subarray(0, IV_BYTES),
      wrapped.subarray(IV_BYTES),
      associatedData(context),
    );
  }
}
