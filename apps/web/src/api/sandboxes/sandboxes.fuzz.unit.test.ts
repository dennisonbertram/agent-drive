import { createECDH, createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InMemorySandboxCipher as Cipher } from '../../sandboxes/kms';
import type { SandboxRow } from '../../sandboxes/lifecycle';
import type {
  InMemorySandboxProvider as Provider,
  SandboxStatus,
  MountHealth,
} from '../../sandboxes/provider';

const ROUTER_SECRET = 'router-signing-secret-0123456789abcdef';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
  billing: vi.fn(),
  provider: undefined as unknown,
  cipher: undefined as unknown,
}));
vi.mock('../../db/client', () => ({
  getPool: () => ({ query: h.query }),
  withTransaction: h.transaction,
}));
vi.mock('../../billing/ledger', () => ({
  lockBillingAccount: async () => ({}),
  billingState: h.billing,
  quoteState: () => ({ totalCents: 0n }),
  enforceWriteBudget: async () => undefined,
}));
vi.mock('../../sandboxes/runtime', () => ({
  sandboxProvider: () => h.provider,
  sandboxSecretCipher: () => h.cipher,
  sandboxImageConfig: () => ({ image: 'image', apiOrigin: 'https://agent-drive.test' }),
  sandboxRouter: () => ({ url: 'wss://router.test/ws', secret: ROUTER_SECRET }),
}));

import { InMemorySandboxCipher } from '../../sandboxes/kms';
import { recordStopped } from '../../sandboxes/lifecycle';
import { InMemorySandboxProvider, sandboxAppName } from '../../sandboxes/provider';
import { runSandboxMaintenance } from '../../sandboxes/reconciler';
import { withTransaction } from '../../db/client';
import { ApiError, errorFromDatabase, responseForError } from '../errors';
import { handleInternalSandboxRequest } from './internal';
import { sandboxEndpoint } from './routes';

// ---------------------------------------------------------------- seeded input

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
    chance: (probability: number) => next() < probability,
    pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!,
    some: <T>(items: readonly T[]): T[] => items.filter(() => next() < 0.5),
    bytes: (length: number) => Buffer.from(Array.from({ length }, () => int(0, 255))),
  };
}
type Prng = ReturnType<typeof prng>;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const b64 = (bytes: Buffer) => bytes.toString('base64url');

/** A real P-256 public key. */
function point(random: Prng) {
  const ecdh = createECDH('prime256v1');
  const secret = random.bytes(32);
  secret[0]! &= 0x7f; // Below the group order.
  secret[31]! |= 1;
  ecdh.setPrivateKey(secret);
  return ecdh.getPublicKey();
}
const sealFrom = (random: Prng) => ({
  epk: b64(point(random)),
  iv: b64(random.bytes(12)),
  ct: b64(random.bytes(59)),
});

const HUGE = 'x'.repeat(110 * 1024);
const NOT_TEXT = [null, true, false, 0, 1, -1, 1.5, [], ['x'], {}, { a: 1 }, [[]]];
const BAD_TEXT = ['', '\0', 'a\0b', '\ud800', HUGE, '../..', '__proto__', "' OR 1=1 --"];

/** Never the canonical unpadded base64url of `length` bytes. */
function badBytes(random: Prng, length: number): unknown[] {
  const valid = b64(random.bytes(length));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  // Same bytes, but with a bit set that decoding throws away.
  const loose = valid.slice(0, -1) + alphabet[alphabet.indexOf(valid.at(-1)!) | 1]!;
  return [
    ...NOT_TEXT,
    ...BAD_TEXT,
    b64(random.bytes(length - 1)),
    b64(random.bytes(length + 1)),
    random.bytes(length).toString('hex'),
    `${valid}=`,
    `${valid}\n`,
    ` ${valid}`,
    `+${valid.slice(1)}`,
    `/${valid.slice(1)}`,
    `${valid.slice(0, -1)}\0`,
    ...(length % 3 ? [loose] : []),
  ];
}

function badPoints(random: Prng): unknown[] {
  const change = (edit: (bytes: Buffer) => void) => {
    const bytes = point(random);
    edit(bytes);
    return b64(bytes);
  };
  return [
    ...badBytes(random, 65),
    ...[0, 2, 3, 5, 255].map((kind) => change((bytes) => (bytes[0] = kind))),
    ...[64, 40, 33].map((at) => change((bytes) => (bytes[at]! ^= 1))), // Off the curve.
    b64(point(random).subarray(0, 33)),
    b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64)])),
    b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 0xff)])),
  ];
}

const seconds = (min: number, max: number) => [
  ...[null, true, '300', '', [], [300], {}, 0, -min, -1, 300.5, 1e21, 2 ** 53],
  ...[min - 1, max + 1],
];

/** Own keys, as JSON.parse makes them; `{ __proto__: … }` in source would set the prototype. */
const EXTRAS = [
  '{"__proto__":{"scopes":["manage"],"accountId":"x"}}',
  '{"constructor":{"prototype":{"scopes":["manage"]}}}',
  '{"accountId":"x"}',
  '{"scopes":["manage"]}',
  '{"status":"running"}',
  '{"":1}',
  '{"\\u0000":1}',
].map((text) => JSON.parse(text) as Record<string, unknown>);

const RAW: (string | Uint8Array<ArrayBuffer>)[] = [
  ...[
    '{',
    '[]',
    'null',
    '"x"',
    '1',
    'true',
    '[{}]',
    '{"a":1',
    "{'a':1}",
    '\0',
    '{}{}',
    'undefined',
  ],
  '['.repeat(50_000),
  '['.repeat(50_000) + ']'.repeat(50_000),
  Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), // {"\xff":1}
  `{"name":"${'x'.repeat(300 * 1024)}"}`,
  ' '.repeat(300 * 1024),
];

/** Every body with exactly one field replaced by an invalid value, removed, or added. */
function mutations(
  base: Record<string, unknown>,
  fields: Record<string, unknown[]>,
  required: string[] = [],
) {
  const cases: Record<string, unknown>[] = [];
  for (const [field, values] of Object.entries(fields))
    for (const value of values) cases.push({ ...base, [field]: value });
  for (const field of required)
    cases.push(Object.fromEntries(Object.entries(base).filter(([name]) => name !== field)));
  for (const extra of EXTRAS) cases.push({ ...base, ...extra });
  return cases;
}

const label = (value: unknown) =>
  (value instanceof Uint8Array ? b64(Buffer.from(value)) : (JSON.stringify(value) ?? '')).slice(
    0,
    200,
  );

// ---------------------------------------------------------------- a database with one sandbox

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const DELEGATE = '44444444-4444-4444-8444-444444444444';
const DRIVE = '55555555-5555-4555-8555-555555555555';
const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '66666666-6666-4666-8666-666666666666';
const ACCOUNT_KEY = '77777777-7777-4777-8777-777777777777';

type Row = SandboxRow & {
  daemon_token_hash: string | null;
  drive_id: string;
  issued_by_agent_id: string;
  key_scopes: string[];
  key_write_paths: string[];
};
type Db = {
  row: Row | undefined;
  secret: { kms_key_id: unknown; ciphertext: Buffer } | undefined;
  /** The open stretch of running time. */
  usage: Record<string, unknown> | undefined;
  keyRevoked: boolean;
  grant:
    | { driveIds: unknown; scopes: string[]; writePaths: string[]; issuedBy: unknown }
    | undefined;
  counts: { concurrent: number; total: number };
  /** Committed changes. */
  writes: number;
};
let db: Db;
let provider: Provider;
let unexpectedSql: string[];

const databaseError = (code: string) => Object.assign(new Error('database error'), { code });

/** What Postgres refuses in jsonb although JSON.parse takes it: NUL and unpaired surrogates. */
function jsonb(value: unknown) {
  if (value === null) return null;
  return JSON.parse(String(value), (key, item: unknown) => {
    for (const text of [key, item])
      if (typeof text === 'string' && /\0|\p{Surrogate}/u.test(text)) throw databaseError('22P02');
    return item;
  }) as unknown;
}

/**
 * Evaluates the SQL that the code runs on `sandboxes`, rather than imitating it, so that a changed
 * statement changes what happens here too. Anything it does not know fails the test.
 */
class Sql {
  private readonly tokens: string[];
  private at = 0;
  constructor(
    text: string,
    private readonly params: unknown[],
    private readonly row: Record<string, unknown>,
  ) {
    this.tokens = text.match(/'[^']*'|\$\d+|::\w+(?:\[\])?|\w+|\S/gu) ?? [];
  }
  private accept(token: string) {
    if (this.tokens[this.at] !== token) return false;
    this.at += 1;
    return true;
  }
  private take(token?: string) {
    const next = this.tokens[this.at];
    this.at += 1;
    if (next === undefined || (token && next !== token))
      throw new Error(`Unsupported SQL: ${this.tokens.slice(this.at - 1).join(' ')}`);
    return next;
  }
  private value(): unknown {
    const token = this.take();
    let value: unknown;
    if (token === 'CASE') {
      this.take('WHEN');
      const when = this.condition();
      this.take('THEN');
      const yes = this.value();
      const no = this.accept('ELSE') ? this.value() : null;
      this.take('END');
      value = when ? yes : no;
    } else if (token.startsWith("'")) value = token.slice(1, -1);
    else if (token.startsWith('$')) value = this.params[Number(token.slice(1)) - 1] ?? null;
    else if (token === 'NULL') value = null;
    else if (token === 'now') {
      this.take('(');
      this.take(')');
      value = new Date();
    } else if (token in this.row) value = this.row[token];
    else throw new Error(`Unsupported SQL: ${token}`);
    if (!this.tokens[this.at]?.startsWith('::')) return value;
    return this.take() === '::jsonb' ? jsonb(value) : value;
  }
  private comparison() {
    const left = this.value();
    if (this.accept('IS')) {
      const not = this.accept('NOT');
      this.take('NULL');
      return (left === null) !== not;
    }
    if (this.accept('=')) return left === this.value() && left !== null;
    const not = this.accept('NOT');
    if (!this.accept('IN')) return left === true;
    this.take('(');
    const list: unknown[] = [];
    do list.push(this.value());
    while (this.accept(','));
    this.take(')');
    return list.includes(left) !== not;
  }
  private condition() {
    let result = true;
    do result = this.comparison() && result;
    while (this.accept('AND'));
    return result;
  }
  private end() {
    if (this.at !== this.tokens.length)
      throw new Error(`Unsupported SQL: ${this.tokens.slice(this.at).join(' ')}`);
  }
  matches() {
    const result = this.condition();
    this.end();
    return result;
  }
  changes() {
    const changes: Record<string, unknown> = {};
    do {
      const column = this.take();
      if (!(column in this.row)) throw new Error(`Unknown column: ${column}`);
      this.take('=');
      changes[column] = this.value();
    } while (this.accept(','));
    this.end();
    return changes;
  }
}

const found = (...rows: unknown[]) => ({ rows, rowCount: rows.length });

function onSandboxes(text: string, params: unknown[]) {
  const { row } = db;
  if (!row) return found();
  const update = /^UPDATE sandboxes SET (.+?) WHERE (.+?)(?: RETURNING .+)?$/u.exec(text);
  if (update) {
    if (!new Sql(update[2]!, params, row).matches()) return found();
    db.row = { ...row, ...new Sql(update[1]!, params, row).changes() };
    return found({ ...db.row });
  }
  const select = /^SELECT \* FROM sandboxes WHERE (.+?)(?: ORDER BY id)?(?: FOR UPDATE)?$/u.exec(
    text,
  );
  const remove = /^DELETE FROM sandboxes WHERE (.+)$/u.exec(text);
  const where = select?.[1] ?? remove?.[1];
  if (!where) throw new Error(`Unsupported SQL: ${text}`);
  if (!new Sql(where, params, row).matches()) return found();
  if (remove) db.row = undefined;
  return found({ ...row });
}

function run(text: string, params: unknown[]) {
  const { row } = db;
  const starts = (prefix: string) => text.startsWith(prefix);
  if (starts('SELECT s.*, sd.drive_id')) {
    if (text.includes('s.idempotency_key = $2')) return found();
    return row && row.id === params[0] && row.account_id === params[1]
      ? found({ ...row })
      : found();
  }
  if (starts('SELECT DISTINCT s.account_id')) return found(); // No account to stop.
  if (text.includes('ORDER BY random()')) return row ? found({ ...row }) : found();
  if (starts('SELECT account_id, boot_token_hash'))
    return row?.id === params[0] ? found({ ...row }) : found();
  if (starts('SELECT 1 FROM sandboxes WHERE account_id')) return found(); // The name is free.
  if (starts('SELECT count(*) FILTER')) return found({ ...db.counts });
  if (starts('INSERT INTO sandboxes')) {
    db.row = sandbox({
      id: params[0] as string,
      name: params[5] as string,
      status: 'creating',
      mount_health: 'unmounted',
      mount_health_updated_at: null,
      provider_app_name: null,
      provider_network: null,
      provider_machine_id: null,
      boot_token_hash: params[8] as string,
      daemon_token_hash: null,
      idle_timeout_sec: params[10] as number,
      expires_at: params[11] as Date | null,
      key_mode: params[12] as SandboxRow['key_mode'],
    });
    return found({});
  }
  if (/^(?:SELECT \*|UPDATE|DELETE) ?(?:FROM)? ?sandboxes /u.test(text))
    return onSandboxes(text, params);
  if (starts('SELECT s.account_id, sd.drive_id, x.kms_key_id'))
    return row &&
      db.secret &&
      row.key_mode === 'unattended_bundle' &&
      ['creating', 'starting'].includes(row.status)
      ? found({ ...row, ...db.secret })
      : found();
  if (starts('SELECT 1 FROM sandbox_secrets')) {
    const wanted = params[1] as Buffer | undefined;
    return db.secret && (!wanted || db.secret.ciphertext.equals(wanted)) ? found({}) : found();
  }
  if (starts('DELETE FROM sandbox_secrets')) {
    db.secret = undefined;
    return found();
  }
  if (starts('INSERT INTO sandbox_secrets')) {
    db.secret = { kms_key_id: params[1], ciphertext: params[2] as Buffer };
    return found({});
  }
  if (starts('SELECT id, account_id, started_at, checkpointed_at FROM sandbox_usage_events'))
    return db.usage ? found({ ...db.usage }) : found();
  if (starts('INSERT INTO sandbox_usage_events')) {
    if (params.length === 4 || params[6] === null)
      db.usage ??= {
        id: 'u',
        account_id: ACCOUNT,
        started_at: params[3],
        checkpointed_at: params[3],
      };
    return found({});
  }
  if (starts('UPDATE sandbox_usage_events')) {
    if (params[3]) db.usage = undefined;
    return found({});
  }
  if (starts('UPDATE api_keys SET token_hash')) return db.keyRevoked ? found() : found({});
  if (starts('UPDATE api_keys SET revoked_at')) {
    db.keyRevoked = true;
    return found({});
  }
  if (starts('INSERT INTO api_keys')) {
    db.grant = {
      driveIds: params[4],
      scopes: params[5] as string[],
      writePaths: params[6] as string[],
      issuedBy: params[7],
    };
    return found({ id: 'key' });
  }
  if (starts('SELECT drive_id FROM sandbox_drives')) return found({ drive_id: DRIVE });
  if (starts('SELECT id FROM account_keys')) return found({ id: ACCOUNT_KEY });
  if (starts('SELECT path FROM files')) return found();
  if (
    starts('SELECT 1 FROM accounts') ||
    starts('SELECT 1 FROM drives') ||
    /^INSERT INTO (?:agents|machines|drives|drive_directories|account_key_slots|sandbox_drives) /u.test(
      text,
    )
  )
    return found({ id: 'id' });
  throw new Error(`Unsupported SQL: ${text}`);
}

async function query(sql: string, params: unknown[] = []) {
  if (params.flat().some((value) => typeof value === 'string' && value.includes('\0')))
    throw databaseError('22021');
  const text = sql.trim().replace(/\s+/gu, ' ');
  try {
    const result = run(text, params);
    if (!text.startsWith('SELECT')) db.writes += 1;
    return result;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) unexpectedSql.push(String(error));
    throw error;
  }
}

function sandbox(change: Partial<Row> = {}): Row {
  const app = sandboxAppName(change.id ?? ID);
  return {
    id: ID,
    account_id: ACCOUNT,
    agent_id: OTHER,
    api_key_id: OTHER,
    name: 'box',
    provider_app_name: app,
    provider_network: app,
    provider_machine_id: 'm1',
    size: 'shared-2x-4g',
    status: 'running',
    error_code: null,
    error_message: null,
    mount_health: 'mounted',
    mount_health_updated_at: new Date(),
    pending_uploads: 0,
    conflicts_json: [],
    key_mode: 'ephemeral_seal',
    boot_token_hash: null,
    daemon_token_hash: null,
    boot_public_key: null,
    pending_seal_json: null,
    idle_timeout_sec: 1800,
    expires_at: null,
    last_active_at: new Date(),
    created_at: new Date(),
    drive_id: DRIVE,
    issued_by_agent_id: OWNER,
    key_scopes: ['read', 'write', 'delete'],
    key_write_paths: ['/sandboxes/box'],
    ...change,
  };
}

/** One sandbox in the given state, with its machine running. */
function put(change: Partial<Row> = {}) {
  const row = sandbox(change);
  db = {
    row,
    secret: undefined,
    usage: ['running', 'stopping'].includes(row.status)
      ? { id: 'u', account_id: ACCOUNT, started_at: new Date(), checkpointed_at: new Date() }
      : undefined,
    keyRevoked: false,
    grant: undefined,
    counts: { concurrent: 0, total: 1 },
    writes: 0,
  };
  provider = new InMemorySandboxProvider();
  h.provider = provider;
  const appName = sandboxAppName(row.id);
  provider.machines.set(appName, {
    ref: { appName, network: appName, machineId: 'm1' },
    spec: { sandboxId: row.id, image: '', size: '', bootToken: '', replayState: '', apiOrigin: '' },
    state: 'started',
  });
  return row;
}

// ---------------------------------------------------------------- requests

type Caller = Parameters<typeof sandboxEndpoint>[1];
const manage: Caller = {
  keyId: null,
  accountId: ACCOUNT,
  agentId: OWNER,
  scopes: ['manage'],
  writePaths: [],
  driveIds: [],
};
const delegate = (change: Partial<Caller> = {}): Caller => ({
  keyId: null,
  accountId: ACCOUNT,
  agentId: DELEGATE,
  scopes: ['read', 'write', 'delete', 'delegate'],
  writePaths: [],
  driveIds: [DRIVE],
  ...change,
});

/** Values that no public reply or log line may contain. */
let secrets: string[];
let logged: string[];
type Reply = { status: number; text: string; json: Record<string, unknown> };

async function read(response: Response): Promise<Reply> {
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : {} };
}
function assertNoSecrets(text: string, what: string) {
  const leaked = secrets.filter((secret) => text.includes(secret) || text.includes(hash(secret)));
  expect(leaked, `${what} contains a secret`).toEqual([]);
}

/** A public API call, with errors mapped as api/handler.ts maps them. */
async function call(
  method: 'POST' | 'DELETE',
  path: string[],
  options: { auth?: Caller; body?: unknown; raw?: (typeof RAW)[number]; query?: string } = {},
): Promise<Reply> {
  const raw =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const request = new Request(`https://agent-drive.test/api/v1/sandboxes${options.query ?? ''}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(raw === undefined ? {} : { body: raw }),
  });
  const reply = await sandboxEndpoint(
    request,
    options.auth ?? manage,
    ['sandboxes', ...path],
    new URL(request.url),
  )
    .then((response) => response ?? responseForError(new ApiError('not_found', 'Not found.')))
    .catch((error: unknown) =>
      responseForError(error instanceof ApiError ? error : errorFromDatabase(error)),
    )
    .then(read);
  assertNoSecrets(reply.text, 'A public reply');
  return reply;
}

/** A daemon callback. Its success may carry secrets, its errors may not. */
async function daemon(
  operation: string,
  token: string | undefined,
  options: { body?: unknown; raw?: (typeof RAW)[number]; id?: string } = {},
): Promise<Reply> {
  const method = operation === 'seal' ? 'GET' : 'POST';
  const raw = options.raw ?? JSON.stringify(options.body ?? {});
  const reply = await read(
    await handleInternalSandboxRequest(
      new Request(
        `https://agent-drive.test/api/internal/sandboxes/${options.id ?? db.row?.id ?? ID}/${operation}`,
        {
          method,
          headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
          ...(method === 'POST' ? { body: raw } : {}),
        },
      ),
    ),
  );
  if (reply.status >= 400) assertNoSecrets(reply.text, 'A callback error');
  return reply;
}

const CLEAN = { pendingUploads: 0, conflicts: [] as string[] };
const MOUNTED = { mountHealth: 'mounted', ...CLEAN };

beforeEach(() => {
  secrets = [ROUTER_SECRET];
  logged = [];
  unexpectedSql = [];
  h.query.mockImplementation(query);
  // Rolls back like the real one.
  h.transaction.mockImplementation(async (work: (client: unknown) => Promise<unknown>) => {
    const before = { ...db };
    try {
      return await work({ query });
    } catch (error) {
      db = before;
      throw error;
    }
  });
  h.billing.mockResolvedValue({
    account: { plan: 'team', subscription_status: 'active', spend_cap_cents: null },
    sandbox: { cents: 0n, liveCents: 0n },
  });
  h.cipher = new InMemorySandboxCipher() satisfies Cipher;
  for (const method of ['info', 'error'] as const)
    vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args.join(' ')));
  put();
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(unexpectedSql).toEqual([]);
  assertNoSecrets(logged.join('\n'), 'The log');
});

/** Sends every case; each must get `status` and change nothing. */
async function refusesAll<T>(
  cases: T[],
  send: (item: T) => Promise<Reply>,
  status = 400,
): Promise<void> {
  const { row } = db;
  const machines = provider.machines.size;
  for (const item of cases) {
    const reply = await send(item);
    const what = label(item);
    expect(reply.status, what).toBe(status);
    expect(reply.json, what).toMatchObject({
      error: { code: expect.any(String), message: expect.any(String) },
    });
    expect(db.row, what).toBe(row);
    expect(db.writes, what).toBe(0);
    expect(provider.machines.size, what).toBe(machines);
  }
  expect(({} as Record<string, unknown>).scopes).toBeUndefined();
}

// ---------------------------------------------------------------- 1. hostile input

describe('hostile bodies', () => {
  const create = { name: 'fuzz-box', driveId: DRIVE, ttlSec: 300 };

  /** Every field of a create, with values it must refuse. */
  function createFields(random: Prng): Record<string, unknown[]> {
    const segment = () => random.pick(['a', 'b c', '...', '%2e%2e', 'é']);
    const traversal = Array.from({ length: 20 }, () => {
      const parts = Array.from({ length: random.int(1, 4) }, segment);
      parts.splice(random.int(0, parts.length - 1), 0, random.pick(['.', '..', '']));
      return `/${parts.join('/')}`;
    });
    const junkName = Array.from({ length: 20 }, () => {
      const at = random.int(0, 8);
      return `good${'-name'.slice(0, at)}${random.pick(['A', '_', ' ', '/', '\n', '\0', 'é', '\ud83d\ude00'])}x`;
    });
    return {
      name: [
        ...NOT_TEXT,
        ...BAD_TEXT,
        ...['ab', '-abc', 'abc-', 'abc\n', '\nabc', 'a'.repeat(49)],
        ...junkName,
      ],
      driveId: [
        ...NOT_TEXT,
        ...BAD_TEXT,
        ...[DRIVE.slice(1), `${DRIVE}0`, `${DRIVE}\n`, `{${DRIVE}}`, DRIVE.replaceAll('-', '')],
        ...[DRIVE.replace('-4', '-0'), DRIVE.replace('-8', '-c'), DRIVE.replace('5', 'g')],
      ],
      readOnly: [null, 0, 1, 'true', 'false', '', [], {}],
      writePath: [
        ...NOT_TEXT,
        ...BAD_TEXT,
        ...['/', '//', 'a', 'a/b', '/a\\b', '/a\n', '/a\0', '/a\x7f', '/..', '/.', '/a//'],
        `/${'a'.repeat(1024)}`,
        ...traversal,
      ],
      keyMode: [
        ...['', 'manage', 'UNATTENDED_BUNDLE', 'ephemeral_seal ', 0, 1, false, true, [], {}],
        ['ephemeral_seal'],
        'unattended_bundle', // Without a key.
      ],
      unattendedDriveKey: [...NOT_TEXT, b64(random.bytes(32))], // Without the mode.
      ttlSec: seconds(60, 86_400),
      idleTimeoutSec: seconds(300, 3600),
      newDrive: [...NOT_TEXT, 'x'], // Together with driveId.
    };
  }

  it.each([1, 2, 3])('POST /sandboxes refuses any one bad field (seed %i)', async (seed) => {
    const cases = mutations(create, createFields(prng(seed)), ['name', 'driveId']);
    expect(cases.length).toBeGreaterThan(150);
    for (const auth of [manage, delegate()])
      await refusesAll(cases, (body) => call('POST', [], { auth, body }));
  });

  it('POST /sandboxes refuses several bad fields at once', async () => {
    const random = prng(4);
    const fields = Object.entries(createFields(random));
    const cases = Array.from({ length: 150 }, () => {
      const bad = Array.from({ length: random.int(2, 5) }, () => {
        const [field, values] = random.pick(fields);
        return [field, random.pick(values)] as const;
      });
      // Always one that no other bad field can make valid.
      return { ...create, ...Object.fromEntries(bad), name: random.pick(BAD_TEXT) };
    });
    await refusesAll(cases, (body) => call('POST', [], { body }));
  });

  it('POST /sandboxes refuses a key that is not 32 canonical bytes', async () => {
    const cases = badBytes(prng(5), 32).map((unattendedDriveKey) => ({
      ...create,
      keyMode: 'unattended_bundle',
      unattendedDriveKey,
    }));
    await refusesAll(cases, (body) => call('POST', [], { body }));
  });

  it('POST /sandboxes refuses a bad new drive', async () => {
    const random = prng(6);
    const slot = sealFrom(random);
    const drive = {
      driveId: OTHER,
      name: 'new',
      accountKeyId: ACCOUNT_KEY,
      sealedAccountSlot: slot,
    };
    const slots = mutations(
      slot,
      { epk: badPoints(random), iv: badBytes(random, 12), ct: badBytes(random, 59) },
      ['epk', 'iv', 'ct'],
    );
    const cases = [
      ...mutations(
        drive,
        {
          driveId: [...NOT_TEXT, ...BAD_TEXT],
          name: [...NOT_TEXT, '', '\0', 'a\nb', 'x'.repeat(129), HUGE],
          accountKeyId: [...NOT_TEXT, ...BAD_TEXT],
          sealedAccountSlot: [...NOT_TEXT, 'x', ...slots],
        },
        ['driveId', 'name', 'accountKeyId', 'sealedAccountSlot'],
      ),
      ...NOT_TEXT,
    ];
    await refusesAll(cases, (newDrive) =>
      call('POST', [], { body: { name: 'fuzz-box', newDrive } }),
    );
    // The unchanged body is fine, so each refusal above has one cause.
    expect((await call('POST', [], { body: { name: 'fuzz-box', newDrive: drive } })).status).toBe(
      201,
    );
  });

  it.each([7, 8])('POST seal refuses anything but a well-formed seal (seed %i)', async (seed) => {
    const random = prng(seed);
    put({ status: 'awaiting_seal', boot_public_key: b64(point(random)) });
    const seal = sealFrom(random);
    const cases = mutations(
      seal,
      { epk: badPoints(random), iv: badBytes(random, 12), ct: badBytes(random, 59) },
      ['epk', 'iv', 'ct'],
    );
    await refusesAll(cases, (body) => call('POST', [ID, 'seal'], { body }));
    expect((await call('POST', [ID, 'seal'], { body: seal })).status).toBe(202);
    expect(db.row!.pending_seal_json).toEqual(seal);
  });

  it('POST unattended refuses anything but a canonical 43-character key', async () => {
    const random = prng(9);
    const driveKey = b64(random.bytes(32));
    secrets.push(driveKey);
    const cases = mutations({ driveKey }, { driveKey: badBytes(random, 32) }, ['driveKey']);
    await refusesAll(cases, (body) => call('POST', [ID, 'unattended'], { body }));
    expect((await call('POST', [ID, 'unattended'], { body: { driveKey } })).status).toBe(200);
    expect(db.row!.key_mode).toBe('unattended_bundle');
    expect(db.secret!.ciphertext.includes(Buffer.from(driveKey, 'base64url'))).toBe(false);
  });

  it('POST wake and connect refuse bad options', async () => {
    const wake = mutations({}, { unattended: [null, 0, 1, 'true', '', [], {}] });
    const connect = mutations(
      {},
      { mode: [...NOT_TEXT.filter((value) => value !== null), ...BAD_TEXT, 'SHELL', 'exec '] },
    );
    await refusesAll(connect, (body) => call('POST', [ID, 'connect'], { body }));
    put({ status: 'stopped', mount_health: 'unmounted' });
    await refusesAll(wake, (body) => call('POST', [ID, 'wake'], { body }));
  });

  it('refuses bodies that are not a JSON object, or are too large', async () => {
    for (const action of [[], [ID, 'seal'], [ID, 'unattended']])
      await refusesAll(['', ...RAW], (raw) => call('POST', action, { raw }));
    await refusesAll(RAW, (raw) => call('POST', [ID, 'connect'], { raw }));
    put({ status: 'stopped', mount_health: 'unmounted' });
    await refusesAll(RAW, (raw) => call('POST', [ID, 'wake'], { raw }));
  });

  it('refuses malformed, unknown and foreign sandbox IDs on every route', async () => {
    const routes = [
      ...['seal', 'unattended', 'wake', 'connect', 'stop', 'revoke'].map(
        (action) => ['POST', action] as const,
      ),
      ['DELETE', undefined] as const,
      ['DELETE', 'unattended'] as const,
    ];
    const malformed = ['', 'x', '..', '\0', '%00', HUGE, `${ID}\n`, ` ${ID}`, `${ID}'--`];
    malformed.push(ID.replace('-4', '-9'), ID.replace('-8', '-0'), ID.replaceAll('-', ''));
    for (const [method, action] of routes) {
      const send = (auth: Caller) => (id: string) =>
        call(method, action ? [id, action] : [id], {
          auth,
          ...(method === 'POST' && { body: {} }),
        });
      await refusesAll(malformed, send(manage));
      await refusesAll([OTHER, DRIVE], send(manage), 404);
      await refusesAll([ID], send({ ...manage, accountId: OTHER }), 404);
      await refusesAll([ID], send(delegate({ driveIds: [OTHER] })), 404);
    }
    await refusesAll(
      ['__proto__', 'constructor', 'SEAL', '', 'boot'],
      (action) => call('POST', [ID, action], { body: {} }),
      404,
    );
  });

  it('DELETE takes only an exact force value', async () => {
    const values = ['', '1', '0', 'TRUE', 'yes', 'null', 'true%00', 'true%20', 'x'.repeat(5000)];
    await refusesAll(values, (value) => call('DELETE', [ID], { query: `?force=${value}` }));
  });

  it('hides provider errors, which can hold credentials', async () => {
    const error = () => new Error(`401 for token ${ROUTER_SECRET}`);
    provider.failNext('create', error());
    expect((await call('POST', [], { body: create })).status).toBe(503);
    expect(db.row).toBeUndefined();
    put({ status: 'stopped', mount_health: 'unmounted' });
    provider.failNext('start', error());
    expect((await call('POST', [ID, 'wake'])).status).toBe(503);
    expect(db.row).toMatchObject({ status: 'stopped', boot_token_hash: null });
  });
});

describe('hostile daemon callbacks', () => {
  const [bootToken, daemonToken] = ['boot-token-canary', 'daemon-token-canary'];
  const tokens = { boot_token_hash: hash(bootToken), daemon_token_hash: hash(daemonToken) };
  const paths = [null, {}, 'x', 1, true, [1], [null], [['/a']], ['/a', {}], [undefined]];
  const counts = [null, true, '0', '', [], {}, -1, 0.5, 2 ** 31, 1e21];
  beforeEach(() => {
    secrets.push(bootToken, daemonToken);
    put(tokens);
  });

  it('POST boot refuses anything but a point on the curve', async () => {
    const random = prng(20);
    put({ ...tokens, status: 'starting', daemon_token_hash: null });
    const bootPublicKey = b64(point(random));
    const cases = mutations({ bootPublicKey }, { bootPublicKey: badPoints(random) }, [
      'bootPublicKey',
    ]);
    await refusesAll(cases, (body) => daemon('boot', bootToken, { body }));
    expect((await daemon('boot', bootToken, { body: { bootPublicKey } })).status).toBe(204);
  });

  it('POST heartbeat and idle-stopped refuse malformed reports', async () => {
    const beats = mutations(
      MOUNTED,
      {
        mountHealth: [...NOT_TEXT, ...BAD_TEXT, 'MOUNTED', 'mounted\n'],
        pendingUploads: counts,
        conflicts: paths,
        errorCode: [...NOT_TEXT, 'A', 'a b', 'a\n', 'a\0', '', 'a'.repeat(65), HUGE, 'a1'],
      },
      ['mountHealth', 'pendingUploads', 'conflicts'],
    );
    await refusesAll(beats, (body) => daemon('heartbeat', daemonToken, { body }));
    const stops = [
      ...mutations(CLEAN, { pendingUploads: counts, conflicts: paths }, [
        'pendingUploads',
        'conflicts',
      ]),
      MOUNTED,
      { ...CLEAN, errorCode: 'mount_failed' },
    ];
    await refusesAll(stops, (body) => daemon('idle-stopped', daemonToken, { body }));
  });

  it('refuses bodies that are not a JSON object, or are too large', async () => {
    for (const operation of ['boot', 'heartbeat', 'idle-stopped'])
      await refusesAll(['', ...RAW], (raw) => daemon(operation, bootToken, { raw }));
  });

  it('answers 401 to any other token, before it reads the body', async () => {
    const random = prng(21);
    const wrong = [
      undefined,
      '',
      'null',
      bootToken.slice(1),
      `${bootToken}x`,
      bootToken.toUpperCase(),
    ];
    // A leaked hash is not a token.
    wrong.push(hash(bootToken), hash(daemonToken), `${bootToken} ${bootToken}`, 'x'.repeat(257));
    for (let index = 0; index < 50; index += 1) wrong.push(b64(random.bytes(random.int(1, 64))));
    for (const operation of ['boot', 'seal', 'heartbeat', 'idle-stopped'])
      for (const raw of ['{', JSON.stringify(MOUNTED)])
        await refusesAll(wrong, (token) => daemon(operation, token, { raw }), 401);
    await refusesAll([OTHER], (id) => daemon('heartbeat', daemonToken, { id }), 401);
    const ids = ['x', ID.toUpperCase().replaceAll('1', 'A'), `${ID}0`, `${ID}%00`, '__proto__'];
    await refusesAll(ids, (id) => daemon('heartbeat', daemonToken, { id }), 404);
  });

  it('stores hostile conflict paths that are valid text', async () => {
    const random = prng(22);
    const conflicts = Array.from({ length: 700 }, () =>
      random.pick(['\0', '/a\0b', "/'; DROP TABLE x", '/\u202e', '/\ud83d\ude00', '__proto__', '']),
    );
    const body = { ...MOUNTED, conflicts };
    expect((await daemon('heartbeat', daemonToken, { body })).status).toBe(204);
    expect(db.row!.conflicts_json).toEqual(
      conflicts.slice(0, 500).map((path) => path.replaceAll('\0', '\ufffd')),
    );
  });

  // JSON.stringify writes an unpaired surrogate as `\ud800`, which jsonb refuses (22P02).
  it.each(['heartbeat', 'idle-stopped'])(
    '%s with an unpaired surrogate in a conflict path is not a server error',
    async (operation) => {
      const body = { ...(operation === 'heartbeat' ? MOUNTED : CLEAN), conflicts: ['/a\ud800'] };
      expect((await daemon(operation, daemonToken, { body })).status).toBeLessThan(500);
    },
  );
});

// ---------------------------------------------------------------- 2. authorization

const SCOPES = ['read', 'write', 'delete', 'share', 'delegate'];
/** Whether a key limited to these paths may write all of `/sandboxes/box`. */
const COVERS: [string[], boolean][] = [
  [[], true],
  [['/sandboxes'], true],
  [['/sandboxes/box'], true],
  [['/reports', '/sandboxes/box'], true],
  [['/sandboxes/bo'], false],
  [['/sandboxes/box/in'], false],
  [['/sandboxes/BOX'], false],
  [['/reports'], false],
  [['/'], false],
];
/** Requests that work for the owner when the sandbox has the status. */
const ACTIONS: [string, SandboxStatus, () => Promise<Reply>, (auth: Caller) => Promise<Reply>][] = (
  [
    ['seal', 'awaiting_seal', sealFrom(prng(30))],
    ['connect', 'running', {}],
    ['stop', 'running', {}],
    ['wake', 'stopped', {}],
    ['revoke', 'running', {}],
    ['unattended', 'stopped', { driveKey: b64(prng(31).bytes(32)) }],
  ] as const
).map(([action, status, body]) => {
  const send = (auth: Caller) => call('POST', [ID, action], { auth, body });
  return [action, status, () => send(manage), send];
});
for (const [action, path, query] of [
  ['delete', [ID], ''],
  ['forced delete', [ID], '?force=true'],
  ['unattended off', [ID, 'unattended'], ''],
] as const) {
  const send = (auth: Caller) => call('DELETE', [...path], { auth, query });
  ACTIONS.push([action, 'stopped', () => send(manage), send]);
}
const stateFor = (status: SandboxStatus): Partial<Row> => ({
  status,
  mount_health: status === 'running' ? 'mounted' : 'unmounted',
  boot_public_key: status === 'awaiting_seal' ? b64(point(prng(32))) : null,
});

describe('privilege escalation', () => {
  it.each(ACTIONS)('%s works for the account', async (_name, status, asOwner) => {
    put(stateFor(status));
    expect((await asOwner()).status).toBeLessThan(300);
  });

  it.each(ACTIONS)(
    '%s is refused on a sandbox the delegate key did not create',
    async (_name, status, _asOwner, send) => {
      const random = prng(33);
      const callers = Array.from({ length: 40 }, () =>
        delegate({ scopes: random.some(SCOPES), writePaths: random.pick(COVERS)[0] }),
      );
      callers.push(delegate()); // Everything a delegate can hold.
      // A key with the sandbox's own scopes, an expiry, and any state change none of it.
      for (const change of [
        {},
        { expires_at: new Date(Date.now() + 60_000) },
        { key_scopes: ['read'], key_write_paths: [] },
      ]) {
        put({ ...stateFor(status), ...change });
        await refusesAll(callers, send, 403);
      }
      for (const other of ['creating', 'starting', 'stopping', 'error', 'revoked'] as const) {
        put(stateFor(other));
        await refusesAll(callers.slice(-3), send, 403);
      }
      expect(provider.machines.get(sandboxAppName(ID))!.state).toBe('started');
    },
  );

  it.each(ACTIONS)(
    '%s on its own sandbox needs everything the sandbox holds',
    async (name, status, _asOwner, send) => {
      const random = prng(34);
      for (let index = 0; index < 60; index += 1) {
        const scopes = random.chance(0.4) ? SCOPES : random.some(SCOPES);
        const [writePaths, covers] = random.pick(COVERS);
        const readOnly = random.chance(0.3);
        const expires = random.chance(0.5);
        const row = put({
          ...stateFor(status),
          issued_by_agent_id: DELEGATE,
          expires_at: expires ? new Date(Date.now() + 60_000) : null,
          ...(readOnly && { key_scopes: ['read'], key_write_paths: [] }),
        });
        const holds =
          row.key_scopes.every((scope) => scopes.includes(scope)) && (readOnly || covers);
        const allowed =
          scopes.includes('delegate') &&
          (name.startsWith('unattended') ? false : /revoke|delete/u.test(name) ? expires : holds);
        const what = label({ scopes, writePaths, readOnly, expires });
        const reply = await send(delegate({ scopes, writePaths }));
        if (allowed) expect(reply.status, what).toBeLessThan(300);
        else {
          expect(reply.status, what).toBe(403);
          expect(db.row, what).toBe(row);
        }
      }
    },
  );

  it('never treats an unrestricted sandbox key as inside a restricted one', async () => {
    for (const [writePaths] of COVERS.slice(1)) {
      put({ issued_by_agent_id: DELEGATE, key_write_paths: [] });
      await refusesAll(
        ['connect', 'stop'],
        (action) => call('POST', [ID, action], { auth: delegate({ writePaths }), body: {} }),
        403,
      );
    }
  });

  it('creates only what the delegate key holds', async () => {
    const random = prng(35);
    let created = 0;
    for (let index = 0; index < 150; index += 1) {
      const scopes = random.chance(0.5) ? SCOPES : random.some(SCOPES);
      const [writePaths, covers] = random.pick(COVERS);
      const readOnly = random.chance(0.3);
      const driveIds = random.chance(0.8) ? [DRIVE] : [OTHER];
      const allowed =
        driveIds[0] === DRIVE &&
        [...(readOnly ? ['read'] : ['read', 'write', 'delete']), 'delegate'].every((scope) =>
          scopes.includes(scope),
        ) &&
        (readOnly || covers);
      const row = put();
      const what = label({ scopes, writePaths, readOnly, driveIds });
      const reply = await call('POST', [], {
        auth: delegate({ scopes, writePaths, driveIds }),
        body: { name: 'box', driveId: DRIVE, ttlSec: 60, readOnly },
      });
      expect(reply.status, what).toBe(allowed ? 201 : 403);
      if (!allowed) {
        expect(db.row, what).toBe(row);
        continue;
      }
      created += 1;
      expect(db.grant, what).toEqual({
        driveIds: [DRIVE],
        scopes: readOnly ? ['read'] : ['read', 'write', 'delete'],
        writePaths: readOnly ? [] : ['/sandboxes/box'],
        issuedBy: DELEGATE,
      });
    }
    expect(created).toBeGreaterThan(20);
  });

  it('never stores a drive key or makes a drive for a key without manage', async () => {
    const random = prng(36);
    const unattendedDriveKey = b64(random.bytes(32));
    secrets.push(unattendedDriveKey);
    const newDrive = {
      driveId: DRIVE,
      name: 'new',
      accountKeyId: ACCOUNT_KEY,
      sealedAccountSlot: sealFrom(random),
    };
    const callers = Array.from({ length: 40 }, () =>
      delegate({ scopes: random.some(SCOPES), writePaths: random.pick(COVERS)[0] }),
    );
    callers.push(
      delegate({ scopes: SCOPES }),
      delegate({ scopes: [...SCOPES, 'Manage', 'manage '] }),
    );
    const encrypt = vi.spyOn(h.cipher as Cipher, 'encrypt');
    for (const body of [
      { driveId: DRIVE, keyMode: 'unattended_bundle', unattendedDriveKey },
      { driveId: DRIVE, keyMode: 'unattended_bundle', unattendedDriveKey, readOnly: true },
      { newDrive },
    ])
      await refusesAll(
        callers,
        (auth) => call('POST', [], { auth, body: { name: 'box', ttlSec: 60, ...body } }),
        403,
      );
    expect(encrypt).not.toHaveBeenCalled();
  });

  it.each([
    ['developer', 50, 5],
    ['team', 250, 25],
  ] as const)('caps a %s account at %i sandboxes, %i at once', async (plan, limit, atOnce) => {
    h.billing.mockResolvedValue({
      account: { plan, subscription_status: 'active', spend_cap_cents: null },
      sandbox: { cents: 0n, liveCents: 0n },
    });
    const random = prng(limit);
    const totals = [0, 1, 49, 50, 51, 249, 250, 251, 2 ** 31 - 1];
    for (let index = 0; index < 30; index += 1) totals.push(random.int(0, 2 * limit));
    const body = { name: 'box', driveId: DRIVE, ttlSec: 60 };
    for (const auth of [manage, delegate()])
      for (const total of totals)
        for (const concurrent of [0, atOnce - 1, atOnce, atOnce + 1]) {
          const row = put();
          db.counts = { concurrent, total };
          const reply = await call('POST', [], { auth, body });
          const what = label({ total, concurrent });
          if (concurrent < atOnce && total < limit) {
            expect(reply.status, what).toBe(201);
            continue;
          }
          expect(reply.status, what).toBe(429);
          expect(reply.json, what).toMatchObject({
            error: {
              detail: concurrent < atOnce ? 'sandbox_limit_exceeded' : 'concurrency_limit_exceeded',
            },
          });
          expect(db.row, what).toBe(row);
          expect(provider.machines.size, what).toBe(1);
        }
    // Waking adds no sandbox, so only the number at once counts.
    for (const concurrent of [atOnce - 1, atOnce]) {
      put(stateFor('stopped'));
      db.counts = { concurrent, total: limit + 1 };
      expect((await call('POST', [ID, 'wake'])).status).toBe(concurrent < atOnce ? 202 : 429);
    }
  });
});

// ---------------------------------------------------------------- 3. state machine

const STATUSES: SandboxStatus[] = [
  'creating',
  'starting',
  'awaiting_seal',
  'running',
  'stopping',
  'stopped',
  'error',
  'revoked',
  'deleting',
];

describe('every operation in every state', () => {
  const [bootToken, daemonToken] = ['boot-token-canary', 'daemon-token-canary'];
  const seal = sealFrom(prng(40));
  const bootPublicKey = b64(point(prng(41)));
  beforeEach(() => void secrets.push(bootToken, daemonToken));

  /** Statuses that accept it, and the status it leads to. Elsewhere: 409 and no change. */
  const publicTable: [
    string,
    (typeof STATUSES)[number][],
    SandboxStatus | 'same' | 'gone',
    unknown,
  ][] = [
    ['seal', ['awaiting_seal'], 'same', seal],
    ['connect', ['running'], 'same', {}],
    ['stop', ['starting', 'awaiting_seal', 'running', 'stopping', 'stopped'], 'stopping', {}],
    ['wake', ['stopped', 'error'], 'starting', {}],
    ['revoke', STATUSES.filter((status) => status !== 'deleting'), 'revoked', {}],
    [
      'unattended',
      STATUSES.filter((status) => status !== 'revoked' && status !== 'deleting'),
      'same',
      { driveKey: b64(prng(42).bytes(32)) },
    ],
  ];
  it.each(publicTable)('%s', async (action, accepted, next, body) => {
    for (const status of STATUSES) {
      const row = put({ ...stateFor(status), boot_token_hash: hash(bootToken) });
      const reply = await call('POST', [ID, action], { body });
      if (!accepted.includes(status)) {
        expect(reply.status, status).toBe(409);
        expect(db.row, status).toBe(row);
        continue;
      }
      expect(reply.status, status).toBeLessThan(300);
      const same = next === 'same' || (action === 'stop' && status === 'stopped');
      expect(db.row!.status, status).toBe(same ? status : next);
      if (next === 'revoked' && status !== 'revoked') {
        expect(db.row, status).toMatchObject({ boot_token_hash: null, daemon_token_hash: null });
        expect(db.keyRevoked, status).toBe(true);
      }
      // A new boot makes the token of the last one worthless.
      if (next === 'starting') expect((await daemon('seal', bootToken)).status).toBe(401);
    }
  });

  it('boot only while booting, and never once a seal was handed over', async () => {
    for (const status of STATUSES)
      for (const daemon_token_hash of [null, hash(daemonToken)]) {
        const row = put({
          ...stateFor(status),
          boot_token_hash: hash(bootToken),
          daemon_token_hash,
        });
        const reply = await daemon('boot', bootToken, { body: { bootPublicKey } });
        const accepted = ['creating', 'starting'].includes(status) && !daemon_token_hash;
        expect(reply.status, status).toBe(accepted ? 204 : 409);
        if (accepted) expect(db.row!.status).toBe('awaiting_seal');
        else expect(db.row, status).toBe(row);
      }
  });

  it('hands a seal over only to a boot that waits for one', async () => {
    for (const status of STATUSES)
      for (const pending_seal_json of [null, seal])
        for (const repeated of [false, true]) {
          const row = put({
            ...stateFor(status),
            boot_token_hash: hash(bootToken),
            daemon_token_hash: repeated ? hash(daemonToken) : null,
            pending_seal_json,
          });
          const reply = await daemon('seal', bootToken);
          const waiting = status === 'awaiting_seal' || (status === 'starting' && repeated);
          const what = label({ status, repeated, sealed: !!pending_seal_json });
          if (waiting && pending_seal_json) {
            expect(reply.status, what).toBe(200);
            expect(reply.json.sealedDriveKey, what).toEqual(seal);
            expect(db.row!.daemon_token_hash, what).toBe(hash(String(reply.json.daemonToken)));
            // The token of a reply that was lost is dead.
            expect((await daemon('heartbeat', daemonToken, { body: MOUNTED })).status).toBe(401);
          } else {
            expect(reply.status, what).toBe(waiting || status === 'stopping' ? 202 : 409);
            expect(db.row, what).toBe(row);
          }
        }
  });

  it('never takes the daemon token for boot or a seal', async () => {
    for (const status of STATUSES) {
      put({
        ...stateFor(status),
        boot_token_hash: hash(bootToken),
        daemon_token_hash: hash(daemonToken),
        pending_seal_json: seal,
      });
      await refusesAll(
        ['boot', 'seal'],
        (operation) => daemon(operation, daemonToken, { body: { bootPublicKey } }),
        401,
      );
    }
  });

  // internal.ts `authorize` takes the boot token for reports on purpose: a daemon that is told to
  // stop before anyone sealed a key has no other token. So these pin down what it must not reach.
  it('never lets a boot token report a sandbox ready, clear its own seal or clear a warning', async () => {
    for (const status of ['creating', 'starting', 'awaiting_seal', 'stopping'] as const)
      for (const mountHealth of ['mounted', 'degraded'] as const)
        for (const daemon_token_hash of [null, hash(daemonToken)]) {
          put({
            ...stateFor(status),
            boot_token_hash: hash(bootToken),
            daemon_token_hash,
            pending_seal_json: seal,
            error_code: 'unsaved_uploads',
          });
          db.usage = undefined;
          const body = { mountHealth, ...CLEAN };
          expect((await daemon('heartbeat', bootToken, { body })).status).toBe(204);
          expect(db.usage, status).toBeUndefined();
          expect(db.row, status).toMatchObject({
            status,
            boot_token_hash: hash(bootToken),
            daemon_token_hash,
            pending_seal_json: seal,
            error_code: 'unsaved_uploads',
          });
        }
  });

  it('ends the boot token and the seal with the first heartbeat of the daemon token', async () => {
    for (const status of ['starting', 'running', 'stopping'] as const)
      for (const mountHealth of ['mounted', 'degraded'] as const) {
        put({
          ...stateFor(status),
          boot_token_hash: hash(bootToken),
          daemon_token_hash: hash(daemonToken),
          pending_seal_json: seal,
        });
        const body = { mountHealth, ...CLEAN };
        expect((await daemon('heartbeat', daemonToken, { body })).status).toBe(204);
        expect(db.row).toMatchObject({ boot_token_hash: null, pending_seal_json: null });
        expect(db.row!.status).toBe(
          status === 'starting' && mountHealth === 'mounted' ? 'running' : status,
        );
        await refusesAllAfter(['boot', 'seal', 'heartbeat', 'idle-stopped']);
      }
    async function refusesAllAfter(operations: string[]) {
      db.writes = 0;
      await refusesAll(operations, (operation) => daemon(operation, bootToken), 401);
    }
  });
});

describe('unsaved files', () => {
  type Outcome = Parameters<typeof recordStopped>[2];
  const forceDelete = () => call('DELETE', [ID], { query: '?force=true' });

  it('every unconfirmed stop of a mounted sandbox blocks a delete that is not forced', async () => {
    const outcomes: Outcome[] = [
      {},
      { errorCode: 'machine_lost' },
      { errorCode: 'boot_timeout', at: new Date(0) },
      { errorCode: 'mount_failed', ...CLEAN },
      { errorCode: 'flush_failed', pendingUploads: 3, conflicts: [] },
      { pendingUploads: 0 },
      { conflicts: [] },
    ];
    for (const status of ['starting', 'running', 'stopping'] as const)
      for (const mount_health of ['mounted', 'degraded'] satisfies MountHealth[])
        for (const error_code of [null, 'unsaved_uploads', 'delete_pending', 'boot_timeout'])
          for (const outcome of outcomes) {
            const what = label({ status, mount_health, error_code, outcome });
            const row = put({ status, mount_health, error_code });
            const deleted = await withTransaction((client) =>
              recordStopped(client, { ...row }, outcome),
            );
            expect(deleted, what).toBe(false);
            expect(db.row, what).toMatchObject({
              error_code: 'unsaved_uploads',
              boot_token_hash: null,
              daemon_token_hash: null,
            });
            const stopped = db.row;
            const refused = await call('DELETE', [ID]);
            expect(refused.status, what).toBe(409);
            expect(refused.json, what).toMatchObject({ error: { detail: 'unsaved_uploads' } });
            expect(db.row, what).toBe(stopped);
            expect((await forceDelete()).json, what).toEqual({ id: ID, deleted: true });
            expect(db.row, what).toBeUndefined();
          }
  });

  it('counts block a delete in every state but deleting', async () => {
    for (const status of STATUSES)
      for (const counts of [{ pending_uploads: 1 }, { conflicts_json: ['/a'] }]) {
        const row = put({ ...stateFor(status), ...counts });
        const reply = await call('DELETE', [ID]);
        expect(reply.status, status).toBe(status === 'deleting' ? 200 : 409);
        if (status !== 'deleting') expect(db.row, status).toBe(row);
      }
  });

  /**
   * A sandbox that stopped cleanly but with a conflict is woken, and that boot ends without ever
   * mounting the drive. Its report of zero files says nothing about the conflict on the disk.
   */
  async function wakeThatNeverMounts(end: 'idle' | 'stopped' | 'wrong key') {
    const random = prng(50);
    put({ daemon_token_hash: hash('first') });
    const statuses = [
      await daemon('idle-stopped', 'first', { body: { ...CLEAN, conflicts: ['/a (conflict)'] } }),
      await call('DELETE', [ID]), // Refused, as it should be.
      await call('POST', [ID, 'wake']),
    ].map(({ status }) => status);
    const { bootToken } = provider.machines.get(sandboxAppName(ID))!.spec;
    const boot = { body: { bootPublicKey: b64(point(random)) } };
    statuses.push((await daemon('boot', bootToken, boot)).status);
    const unmounted = { mountHealth: 'unmounted', ...CLEAN };
    if (end === 'idle')
      statuses.push((await daemon('idle-stopped', bootToken, { body: CLEAN })).status);
    if (end === 'stopped') {
      await call('POST', [ID, 'stop']);
      statuses.push((await daemon('heartbeat', bootToken, { body: unmounted })).status);
    }
    if (end === 'wrong key') {
      await call('POST', [ID, 'seal'], { body: sealFrom(random) });
      const { daemonToken } = (await daemon('seal', bootToken)).json;
      const body = { ...unmounted, errorCode: 'key_unseal_failed' };
      statuses.push((await daemon('heartbeat', String(daemonToken), { body })).status);
    }
    const { status } = db.row!;
    return { statuses, status, deletion: await call('DELETE', [ID]) };
  }
  const ends = ['idle', 'stopped', 'wrong key'] as const;

  it.each(ends)('a boot that ends (%s) before it mounts reports its stop', async (end) => {
    const { statuses, status } = await wakeThatNeverMounts(end);
    expect(statuses).toEqual([204, 409, 202, 204, 204]);
    expect(status).toBe(end === 'wrong key' ? 'error' : 'stopped');
  });
  it.each(ends)(
    'a boot that ends (%s) before it mounts keeps the conflicts from before',
    async (end) => {
      expect((await wakeThatNeverMounts(end)).deletion.status).toBe(409);
    },
  );

  async function revokeAfterUnconfirmedStop() {
    put({ status: 'stopped', mount_health: 'unmounted', error_code: 'unsaved_uploads' });
    const before = await call('DELETE', [ID]);
    const revoked = await call('POST', [ID, 'revoke']);
    return { statuses: [before.status, revoked.status], deletion: await call('DELETE', [ID]) };
  }
  it('blocks the delete until the sandbox is revoked', async () => {
    expect((await revokeAfterUnconfirmedStop()).statuses).toEqual([409, 200]);
  });
  it('revoke keeps the mark of an unconfirmed stop', async () => {
    expect((await revokeAfterUnconfirmedStop()).deletion.status).toBe(409);
  });
});

describe('random walks', () => {
  it('keep every invariant, whatever the order of calls', async () => {
    const seen = new Set<string>();
    for (let seed = 100; seed < 160; seed += 1) await walk(seed, seen);
    // Otherwise the walks would prove little.
    for (const status of STATUSES.filter((name) => name !== 'creating' && name !== 'deleting'))
      expect(seen).toContain(status);
    expect(seen).toContain('unsaved');
    expect(seen).toContain('unsaved, delete refused');
    expect(seen).toContain('gone');
  });

  async function walk(seed: number, seen: Set<string>) {
    const random = prng(seed);
    const trace: string[] = [];
    const driveKey = b64(random.bytes(32));
    secrets = [ROUTER_SECRET, driveKey];
    /** Tokens that must work now, and every token there ever was. */
    const live = new Map<string, 'boot' | 'daemon'>();
    const issued: string[] = ['junk'];
    let bootToken = '';
    const issue = (token: string, kind: 'boot' | 'daemon') => {
      for (const [old, its] of live) if (kind === 'boot' || its === kind) live.delete(old);
      live.set(token, kind);
      if (kind === 'boot') bootToken = token;
      issued.push(token);
      secrets.push(token);
    };
    /** Whether the drive was mounted in this boot, and whether a stop may have left files. */
    let mounted = false;
    let unsaved = false;

    put(stateFor('stopped'));
    const created = await call('POST', [], { body: { name: 'box', driveId: DRIVE } });
    expect(created.status).toBe(201);
    const id = db.row!.id;
    const machine = () => provider.machines.get(sandboxAppName(id));
    issue(machine()!.spec.bootToken, 'boot');

    const nextStep = (): string => {
      const row = db.row!;
      const booted = !!row.daemon_token_hash;
      if (row.status === 'starting') return booted ? 'beat' : 'boot';
      if (row.status === 'awaiting_seal') return row.pending_seal_json ? 'take' : 'seal';
      if (row.status === 'running') return random.pick(['beat', 'stop', 'final', 'silence']);
      if (row.status === 'stopping') return random.pick(['final', 'idle', 'silence']);
      return 'wake';
    };
    const anyOp = [
      ...['boot', 'take', 'beat', 'final', 'idle', 'seal', 'wake', 'stop', 'delete', 'silence'],
      ...['unattended', 'unattended off', 'failed wake'],
    ];

    for (let step = 0; step < 45 && db.row; step += 1) {
      const before = db.row;
      const expectedStep = random.chance(0.6);
      const op = expectedStep ? nextStep() : random.chance(0.03) ? 'revoke' : random.pick(anyOp);
      const wanted = op === 'boot' || op === 'take' ? 'boot' : random.pick(['daemon', 'boot']);
      const right = [...live].find(([, kind]) => kind === wanted)?.[0];
      const token = random.chance(0.75) && right ? right : random.pick(issued);
      const kind = live.get(token);
      const report = {
        pendingUploads: random.pick([0, 0, 1, 7]),
        conflicts: random.pick([[], [], ['/c']]),
      };
      const what = () => `seed ${seed}: ${trace.join(' > ')}`;
      let reply: Reply | undefined;
      let confirmed = false;

      const callback = async (operation: string, body?: unknown) => {
        reply = await daemon(operation, token, { body });
        const may = kind && (kind === 'boot' || !['boot', 'seal'].includes(operation));
        trace.push(`${operation} (${kind ?? 'dead'} token) ${reply.status}`);
        if (may) expect(reply.status, what()).not.toBe(401);
        else expect(reply.status, what()).toBe(401);
        return reply.status;
      };
      const request = async (method: 'POST' | 'DELETE', path: string[], options = {}) => {
        reply = await call(method, [id, ...path], options);
        trace.push(`${op} ${reply.status}`);
        return reply.status;
      };

      if (op === 'boot') await callback('boot', { bootPublicKey: b64(point(random)) });
      else if (op === 'take') {
        if ((await callback('seal')) === 200) {
          for (const secret of ['daemonToken', 'apiKey']) expect(reply!.json[secret]).toBeTruthy();
          issue(String(reply!.json.daemonToken), 'daemon');
          secrets.push(String(reply!.json.apiKey));
        }
      } else if (op === 'beat') {
        const mountHealth = random.pick(['mounted', 'mounted', 'degraded']);
        const status = await callback('heartbeat', { mountHealth, ...report });
        if (status === 204 && kind === 'daemon') {
          mounted = true;
          if (mountHealth === 'mounted') unsaved = false;
          for (const [old, its] of live) if (its === 'boot') live.delete(old);
          expect((await daemon('seal', bootToken)).status, what()).toBe(401);
        }
      } else if (op === 'final' || op === 'idle') {
        const errorCode = op === 'final' && random.chance(0.4) ? 'mount_failed' : undefined;
        const status =
          op === 'idle'
            ? await callback('idle-stopped', report)
            : await callback('heartbeat', {
                mountHealth: 'unmounted',
                ...report,
                ...(errorCode && { errorCode }),
              });
        confirmed = !errorCode;
        const its = machine();
        if (status === 204 && its) its.state = 'stopped';
      } else if (op === 'silence') {
        // Nothing is heard for 20 minutes, and the reconciler runs.
        const old = new Date(Date.now() - 20 * 60_000);
        db.row = {
          ...before,
          created_at: old,
          last_active_at: old,
          mount_health_updated_at: before.mount_health_updated_at && old,
        };
        await runSandboxMaintenance();
        trace.push('silence');
      } else if (op === 'wake' || op === 'failed wake') {
        if (op === 'failed wake') provider.failNext('start');
        const status = await request('POST', ['wake']);
        // Not used up when the wake was refused earlier.
        if (op === 'failed wake' && status !== 503)
          await provider.start({ appName: '', network: '', machineId: '' }).catch(() => undefined);
        if (status === 202 || status === 503) {
          mounted = false;
          live.clear();
        }
        if (status === 202) issue(machine()!.spec.bootToken, 'boot');
      } else if (op === 'seal') await request('POST', ['seal'], { body: sealFrom(random) });
      else if (op === 'unattended') await request('POST', ['unattended'], { body: { driveKey } });
      else if (op === 'unattended off') await request('DELETE', ['unattended']);
      else if (op === 'revoke') {
        // The mark stays only when no stop is needed; otherwise `stop_pending` replaces it.
        if ((await request('POST', ['revoke'])) === 200 && before.status !== 'stopped')
          unsaved = false;
      } else if (op === 'delete') {
        const force = random.chance(0.1);
        const status = await request('DELETE', [], { query: `?force=${force}` });
        const blocked =
          !force &&
          (unsaved ||
            before.error_code === 'unsaved_uploads' ||
            before.pending_uploads > 0 ||
            before.conflicts_json.length > 0);
        if (blocked) {
          expect(status, what()).toBe(409);
          expect(db.row, what()).toBe(before);
          if (unsaved) seen.add('unsaved, delete refused');
        } else if (!force && ['running', 'stopping'].includes(before.status)) {
          expect(status, what()).toBe(202);
          expect(db.row, what()).toMatchObject({
            status: 'stopping',
            error_code: 'delete_pending',
          });
        } else expect(db.row, what()).toBeUndefined();
      } else await request('POST', [op]);

      if (reply) expect(reply.status, what()).toBeLessThan(op === 'failed wake' ? 504 : 500);
      const row = db.row;
      if (!row) {
        seen.add('gone');
        expect(machine(), what()).toBeUndefined();
        break;
      }
      seen.add(row.status);
      const ended = ['stopped', 'error', 'revoked', 'deleting'].includes(row.status);
      if (ended) live.clear();
      const stoppedNow = ['stopped', 'error'].includes(row.status) && row.status !== before.status;
      if (stoppedNow && mounted && !confirmed) unsaved = true;
      if (unsaved) seen.add('unsaved');

      const hashOf = (its: string) => {
        const current = [...live].find(([, each]) => each === its)?.[0];
        return current === undefined ? null : hash(current);
      };
      expect(row.boot_token_hash, what()).toBe(hashOf('boot'));
      expect(row.daemon_token_hash, what()).toBe(hashOf('daemon'));
      if (!row.boot_token_hash) expect(row.pending_seal_json, what()).toBeNull();
      if (unsaved) expect(row.error_code, what()).toBe('unsaved_uploads');
      if (row.status === 'running') {
        expect(mounted, what()).toBe(true);
        expect(db.usage, what()).toBeDefined();
      }
      if (row.status !== 'running' && row.status !== 'stopping')
        expect(db.usage, what()).toBeUndefined();
      if (row.status === 'revoked') {
        expect(db.keyRevoked, what()).toBe(true);
        expect(db.secret, what()).toBeUndefined();
      }
    }
    assertNoSecrets(logged.join('\n'), 'The log');
  }
});
