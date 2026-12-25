import { DecryptCommand, GenerateDataKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/errors';
import { PLANS } from '../billing/policy';
import { sandboxMonthCents } from './billing';
import { emitSandboxEvent, sandboxEvent, type SandboxEvents } from './events';
import {
  AwsKmsSandboxCipher,
  InMemorySandboxCipher,
  type SandboxSecret,
  type SandboxSecretCipher,
  type SandboxSecretContext,
} from './kms';
import {
  SANDBOX_PLANS,
  sandboxIdleTimeout,
  sandboxName,
  sandboxOverageCents,
  sandboxTtl,
  sandboxWritePaths,
  splitSandboxUsage,
} from './policy';

/** mulberry32: the same seed always produces the same cases. */
function prng(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!,
    bytes: (length: number) => Buffer.from(Array.from({ length }, () => int(0, 255))),
  };
}
type Prng = ReturnType<typeof prng>;

function uuid(random: Prng) {
  return random
    .bytes(16)
    .toString('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})/u, '$1-$2-$3-$4-');
}

/** The error code, or undefined when `run` succeeds. Anything but an ApiError is a crash. */
function refusal(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
}

afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------- kms.ts

/** KMS that ignores the encryption context, so only the envelope's own binding is left. */
function laxKms(): Pick<KMSClient, 'send'> {
  const keys = new Map<string, Buffer>();
  const send = async (command: GenerateDataKeyCommand | DecryptCommand) => {
    if (command instanceof GenerateDataKeyCommand) {
      const plaintext = randomBytes(32);
      const blob = randomBytes(184);
      keys.set(blob.toString('hex'), plaintext);
      return { KeyId: 'arn', Plaintext: Uint8Array.from(plaintext), CiphertextBlob: blob };
    }
    const plaintext = keys.get(Buffer.from(command.input.CiphertextBlob!).toString('hex'));
    if (!plaintext) throw new Error('InvalidCiphertextException for account 111122223333');
    return { Plaintext: Uint8Array.from(plaintext) };
  };
  return { send } as unknown as Pick<KMSClient, 'send'>;
}

const IV_AT = 1;
const LENGTH_AT = 13;
const WRAPPED_AT = 15;

/** Every failure must look the same, whatever its cause. */
async function expectClosed(result: Promise<unknown>, label: string) {
  const outcome = await result.then(
    () => 'succeeded',
    (error: unknown) =>
      error instanceof ApiError ? `${error.code} ${error.status} ${error.message}` : String(error),
  );
  expect(outcome, label).toBe('internal_error 503 The stored drive key could not be processed.');
}

describe.each([
  ['in memory', (): SandboxSecretCipher => new InMemorySandboxCipher()],
  ['AWS KMS, by AAD alone', () => new AwsKmsSandboxCipher('alias/sandboxes', laxKms())],
])('kms envelope fuzz (%s)', (_name, make) => {
  async function sealed(seed: number) {
    const random = prng(seed);
    const cipher = make();
    const context: SandboxSecretContext = {
      sandboxId: uuid(random),
      accountId: uuid(random),
      driveId: uuid(random),
    };
    const driveKey = random.bytes(32).toString('base64url');
    const secret = await cipher.encrypt(driveKey, context);
    const decrypt = (ciphertext: Buffer) =>
      cipher.decrypt({ kmsKeyId: secret.kmsKeyId, ciphertext }, context);
    return { random, cipher, context, driveKey, secret, decrypt };
  }

  it('refuses every truncation, and any extension', async () => {
    const { random, secret, decrypt, driveKey } = await sealed(1);
    const { ciphertext } = secret;
    for (let length = 0; length < ciphertext.length; length += 1)
      await expectClosed(decrypt(ciphertext.subarray(0, length)), `${length} bytes`);
    for (const extra of [1, 16, 48, 65_535])
      await expectClosed(
        decrypt(Buffer.concat([ciphertext, random.bytes(extra)])),
        `${extra} more bytes`,
      );
    expect(await decrypt(ciphertext)).toBe(driveKey);
  });

  it('refuses random buffers, with and without a plausible header', async () => {
    const { random, decrypt } = await sealed(2);
    for (let index = 0; index < 100; index += 1) {
      const junk = random.bytes(random.int(0, 300));
      if (index % 2 && junk.length >= WRAPPED_AT + 48) {
        junk[0] = 1;
        junk.writeUInt16BE(junk.length - WRAPPED_AT - 48, LENGTH_AT);
      }
      await expectClosed(decrypt(junk), junk.toString('hex'));
    }
  });

  it('refuses every other version byte', async () => {
    const { secret, decrypt } = await sealed(3);
    for (let version = 0; version < 256; version += 1) {
      if (version === 1) continue;
      const changed = Buffer.from(secret.ciphertext);
      changed[0] = version;
      await expectClosed(decrypt(changed), `version ${version}`);
    }
  });

  it('refuses every wrong wrapped key length', async () => {
    const { random, secret, decrypt } = await sealed(4);
    const real = secret.ciphertext.readUInt16BE(LENGTH_AT);
    const lengths = [0, 1, real - 1, real + 1, real + 48, secret.ciphertext.length, 0x7fff, 65_535];
    for (let index = 0; index < 50; index += 1) lengths.push(random.int(0, 65_535));
    for (const length of lengths) {
      if (length === real) continue;
      const changed = Buffer.from(secret.ciphertext);
      changed.writeUInt16BE(length, LENGTH_AT);
      await expectClosed(decrypt(changed), `length ${length}`);
    }
  });

  it('refuses a flip of any single bit in the envelope', async () => {
    const { secret, decrypt } = await sealed(5);
    for (let bit = 0; bit < secret.ciphertext.length * 8; bit += 1) {
      const changed = Buffer.from(secret.ciphertext);
      changed[bit >> 3]! ^= 1 << (bit & 7);
      await expectClosed(decrypt(changed), `byte ${bit >> 3}, bit ${bit & 7}`);
    }
  });

  it('refuses parts spliced from another envelope of the same sandbox', async () => {
    const { random, cipher, context, secret, decrypt } = await sealed(6);
    const other = await cipher.encrypt(random.bytes(32).toString('base64url'), context);
    const bodyAt = secret.ciphertext.length - 48;
    const tagAt = secret.ciphertext.length - 16;
    for (const [from, to] of [
      [IV_AT, LENGTH_AT],
      [WRAPPED_AT, bodyAt],
      [bodyAt, tagAt],
      [tagAt, secret.ciphertext.length],
      [bodyAt, secret.ciphertext.length],
    ] as const) {
      const spliced = Buffer.from(secret.ciphertext);
      other.ciphertext.copy(spliced, from, from, to);
      await expectClosed(decrypt(spliced), `bytes ${from} to ${to}`);
    }
  });

  it('refuses replay across any mix of sandboxes, accounts and drives', async () => {
    const random = prng(7);
    const cipher = make();
    const newContext = () => ({
      sandboxId: uuid(random),
      accountId: uuid(random),
      driveId: uuid(random),
    });
    for (let index = 0; index < 20; index += 1) {
      const a = newContext();
      const b = newContext();
      const driveKey = random.bytes(32).toString('base64url');
      const secret: SandboxSecret = await cipher.encrypt(driveKey, a);
      // Each bit takes one field from B, so 1 to 7 covers every combination.
      for (let mix = 1; mix < 8; mix += 1)
        await expectClosed(
          cipher.decrypt(secret, {
            sandboxId: mix & 1 ? b.sandboxId : a.sandboxId,
            accountId: mix & 2 ? b.accountId : a.accountId,
            driveId: mix & 4 ? b.driveId : a.driveId,
          }),
          `case ${index}, mix ${mix}`,
        );
      // The same IDs in the wrong fields.
      await expectClosed(
        cipher.decrypt(secret, { ...a, accountId: a.driveId, driveId: a.accountId }),
        `case ${index}, swapped`,
      );
      expect(await cipher.decrypt(secret, a)).toBe(driveKey);
    }
  });

  it('refuses to encrypt anything but a canonical 32-byte key', async () => {
    const { random, cipher, context, driveKey } = await sealed(8);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(driveKey.at(-1)!);
    const bad = [
      // Same bytes, but the two unused bits of the last character are set.
      ...[1, 2, 3].map((spare) => driveKey.slice(0, -1) + alphabet[last | spare]!),
      // Same bytes in the standard alphabet.
      Buffer.alloc(32, 0xff).toString('base64'),
      Buffer.alloc(32, 0xff).toString('base64').replace('=', ''),
      `${driveKey}=`,
      `${driveKey}==`,
    ];
    for (let length = 0; length <= 64; length += 1)
      if (length !== 32) bad.push(random.bytes(length).toString('base64url'));
    // Node's decoder skips these characters, so only the canonical check can catch them.
    for (const char of ['\0', '\n', '\r', '\t', ' ', '\x7f', '.', '%', '\u00e9', '\u200b'])
      for (const at of [0, random.int(1, 42), 43])
        bad.push(driveKey.slice(0, at) + char + driveKey.slice(at));
    for (const value of bad)
      await expectClosed(cipher.encrypt(value, context), JSON.stringify(value));
  });
});

describe('kms replies fuzz', () => {
  it('fails closed on data keys of the wrong size', async () => {
    const context = { sandboxId: 's', accountId: 'a', driveId: 'd' };
    const driveKey = Buffer.alloc(32, 7).toString('base64url');
    const good = await new AwsKmsSandboxCipher('k', laxKms()).encrypt(driveKey, context);
    for (const [plaintext, wrapped] of [
      [undefined, 184],
      [0, 184],
      [16, 184],
      [31, 184],
      [33, 184],
      [32, undefined],
      [32, 65_536],
    ] as const) {
      const send = async () => ({
        Plaintext: plaintext === undefined ? undefined : new Uint8Array(plaintext),
        CiphertextBlob: wrapped === undefined ? undefined : new Uint8Array(wrapped),
      });
      const cipher = new AwsKmsSandboxCipher('k', { send } as unknown as Pick<KMSClient, 'send'>);
      const label = `plaintext ${plaintext}, wrapped ${wrapped}`;
      await expectClosed(cipher.encrypt(driveKey, context), label);
      await expectClosed(cipher.decrypt(good, context), label);
    }
  });
});

// ---------------------------------------------------------------- policy.ts: input

const HOSTILE = [
  ...[
    '\0',
    '\n',
    '\r',
    '\t',
    '\x1b',
    '\x7f',
    ' ',
    '.',
    '..',
    '../',
    '/',
    '//',
    '\\',
    '%2e%2e',
    '%00',
  ],
  ...[
    "'",
    '"',
    '`',
    ';',
    '|',
    '&',
    '$(id)',
    '--',
    '*',
    '?',
    '~',
    '{',
    '}',
    '<',
    '>',
    '#',
    '_',
    '@',
  ],
  // Look like a, e, o, a hyphen, a digit and K; then invisible and astral characters.
  ...['\u0430', '\u0435', '\u043e', '\u2010', '\uff11', '\u212a', '\u200b', '\u202e', '\u{1f600}'],
  ...['\u00e4', 'e\u0301', 'A', 'Z', '\ud800'],
];

describe('sandbox name fuzz', () => {
  /** The documented rule, written without a regular expression. */
  const allowed = (name: string) => {
    const alphanumeric = 'abcdefghijklmnopqrstuvwxyz0123456789';
    return (
      name.length >= 3 &&
      name.length <= 48 &&
      [...name].every((char) => char === '-' || alphanumeric.includes(char)) &&
      !name.startsWith('-') &&
      !name.endsWith('-')
    );
  };

  it('accepts exactly the documented names', () => {
    const random = prng(20);
    const counts = { accepted: 0, refused: 0 };
    for (let index = 0; index < 1000; index += 1) {
      const length = random.pick([0, 1, 2, 3, 4, 20, 47, 48, 49, 50, 300]);
      let name = Array.from({ length }, () => random.pick([...'abcxyz0189-'])).join('');
      if (index % 3 === 0) {
        const at = random.int(0, name.length);
        name = name.slice(0, at) + random.pick(HOSTILE) + name.slice(at);
      }
      const code = refusal(() => expect(sandboxName(name)).toBe(name));
      expect(code, JSON.stringify(name)).toBe(allowed(name) ? undefined : 'validation_error');
      counts[code ? 'refused' : 'accepted'] += 1;
    }
    expect(counts.accepted).toBeGreaterThan(100);
    expect(counts.refused).toBeGreaterThan(100);
  });

  it('refuses hostile text at either end or in the middle, and values that are not strings', () => {
    for (const text of HOSTILE)
      for (const name of [text, `${text}abc`, `abc${text}`, `abc${text}def`]) {
        // A double hyphen is allowed inside a name.
        if (name === 'abc--def') continue;
        expect(
          refusal(() => sandboxName(name)),
          JSON.stringify(name),
        ).toBe('validation_error');
      }
    for (const value of [undefined, null, 123, true, ['abc'], { toString: () => 'abc' }])
      expect(refusal(() => sandboxName(value))).toBe('validation_error');
  });
});

describe('sandbox write path fuzz', () => {
  const write = (writePath: unknown, dedicatedDrive = false) =>
    sandboxWritePaths({ name: 'bot', writePath, dedicatedDrive });

  it.each([
    ...['..', '/..', '/../', '/../a', '/a/..', '/a/../', '/a/../b', '/a/../../etc', '/.', '/a/./b'],
    ...['//', '//a', '/a//b', '/a//', '///', 'a', 'a/b', './a', '~/a', 'C:\\a', 'file:///a'],
    ...['\\', '/\\', '/a\\..\\b', '/a\\', '/\\..', '%2e%2e/a', '', ' /a'],
    ...['/a\0', '/\0', '/a\n', '/a\rb', '/a\tb', '/a\x1b[2J', '/a\x7f'],
    ...[`/${'a'.repeat(1024)}`, `/${'a'.repeat(1023)}/`, `/${'a/'.repeat(600)}b`],
  ])('refuses %j on shared and dedicated drives', (path) => {
    expect(refusal(() => write(path))).toBe('validation_error');
    expect(refusal(() => write(path, true))).toBe('validation_error');
  });

  it('refuses the root of a shared drive, however it is written', () => {
    for (const path of ['/', '//', '/.', '/./', '/a/..', '/\0'])
      expect(
        refusal(() => write(path)),
        path,
      ).toBe('validation_error');
  });

  it('keeps percent-encoding as literal text, so it never turns into traversal', () => {
    for (const path of ['/%2e%2e', '/a/%2e%2e/b', '/a%2f..%2fb', '/%252e%252e/a', '/a%00'])
      expect(write(path)).toEqual([path]);
  });

  it('only ever returns one canonical path below the root', () => {
    const random = prng(21);
    const counts = { accepted: 0, refused: 0 };
    const parts = ['a', 'reports', 'q1', '...', '..a', 'a..', '-rf', ...HOSTILE];
    for (let index = 0; index < 1000; index += 1) {
      const segments = Array.from({ length: random.int(1, 5) }, () =>
        index % 2 ? random.pick(parts) : random.pick(['a', 'b-1', '..a', '...', 'x y']),
      );
      const path = `/${segments.join('/')}${random.pick(['', '', '/'])}`;
      let result: string[] = [];
      const code = refusal(() => {
        result = write(path);
      });
      counts[code ? 'refused' : 'accepted'] += 1;
      if (code) {
        expect(code).toBe('validation_error');
        continue;
      }
      const label = JSON.stringify(path);
      expect(result, label).toHaveLength(1);
      const [only] = result as [string];
      expect(only, label).toBe(path.replace(/\/$/u, ''));
      expect(posix.resolve('/', only), label).toBe(only);
      expect(only, label).not.toBe('/');
      expect(only, label).not.toMatch(/[\u0000-\u001f\u007f\\]/u);
    }
    expect(counts.accepted).toBeGreaterThan(100);
    expect(counts.refused).toBeGreaterThan(100);
  });
});

describe('sandbox timeout fuzz', () => {
  const HOSTILE_NUMBERS = [
    ...[Number.NaN, Infinity, -Infinity, -1, 0, -0, 1, 59, 59.999, 60.5, 86_401, 120.5, 300.0001],
    ...[Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_VALUE, Number.MIN_VALUE],
    ...[2 ** 31, 2 ** 32 + 300, null, '', '300', '0x12c', true, [300], {}, 300n, new Date(300)],
  ];

  it.each([
    ['ttlSec', sandboxTtl, 60, 86_400],
    ['idleTimeoutSec', sandboxIdleTimeout, 300, 3600],
  ] as const)('%s accepts only whole seconds in range', (_name, parse, min, max) => {
    for (const value of HOSTILE_NUMBERS)
      expect(
        refusal(() => parse(value)),
        String(value),
      ).toBe('validation_error');
    const random = prng(22);
    for (let index = 0; index < 500; index += 1) {
      const whole = random.pick([
        random.int(-10, max + 10),
        random.int(min - 2, min + 2),
        random.int(max - 2, max + 2),
      ]);
      const inside = whole >= min && whole <= max;
      const code = refusal(() => expect(parse(whole)).toBe(whole));
      expect(code, String(whole)).toBe(inside ? undefined : 'validation_error');
      expect(
        refusal(() => parse(whole + 0.5)),
        `${whole}.5`,
      ).toBe('validation_error');
    }
  });
});

// ---------------------------------------------------------------- policy.ts and billing.ts: money

describe('sandbox usage fuzz', () => {
  const summary = (from: string, to: string) =>
    splitSandboxUsage(new Date(from), new Date(to)).map((part) => [
      part.periodMonth,
      part.billableSeconds,
    ]);
  const wholeSeconds = (from: Date, to: Date) =>
    Math.floor(to.getTime() / 1000) - Math.floor(from.getTime() / 1000);
  const total = (parts: { billableSeconds: number }[]) =>
    parts.reduce((sum, part) => sum + part.billableSeconds, 0);

  it('splits leap days and the new year exactly', () => {
    expect(summary('2026-12-31T23:59:59Z', '2027-01-01T00:00:01Z')).toEqual([
      ['2026-12', 1],
      ['2027-01', 1],
    ]);
    expect(summary('2028-02-29T00:00:00Z', '2028-03-01T00:00:00Z')).toEqual([['2028-02', 86_400]]);
    expect(summary('2028-02-28T23:59:59Z', '2028-03-01T00:00:01Z')).toEqual([
      ['2028-02', 86_401],
      ['2028-03', 1],
    ]);
    expect(summary('2027-02-28T23:59:59Z', '2027-03-01T00:00:01Z')).toEqual([
      ['2027-02', 1],
      ['2027-03', 1],
    ]);
  });

  it('bills nothing for empty, reversed or invalid intervals', () => {
    const random = prng(30);
    const invalid = new Date(Number.NaN);
    for (let index = 0; index < 100; index += 1) {
      const at = Date.UTC(random.int(2000, 2100), random.int(0, 11), random.int(1, 31));
      expect(splitSandboxUsage(new Date(at), new Date(at))).toEqual([]);
      expect(splitSandboxUsage(new Date(at), new Date(at - random.int(1, 1e10)))).toEqual([]);
      expect(splitSandboxUsage(invalid, new Date(at))).toEqual([]);
      expect(splitSandboxUsage(new Date(at), invalid)).toEqual([]);
    }
  });

  it('neither loses nor invents a second, for any interval and any checkpoints', () => {
    const random = prng(31);
    for (let index = 0; index < 300; index += 1) {
      const start =
        Date.UTC(random.int(2024, 2032), random.int(0, 11), random.pick([1, 28, 29, 31])) +
        random.int(-2000, 2000);
      const length = random.pick([1, 999, 1000, 2001, 86_400_000, 40 * 86_400_000, 1e11]);
      const from = new Date(start);
      const to = new Date(start + random.int(1, length));
      const label = `${from.toISOString()} to ${to.toISOString()}`;
      const parts = splitSandboxUsage(from, to);

      expect(total(parts), label).toBe(wholeSeconds(from, to));
      expect(parts[0]!.startedAt, label).toEqual(from);
      expect(parts.at(-1)!.endedAt, label).toEqual(to);
      for (const [at, part] of parts.entries()) {
        expect(part.billableSeconds, label).toBeGreaterThanOrEqual(0);
        expect(part.startedAt.toISOString().slice(0, 7), label).toBe(part.periodMonth);
        const lastInstant = new Date(part.endedAt.getTime() - 1);
        expect(lastInstant.toISOString().slice(0, 7), label).toBe(part.periodMonth);
        if (at) expect(part.startedAt, label).toEqual(parts[at - 1]!.endedAt);
      }

      const cuts = Array.from({ length: 4 }, () => random.int(from.getTime(), to.getTime()));
      const times = [from.getTime(), ...cuts.sort((a, b) => a - b), to.getTime()];
      const pieces = times
        .slice(1)
        .flatMap((end, at) => splitSandboxUsage(new Date(times[at]!), new Date(end)));
      expect(total(pieces), `${label} in pieces`).toBe(total(parts));
    }
  });

  it('handles a century without losing time', () => {
    const from = new Date('2000-01-01T00:00:00Z');
    const to = new Date('2100-01-01T00:00:00Z');
    const parts = splitSandboxUsage(from, to);
    expect(parts).toHaveLength(1200);
    expect(total(parts)).toBe(wholeSeconds(from, to));
  });
});

describe('sandbox overage fuzz', () => {
  it('matches exact integer arithmetic and never bills a fraction or a credit', () => {
    const random = prng(32);
    for (let index = 0; index < 500; index += 1) {
      const plan = random.pick(['developer', 'team'] as const);
      const included = SANDBOX_PLANS[plan].includedSeconds;
      // The most a month can hold: 25 sandboxes for 31 days.
      const seconds = random.pick([
        random.int(0, 25 * 31 * 86_400),
        included + random.int(-2, 2),
        included + 720 * random.int(0, 1000) + random.int(-1, 1),
      ]);
      const rate = random.pick([0, 1, 5, 7, 99_999]);
      const over = BigInt(Math.max(0, seconds - included));
      const exact = (over * BigInt(rate) + 3599n) / 3600n;
      const label = `${plan}, ${seconds} s at ${rate}`;
      const cents = sandboxOverageCents(plan, seconds, rate);
      expect(BigInt(cents), label).toBe(exact);
      expect(sandboxOverageCents(plan, seconds + 1, rate), label).toBeGreaterThanOrEqual(cents);

      const billedCents = random.pick([0, cents, cents + 1, random.int(0, 100_000)]);
      const month = { seconds, billedCents };
      const quoted = sandboxMonthCents(month, PLANS[plan].baseCents, rate);
      expect(quoted, label).toBe(exact > BigInt(billedCents) ? exact : BigInt(billedCents));
      // Without a paid plan there is no overage, only what was billed before.
      expect(sandboxMonthCents(month, PLANS.free.baseCents, rate), label).toBe(BigInt(billedCents));
    }
  });

  it('stays a non-negative whole number for negative and huge totals', () => {
    for (const plan of ['developer', 'team'] as const)
      for (const seconds of [-1, -1e12, Number.MIN_SAFE_INTEGER, 1e12, Number.MAX_SAFE_INTEGER]) {
        const cents = sandboxOverageCents(plan, seconds, 5);
        expect(Number.isInteger(cents) && cents >= 0, `${plan} ${seconds}`).toBe(true);
        if (seconds < 0) expect(cents).toBe(0);
      }
  });
});

// ---------------------------------------------------------------- events.ts

describe('sandbox event redaction fuzz', () => {
  const MARK = 'LEAKED';
  const id = '11111111-1111-4111-8111-111111111111';
  const secrets = [
    ...[`adcred1.${MARK}`, `adk_${MARK}`, `/etc/passwd/${MARK}`, `rm -rf / # ${MARK}`],
    ...[`${id}${MARK}`, `${id}\n${MARK}`, `${MARK}\n${id}`, ` ${id} ${MARK}`],
    ...[`ephemeral_seal ${MARK}`, `unattended_bundle\n${MARK}`],
  ];
  const shapes: ((secret: string) => unknown)[] = [
    (secret) => secret,
    (secret) => [secret],
    (secret) => ({ command: secret }),
    (secret) => Object.assign(new String(id), { secret }),
    (secret) => ({ toString: () => id, toJSON: () => secret }),
    (secret) => new Error(secret),
  ];
  const known = ['accountId', 'sandboxId', 'driveId', 'keyMode', 'durationSec'];
  const extra = [
    ...['command', 'path', 'driveKey', 'apiKey', 'token', 'env', 'error', 'event', 'toJSON'],
    ...['constructor', 'AccountId', 'account_id', MARK],
  ];
  const names: (keyof SandboxEvents)[] = [
    ...(['sandbox.create_requested', 'sandbox.ready', 'sandbox.stopped'] as const),
    ...(['sandbox.woken', 'sandbox.revoked', 'sandbox.deleted'] as const),
    ...(['sandbox.delete_blocked_pending', 'sandbox.exec_completed'] as const),
  ];
  const valid = () => ({
    accountId: id,
    sandboxId: id,
    driveId: id,
    keyMode: 'ephemeral_seal' as const,
    durationSec: 1.5,
  });

  it('drops a secret from any known or unknown field, and keeps the rest', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    let index = 0;
    for (const field of [...known, ...extra])
      for (const secret of secrets)
        for (const shape of shapes) {
          const name = names[index++ % names.length]!;
          const fields = { ...valid(), [field]: shape(secret) };
          const expected: Record<string, unknown> = { event: name, ...valid() };
          if (known.includes(field)) delete expected[field];
          emitSandboxEvent(name, fields);
          const line = String(info.mock.lastCall![0]);
          expect(line, field).not.toContain(MARK);
          expect(JSON.parse(line), field).toEqual(expected);
        }
    expect(info).toHaveBeenCalledTimes(index);
  });

  it('emits only listed fields when every field is hostile', () => {
    const random = prng(40);
    for (let index = 0; index < 300; index += 1) {
      const fields = Object.fromEntries(
        [...known, ...extra].map((field) => [field, random.pick(shapes)(random.pick(secrets))]),
      );
      const name = random.pick(names);
      expect(sandboxEvent(name, fields as unknown as SandboxEvents[typeof name])).toEqual({
        event: name,
      });
    }
  });

  it('drops durations that are not finite and non-negative', () => {
    for (const durationSec of [Number.NaN, Infinity, -Infinity, -1, -0.001])
      expect(sandboxEvent('sandbox.ready', { ...valid(), durationSec })).not.toHaveProperty(
        'durationSec',
      );
  });
});
