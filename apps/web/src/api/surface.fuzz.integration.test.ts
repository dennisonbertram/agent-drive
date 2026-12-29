// Random operation sequences against the real API, Postgres and MinIO, compared after every step
// with a small model of the drive. One fault at a time is injected into a database query, a COMMIT
// or a storage call. Every random value comes from a seeded generator, so a failure repeats.
// FUZZ_FULL=1 runs every seed and every fault step (about 10 minutes).
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type FaultMode = 'before' | 'after' | 'rolled-back';
// The step counter covers database queries, COMMITs and storage calls made by the API code.
const fault = vi.hoisted(() => ({
  armed: false,
  at: -1,
  mode: 'before' as 'before' | 'after' | 'rolled-back',
  count: 0,
  hit: '',
}));

vi.mock('../db/client', async (original) => {
  const actual = await original<typeof import('../db/client')>();
  const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    if (!fault.armed || fault.count++ !== fault.at) return run();
    fault.hit = label;
    if (fault.mode !== 'before') await run();
    throw new Error(`injected ${fault.mode} ${label}`);
  };
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, name) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const value = (object as any)[name];
        if (name === 'query')
          return (...args: unknown[]) =>
            step(`query ${String(args[0]).replace(/\s+/g, ' ').slice(0, 90)}`, () =>
              value.apply(object, args),
            );
        if (name === 'connect') return async () => wrap((await value.call(object)) as object);
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
  return {
    ...actual,
    getPool: () => wrap(actual.getPool()),
    withTransaction: async <T>(callback: (client: PoolClient) => Promise<T>): Promise<T> => {
      const rollback = new Error('rollback');
      let lost = '';
      try {
        const result = await actual.withTransaction(async (client) => {
          const value = await callback(wrap(client));
          if (fault.armed && fault.count++ === fault.at) {
            lost = fault.mode;
            fault.hit = 'COMMIT';
            if (lost !== 'after') throw rollback;
          }
          return value;
        });
        if (lost) throw new actual.TransactionCommitUnknownError(new Error('lost'));
        return result;
      } catch (error) {
        if (error === rollback && lost === 'rolled-back')
          throw new actual.TransactionCommitUnknownError(new Error('lost'));
        throw error;
      }
    },
  };
});

vi.mock('./storage', async (original) => {
  const actual = await original<typeof import('./storage')>();
  const wrap =
    <A extends unknown[], R>(name: string, run: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (!fault.armed || fault.count++ !== fault.at) return run(...args);
      fault.hit = name;
      if (fault.mode !== 'before') await run(...args);
      throw new Error(`injected ${fault.mode} ${name}`);
    };
  return {
    ...actual,
    copyObject: vi.fn(wrap('copyObject', actual.copyObject)),
    deleteObject: wrap('deleteObject', actual.deleteObject),
    objectInfo: vi.fn(wrap('objectInfo', actual.objectInfo)),
    presignedUpload: wrap('presignedUpload', actual.presignedUpload),
    presignedDownload: vi.fn(wrap('presignedDownload', actual.presignedDownload)),
  };
});

import { runDeletionMaintenance } from './deletion';
import { handleApiRequest, handleConsoleApiRequest, handlePublicShareRequest } from './handler';
import { copyObject, deleteObject, putObject, storageBucket, storageClient } from './storage';

const FULL = process.env.FUZZ_FULL === '1';
const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://agent_drive:agent_drive_local_only@localhost:5432/agent_drive',
});
const root = 'http://agent-drive.test/api/v1';
const accounts: string[] = [];

/** mulberry32 */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: ArrayLike<T>): T => items[int(items.length)]!;
  return { int, pick };
}
type Random = ReturnType<typeof random>;

type Drive = { accountId: string; agentId: string; driveId: string; token: string };
type Version = { id: string; key: string; wrapped: string; size: number };
type File = { id: string; path: string; deleted: boolean; current: number; versions: Version[] };
type State = { files: File[]; dirs: string[]; quota: number; reserved: number };

async function fixture(quota = 1_000_000): Promise<Drive> {
  const one = async (sql: string, params: unknown[]) =>
    (await pool.query<{ id: string }>(sql, params)).rows[0]!.id;
  const accountId = await one('INSERT INTO accounts (name) VALUES ($1) RETURNING id', [
    `surface-fuzz-${randomUUID()}`,
  ]);
  accounts.push(accountId);
  const agentId = await one('INSERT INTO agents (account_id,name) VALUES ($1,$2) RETURNING id', [
    accountId,
    'fuzz-agent',
  ]);
  const driveId = await one(
    'INSERT INTO drives (account_id,name,quota_bytes) VALUES ($1,$2,$3) RETURNING id',
    [accountId, 'fuzz-drive', quota],
  );
  const token = `adk_${randomUUID()}`;
  await pool.query(
    `INSERT INTO api_keys (account_id,agent_id,label,token_hash,drive_ids,scopes)
     VALUES ($1,$2,'fuzz',$3,$4::uuid[],ARRAY['read','write','delete','share']::text[])`,
    [accountId, agentId, createHash('sha256').update(token).digest('hex'), [driveId]],
  );
  return { accountId, agentId, driveId, token };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; body: any };
async function call(d: Drive, method: string, path: string, body?: unknown): Promise<Reply> {
  const response = await handleApiRequest(
    new Request(`${root}/${path}`, {
      method,
      headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: await response.json() };
}
const post = (d: Drive, op: string, body: unknown) =>
  call(d, 'POST', `drives/${d.driveId}/${op}`, body);
const get = (d: Drive, op: string, query: Record<string, string | number> = {}) =>
  call(
    d,
    'GET',
    `drives/${d.driveId}/${op}?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}`,
  );

async function load(d: Drive): Promise<State> {
  const files = await pool.query(
    `SELECT f.id, f.path, f.deleted_at IS NOT NULL AS deleted, f.current_version_id AS current,
            v.id AS vid, v.object_key, v.wrapped_key, v.ciphertext_size
       FROM files f LEFT JOIN versions v ON v.file_id = f.id
      WHERE f.drive_id = $1 ORDER BY f.path COLLATE "C", v.created_at, v.id`,
    [d.driveId],
  );
  const byId = new Map<string, File>();
  for (const row of files.rows) {
    const file: File = byId.get(row.id) ?? {
      id: row.id,
      path: row.path,
      deleted: row.deleted,
      current: -1,
      versions: [],
    };
    byId.set(row.id, file);
    if (row.vid === row.current) file.current = file.versions.length;
    file.versions.push({
      id: row.vid,
      key: row.object_key,
      wrapped: row.wrapped_key,
      size: Number(row.ciphertext_size),
    });
  }
  const dirs = await pool.query(
    'SELECT path FROM drive_directories WHERE drive_id=$1 ORDER BY path COLLATE "C"',
    [d.driveId],
  );
  const extra = await pool.query(
    `SELECT quota_bytes, (SELECT COALESCE(sum(ciphertext_size),0) FROM upload_intents
       WHERE drive_id=$1 AND committed_version_id IS NULL AND expires_at > now()) AS reserved
      FROM drives WHERE id=$1`,
    [d.driveId],
  );
  return {
    files: [...byId.values()],
    dirs: dirs.rows.map((row) => row.path),
    quota: Number(extra.rows[0]?.quota_bytes),
    reserved: Number(extra.rows[0]?.reserved),
  };
}

const signature = (s: State) =>
  JSON.stringify([
    s.files
      .map((f) => [f.path, f.deleted, f.current, f.versions.map((v) => v.wrapped)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    [...s.dirs].sort(),
  ]);
const usedBytes = (s: State) =>
  s.files.reduce((n, f) => n + f.versions.reduce((m, v) => m + v.size, 0), 0);

type Op =
  | { kind: 'put'; path: string; size: number; wrapped: string; mode: string; base?: string }
  | { kind: 'move'; path: string; to: string }
  | {
      kind: 'rename';
      path: string;
      to: string;
      source: string;
      target: string | null;
      operationId: string;
    }
  | { kind: 'copy'; path: string; to: string; version?: string }
  | { kind: 'restore'; path: string; version?: string; requireTrashed?: true }
  | { kind: 'delete'; path: string }
  | { kind: 'unlink'; path: string; version: string }
  | { kind: 'mkdir'; path: string }
  | { kind: 'rmdir'; path: string };

/** The state after `op`, or undefined when the documented rules refuse it. */
function apply(before: State, op: Op): State | undefined {
  const s = structuredClone(before);
  const at = (path: string) => s.files.find((f) => f.path === path);
  const under = (path: string, parent: string) => path.startsWith(`${parent}/`);
  const dirBlocks = (path: string) => s.dirs.some((x) => x === path || under(x, path));
  const collides = (path: string, except?: File) =>
    s.files.some((f) => !f.deleted && f !== except && (under(path, f.path) || under(f.path, path)));
  const fits = (size: number, reserved = 0) => usedBytes(s) + reserved + size <= s.quota;
  const add = (file: File | undefined, path: string, wrapped: string, size: number) => {
    const target = file ?? { id: '', path, deleted: false, current: 0, versions: [] };
    if (!file) s.files.push(target);
    target.versions.push({ id: '', key: '', wrapped, size });
    target.current = target.versions.length - 1;
    target.deleted = false;
  };
  const file = at(op.path);
  switch (op.kind) {
    case 'put': {
      if (dirBlocks(op.path) || !fits(op.size, s.reserved)) return undefined;
      const current = file?.versions[file.current]?.id;
      if (op.mode === 'create' && file) return undefined;
      if (op.mode === 'version' && (!file || file.deleted || current !== op.base)) return undefined;
      if (op.mode === 'trashed-create' && ((file && !file.deleted) || collides(op.path)))
        return undefined;
      add(file, op.path, op.wrapped, op.size);
      return s;
    }
    case 'move':
      if (!file || file.deleted || dirBlocks(op.to) || collides(op.to, file) || at(op.to))
        return undefined;
      file.path = op.to;
      return s;
    case 'rename': {
      const target = at(op.to);
      if (op.path === op.to || !file || file.deleted || dirBlocks(op.to)) return undefined;
      if (file.versions[file.current]!.id !== op.source || collides(op.to, file)) return undefined;
      if (op.target === null) {
        if (target) return undefined;
        file.path = op.to;
        return s;
      }
      if (!target || target.deleted || target.versions[target.current]!.id !== op.target)
        return undefined;
      const source = file.versions[file.current]!;
      if (!fits(source.size, s.reserved)) return undefined;
      add(target, op.to, source.wrapped, source.size);
      file.deleted = true;
      return s;
    }
    case 'copy': {
      if (!file || file.deleted || dirBlocks(op.to) || collides(op.to) || at(op.to))
        return undefined;
      const source = op.version
        ? file.versions.find((v) => v.id === op.version)
        : file.versions[file.current];
      if (!source || !fits(source.size)) return undefined;
      add(undefined, op.to, source.wrapped, source.size);
      return s;
    }
    case 'restore': {
      if (!file || dirBlocks(op.path)) return undefined;
      const current = file.versions[file.current]!;
      const source = op.version ? file.versions.find((v) => v.id === op.version) : current;
      if (!source || (op.requireTrashed && (!file.deleted || source !== current))) return undefined;
      if (file.deleted && collides(op.path)) return undefined;
      if (source === current) file.deleted = false;
      else if (!fits(source.size)) return undefined;
      else add(file, op.path, source.wrapped, source.size);
      return s;
    }
    case 'delete':
    case 'unlink':
      if (!file || file.deleted) return undefined;
      if (op.kind === 'unlink' && file.versions[file.current]!.id !== op.version) return undefined;
      file.deleted = true;
      return s;
    case 'mkdir': {
      const parent = op.path.slice(0, op.path.lastIndexOf('/'));
      if (file || dirBlocks(op.path) || collides(op.path)) return undefined;
      if (
        parent &&
        !s.dirs.some((x) => x === parent || under(x, parent)) &&
        !s.files.some((f) => !f.deleted && under(f.path, parent))
      )
        return undefined;
      s.dirs.push(op.path);
      return s;
    }
    case 'rmdir':
      if (!s.dirs.includes(op.path)) return undefined;
      if (s.dirs.some((x) => under(x, op.path))) return undefined;
      if (s.files.some((f) => !f.deleted && (f.path === op.path || under(f.path, op.path))))
        return undefined;
      s.dirs = s.dirs.filter((x) => x !== op.path);
      return s;
  }
}

const permutations = (items: number[]): number[][] =>
  items.length < 2
    ? [items]
    : items.flatMap((item) =>
        permutations(items.filter((other) => other !== item)).map((rest) => [item, ...rest]),
      );

const bytesFor = (wrapped: string, size: number) =>
  Buffer.alloc(size, createHash('sha256').update(wrapped).digest());

/** Runs `op`. `intent` keeps a put's upload intent so a retry commits the same one. */
async function run(d: Drive, op: Op, memo: { intent?: string } = {}): Promise<Reply> {
  switch (op.kind) {
    case 'put': {
      if (!memo.intent) {
        const intent = await post(d, 'put', {
          path: op.path,
          ciphertextSize: op.size,
          wrappedKey: op.wrapped,
          ...(op.mode === 'create' ? { ifVersionId: null } : {}),
          ...(op.mode === 'trashed-create' ? { ifVersionId: null, allowTrashedCreate: true } : {}),
          ...(op.mode === 'version' ? { ifVersionId: op.base } : {}),
        });
        if (intent.status !== 201) return intent;
        memo.intent = intent.body.intentId as string;
        await putObject(
          `staging/${d.accountId}/${d.driveId}/${memo.intent}`,
          bytesFor(op.wrapped, op.size),
        );
      }
      return post(d, 'commit', { intentId: memo.intent });
    }
    case 'move':
      return post(d, 'move', { path: op.path, destinationPath: op.to });
    case 'rename':
      return post(d, 'rename', {
        path: op.path,
        destinationPath: op.to,
        ifSourceVersionId: op.source,
        ifDestinationVersionId: op.target,
        operationId: op.operationId,
      });
    case 'copy':
      return post(d, 'copy', {
        path: op.path,
        destinationPath: op.to,
        ...(op.version ? { versionId: op.version } : {}),
      });
    case 'restore':
      return post(d, 'restore', {
        path: op.path,
        ...(op.version ? { versionId: op.version } : {}),
        ...(op.requireTrashed ? { requireTrashed: true } : {}),
      });
    case 'unlink':
      return post(d, 'unlink', { path: op.path, ifVersionId: op.version });
    default:
      return post(d, op.kind, { path: op.path });
  }
}

// Names that a careless LIKE, collation, normalization or encoding step would confuse.
const NAMES = [
  'a',
  'A',
  'b',
  'e\u0301',
  '\u00e9',
  '%',
  '_',
  '\ufffd',
  '\u2028x',
  ' ',
  '👩‍🚀',
  '\u0001\n',
];

function randomPath(rng: Random, s: State) {
  const known = [...s.files.map((f) => f.path), ...s.dirs];
  const kind = rng.int(10);
  if (known.length && kind < 5) return rng.pick(known);
  if (known.length && kind < 6) return `${rng.pick(known)}/${rng.pick(NAMES)}`;
  return Array.from({ length: 1 + rng.int(3) }, () => `/${rng.pick(NAMES)}`).join('');
}

let serial = 0;
function randomOp(rng: Random, s: State): Op {
  const path = randomPath(rng, s);
  const file = s.files.find((f) => f.path === path);
  const current = file?.versions[file.current]?.id ?? randomUUID();
  const anyVersion = () =>
    file && rng.int(5)
      ? rng.pick(file.versions).id
      : (rng.pick(s.files)?.versions[0]?.id ?? current);
  const kind = rng.pick([
    ...['put', 'put', 'put', 'put', 'move', 'rename', 'rename', 'rename', 'copy', 'restore'],
    ...['restore', 'delete', 'delete', 'unlink', 'mkdir', 'mkdir', 'rmdir'],
  ] as const);
  switch (kind) {
    case 'put': {
      const mode = rng.pick(['any', 'any', 'create', 'version', 'trashed-create']);
      return {
        kind,
        path,
        size: 1 + rng.int(60),
        wrapped: `w${(serial += 1)}`,
        mode,
        ...(mode === 'version' ? { base: rng.int(4) ? current : anyVersion() } : {}),
      };
    }
    case 'move':
      return { kind, path, to: randomPath(rng, s) };
    case 'rename': {
      const to = randomPath(rng, s);
      const target = s.files.find((f) => f.path === to);
      return {
        kind,
        path,
        to,
        source: rng.int(8) ? current : anyVersion(),
        target: target && rng.int(6) ? target.versions[target.current]!.id : null,
        operationId: randomUUID(),
      };
    }
    case 'copy':
      return {
        kind,
        path,
        to: randomPath(rng, s),
        ...(rng.int(2) ? { version: anyVersion() } : {}),
      };
    case 'restore':
      return {
        kind,
        path,
        ...(rng.int(3) ? { version: anyVersion() } : {}),
        ...(rng.int(5) === 0 ? { version: current, requireTrashed: true as const } : {}),
      };
    case 'unlink':
      return { kind, path, version: rng.int(4) ? current : anyVersion() };
    default:
      return { kind, path };
  }
}

async function objects(prefix: string) {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const listed = await storageClient().send(
      new ListObjectsV2Command({
        Bucket: storageBucket(),
        Prefix: prefix,
        ...(token ? { ContinuationToken: token } : {}),
      }),
    );
    keys.push(...(listed.Contents ?? []).map((entry) => entry.Key!));
    token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (token);
  return keys.sort();
}

async function checkStorage(d: Drive, s: State, label: string, allowed = new Set<string>()) {
  const stored = await objects(`objects/${d.accountId}/${d.driveId}/`);
  const expected = s.files.flatMap((f) => f.versions.map((v) => v.key)).sort();
  expect(
    stored.filter((key) => !allowed.has(key)),
    `${label} stored objects`,
  ).toEqual(expected);
}

async function checkUsage(d: Drive, s: State, label: string) {
  const usage = await call(d, 'GET', 'usage');
  expect(usage.status, label).toBe(200);
  expect(usage.body.drives, label).toMatchObject([
    {
      storageBytes: usedBytes(s),
      liveFiles: s.files.filter((f) => !f.deleted).length,
      versions: s.files.reduce((n, f) => n + f.versions.length, 0),
    },
  ]);
}

async function walk(d: Drive, op: string, query: Record<string, string | number>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: any[] = [];
  let cursor: string | null = null;
  do {
    const page: Reply = await get(d, op, { ...query, ...(cursor ? { cursor } : {}) });
    expect(page.status, `${op} ${JSON.stringify(query)} ${JSON.stringify(page.body)}`).toBe(200);
    items.push(...page.body.items);
    cursor = page.body.nextCursor;
  } while (cursor && items.length < 500);
  return items;
}

async function checkReads(d: Drive, s: State, rng: Random, label: string) {
  const live = s.files.filter((f) => !f.deleted);
  const sorted = (paths: string[]) => [...paths].sort();
  const limit = 1 + rng.int(4);
  const paths = async (op: string, query: Record<string, string | number> = {}) =>
    sorted((await walk(d, op, { ...query, limit })).map((item) => item.path));
  expect(await paths('list'), label).toEqual(sorted(live.map((f) => f.path)));
  expect(await paths('list', { sort: 'modified' }), label).toEqual(sorted(live.map((f) => f.path)));
  expect(await paths('search'), label).toEqual(sorted(live.map((f) => f.path)));
  expect(await paths('trash'), label).toEqual(
    sorted(s.files.filter((f) => f.deleted).map((f) => f.path)),
  );
  const base = rng.int(2) && live.length ? `/${rng.pick(live).path.split('/')[1]}` : '';
  const inside = live.filter((f) => f.path.startsWith(`${base}/`));
  expect(await paths('list', { prefix: base || '/' }), label).toEqual(
    sorted(inside.map((f) => f.path)),
  );
  const children = await walk(d, 'list', { prefix: base || '/', delimiter: '/', limit });
  const folders = new Set(
    [
      ...inside.map((f) => f.path),
      ...s.dirs.filter((x) => x.startsWith(`${base}/`)).map((x) => `${x}/`),
    ]
      .map((path) => path.slice(base.length + 1))
      .filter((rest) => rest.includes('/'))
      .map((rest) => `${base}/${rest.split('/')[0]}`),
  );
  expect(sorted(children.filter((c) => c.kind === 'folder').map((c) => c.path)), label).toEqual(
    sorted([...folders]),
  );
  for (const c of children.filter((x) => x.kind === 'folder'))
    expect(Number(c.ciphertext_size), `${label} ${c.path}`).toBe(
      live
        .filter((f) => f.path.startsWith(`${c.path}/`))
        .reduce((n, f) => n + f.versions[f.current]!.size, 0),
    );
  const folderUsage = await call(
    d,
    'GET',
    `usage/folders?${new URLSearchParams({ drive: d.driveId, ...(base ? { prefix: base } : {}) })}`,
  );
  expect(folderUsage.body.totalBytes, label).toBe(
    usedBytes({ ...s, files: s.files.filter((f) => f.path.startsWith(`${base}/`)) }),
  );
  if (!s.files.length) return;
  const file = rng.pick(s.files);
  expect(
    (await walk(d, 'versions', { path: file.path, limit })).map((v) => v.id).reverse(),
    label,
  ).toEqual(file.versions.map((v) => v.id));
  const version = rng.pick(file.versions);
  const read = await get(d, 'get', { path: file.path, versionId: version.id });
  expect(read.status, label).toBe(file.deleted ? 404 : 200);
  if (file.deleted) return;
  expect(read.body.path, label).toBe(file.path);
  const body = Buffer.from(await (await fetch(read.body.downloadUrl)).arrayBuffer());
  expect(body.equals(bytesFor(version.wrapped, version.size)), `${label} bytes`).toBe(true);
}

beforeAll(async () => {
  process.env.API_KEY_REQUESTS_PER_MINUTE = '10000';
  process.env.SHARE_REQUESTS_PER_MINUTE = '10000';
  await migrate(drizzle(pool), { migrationsFolder: resolve(process.cwd(), 'apps/web/drizzle') });
});

afterAll(async () => {
  delete process.env.API_KEY_REQUESTS_PER_MINUTE;
  delete process.env.SHARE_REQUESTS_PER_MINUTE;
  for (const id of accounts) {
    for (const prefix of ['objects', 'staging'])
      for (const key of await objects(`${prefix}/${id}/`)) await deleteObject(key);
    await pool.query('DELETE FROM deletion_jobs WHERE account_id=$1', [id]);
    await pool.query('DELETE FROM deletion_billing_receipts WHERE account_id=$1', [id]);
    await pool.query('DELETE FROM audit_events WHERE account_id=$1', [id]);
    await pool.query(
      'DELETE FROM file_events WHERE drive_id IN (SELECT id FROM drives WHERE account_id=$1)',
      [id],
    );
    await pool.query('DELETE FROM drives WHERE account_id=$1', [id]);
    await pool.query('DELETE FROM accounts WHERE id=$1', [id]);
  }
  await pool.end();
});

const seeds = (full: number, kept: number) =>
  Array.from({ length: FULL ? full : kept }, (_, index) => index + 1);

describe('drive API against a model', () => {
  it.each(seeds(24, 2))(
    'random sequences keep every rule, seed %i',
    { timeout: 300_000 },
    async (seed) => {
      const rng = random(seed);
      const d = await fixture(seed % 2 ? 1_000_000 : 900);
      let state = await load(d);
      const shares: { id: string; fileId: string; revoked: boolean }[] = [];
      let accepted = 0;
      const steps = FULL ? 150 : 30;
      for (let index = 0; index < steps; index += 1) {
        const op = randomOp(rng, state);
        const label = `seed ${seed} step ${index} ${JSON.stringify(op)}`;
        const expected = apply(state, op);
        const reply = await run(d, op);
        const detail = `${label} -> ${reply.status} ${JSON.stringify(reply.body)}\n${signature(state)}`;
        expect(reply.status < 300, detail).toBe(!!expected);
        expect(reply.status, detail).toBeLessThan(500);
        const after = await load(d);
        expect(signature(after), detail).toBe(signature(expected ?? state));
        if (expected) accepted += 1;
        if (op.kind === 'rename' && expected) {
          const replay = await run(d, op);
          expect(replay, `${label} replay`).toEqual(reply);
          expect(signature(await load(d)), `${label} replay`).toBe(signature(after));
        }
        state = await load(d);
        await checkUsage(d, state, label);
        const live = state.files.filter((f) => !f.deleted);
        if (live.length && rng.int(6) === 0) {
          const file = rng.pick(live);
          const share = await post(d, 'shares', {
            path: file.path,
            versionId: rng.pick(file.versions).id,
          });
          expect(share.status, label).toBe(201);
          shares.push({ id: share.body.id, fileId: file.id, revoked: false });
        }
        if (shares.length && rng.int(12) === 0) {
          const share = rng.pick(shares);
          const revoked = await call(d, 'DELETE', `drives/${d.driveId}/shares/${share.id}`);
          expect(revoked.status, label).toBe(200);
          share.revoked = true;
        }
        if (index % 10 === 9) {
          await checkStorage(d, state, label);
          await checkReads(d, state, rng, label);
          for (const share of shares) {
            const file = state.files.find((f) => f.id === share.fileId)!;
            const opened = await handlePublicShareRequest(share.id);
            const body = (await opened.json()) as { name?: string; error?: { code: string } };
            expect(body.error?.code, label).toBe(
              share.revoked ? 'share_revoked' : file.deleted ? 'share_unavailable' : undefined,
            );
            if (!body.error) expect(body.name, label).toBe(file.path.split('/').at(-1));
          }
        }
      }
      expect(accepted).toBeGreaterThan(steps / 8);
    },
  );

  it.each(seeds(FULL ? 40 : 1, 1))(
    'concurrent operations act like some order, seed %i',
    { timeout: 300_000 },
    async (seed) => {
      const rng = random(1000 + seed);
      const d = await fixture(seed % 3 ? 1_000_000 : 300);
      let state = await load(d);
      for (let index = 0; index < 10; index += 1) {
        await run(d, randomOp(rng, state));
        state = await load(d);
      }
      for (let index = 0; index < (FULL ? 40 : 8); index += 1) {
        const first = randomOp(rng, state);
        const ops = [first, rng.int(5) ? randomOp(rng, state) : structuredClone(first)];
        if (rng.int(2)) ops.push(randomOp(rng, state));
        const replies = await Promise.all(ops.map((op) => run(d, op)));
        const after = await load(d);
        const outcomes = permutations(ops.map((_, position) => position)).map((order) => {
          let now = state;
          const ok = ops.map(() => false);
          for (const position of order) {
            const op = ops[position]!;
            // The same rename operation id twice is one rename whose result is replayed.
            const replayed =
              op.kind === 'rename' &&
              ops.some(
                (other, index) =>
                  ok[index] && other.kind === 'rename' && other.operationId === op.operationId,
              );
            const next = replayed ? now : apply(now, op);
            ok[position] = !!next;
            now = next ?? now;
          }
          return `${JSON.stringify(ok)}${signature(now)}`;
        });
        const label = `seed ${seed} round ${index} ${JSON.stringify(ops)} -> ${JSON.stringify(replies)}\n${signature(state)}`;
        for (const reply of replies) expect(reply.status, label).toBeLessThan(500);
        const got = `${JSON.stringify(replies.map((r) => r.status < 300))}${signature(after)}`;
        if (!outcomes.includes(got)) expect.fail(`${label}\n${got}\n${outcomes.join('\n')}`);
        state = after;
        await checkStorage(d, state, label);
      }
    },
  );

  it(
    'a single database, commit or storage fault never loses, duplicates or leaks a file',
    { timeout: 1_200_000 },
    async () => {
      const rng = random(77);
      const problems = new Map<string, string>();
      let cases = 0;
      const scenarios = [
        'put',
        'overwrite',
        'move',
        'rename',
        'replace',
        'copy',
        'restore',
        'undelete',
        'delete',
        'mkdir',
        'rmdir',
      ];
      for (const scenario of scenarios)
        for (const mode of ['before', 'after', 'rolled-back'] as FaultMode[]) {
          const d = await fixture();
          const seedPut = async (path: string) =>
            run(d, { kind: 'put', path, size: 9, wrapped: `s${(serial += 1)}`, mode: 'any' });
          const allowed = new Set<string>();
          let at = FULL ? 0 : rng.int(30);
          for (;;) {
            // Fresh paths in the same drive for every case, so nothing depends on the last one.
            const p = `/${scenario}-${mode}-${at}`;
            if (scenario !== 'mkdir') await seedPut(`${p}/a`);
            if (['overwrite', 'restore', 'replace'].includes(scenario)) await seedPut(`${p}/b`);
            if (['overwrite', 'restore'].includes(scenario)) await seedPut(`${p}/b`);
            if (scenario === 'undelete') await run(d, { kind: 'delete', path: `${p}/a` });
            if (scenario === 'rmdir') await run(d, { kind: 'mkdir', path: `${p}/dir` });
            const before = await load(d);
            const versions = (path: string) => before.files.find((f) => f.path === path)!.versions;
            const wrapped = `f${(serial += 1)}`;
            const op: Op = (
              {
                put: () => ({ kind: 'put', path: `${p}/new`, size: 7, wrapped, mode: 'create' }),
                overwrite: () => ({
                  kind: 'put',
                  path: `${p}/b`,
                  size: 7,
                  wrapped,
                  mode: 'version',
                  base: versions(`${p}/b`)[1]!.id,
                }),
                move: () => ({ kind: 'move', path: `${p}/a`, to: `${p}/new` }),
                rename: () => ({
                  kind: 'rename',
                  path: `${p}/a`,
                  to: `${p}/new`,
                  source: versions(`${p}/a`)[0]!.id,
                  target: null,
                  operationId: randomUUID(),
                }),
                replace: () => ({
                  kind: 'rename',
                  path: `${p}/a`,
                  to: `${p}/b`,
                  source: versions(`${p}/a`)[0]!.id,
                  target: versions(`${p}/b`)[0]!.id,
                  operationId: randomUUID(),
                }),
                copy: () => ({ kind: 'copy', path: `${p}/a`, to: `${p}/new` }),
                restore: () => ({
                  kind: 'restore',
                  path: `${p}/b`,
                  version: versions(`${p}/b`)[0]!.id,
                }),
                undelete: () => ({ kind: 'restore', path: `${p}/a` }),
                delete: () => ({ kind: 'delete', path: `${p}/a` }),
                mkdir: () => ({ kind: 'mkdir', path: p }),
                rmdir: () => ({ kind: 'rmdir', path: `${p}/dir` }),
              } as Record<string, () => Op>
            )[scenario]!();
            const expected = apply(before, op)!;
            expect(expected, JSON.stringify(op)).toBeDefined();
            const memo: { intent?: string } = {};
            Object.assign(fault, { armed: true, at, mode, count: 0, hit: '' });
            let reply: Reply;
            try {
              reply = await run(d, op, memo);
            } finally {
              // The staging delete after a commit runs in the background.
              await new Promise((done) => setTimeout(done, 15));
              fault.armed = false;
            }
            if (!fault.hit) break;
            cases += 1;
            const label = `${scenario} ${mode} #${at} ${fault.hit}`;
            const note = (what: string) => {
              const key = `${scenario} ${mode} ${fault.hit}: ${what}`;
              if (!problems.has(key)) problems.set(key, label);
            };
            let after = await load(d);
            const got = signature(after);
            if (got !== signature(before) && got !== signature(expected)) note('torn state');
            if (reply.status < 300 && got !== signature(expected)) note('false success');
            if (reply.status >= 400 && reply.status < 500 && got === signature(expected))
              note(`${reply.status} ${JSON.stringify(reply.body)} although applied`);
            if (reply.status >= 500 && (op.kind === 'rename' || memo.intent)) {
              const again = await run(d, op, memo);
              after = await load(d);
              if (again.status >= 300 || signature(after) !== signature(expected))
                note(`retry gave ${again.status} ${JSON.stringify(again.body)}`);
            }
            await checkUsage(d, after, label);
            const known = new Set(after.files.flatMap((f) => f.versions.map((v) => v.key)));
            const stored = await objects(`objects/${d.accountId}/${d.driveId}/`);
            const orphans = stored.filter((key) => !known.has(key) && !allowed.has(key));
            // A lost COMMIT reply deliberately keeps the bytes: the row may exist.
            if (orphans.length && !(mode === 'rolled-back' && fault.hit === 'COMMIT'))
              note('orphan object');
            for (const key of orphans) allowed.add(key);
            for (const key of known) if (!stored.includes(key)) note('version without bytes');
            if (!FULL) break;
            at += 1;
          }
        }
      if (FULL) console.log(`fault cases: ${cases}`);
      expect([...problems.keys()]).toEqual([]);
    },
  );
});

describe('deletion', () => {
  const consoleDelete = async (userId: string, path: string, confirmation: string) => {
    const response = await handleConsoleApiRequest(
      new Request(`http://agent-drive.test/api/console/${path}`, {
        method: 'DELETE',
        headers: { origin: 'http://agent-drive.test' },
        body: JSON.stringify({ confirmation }),
      }),
      userId,
      true,
    );
    return { status: response.status, body: await response.json() } as Reply;
  };
  // Storage calls made by the purge count as fault steps too.
  const store = {
    send: async (command: never) => {
      const label = (command as object).constructor.name;
      const chosen = fault.armed && fault.count++ === fault.at;
      if (chosen) fault.hit = label;
      if (!chosen || fault.mode !== 'before') {
        const result = await storageClient().send(command);
        if (!chosen) return result;
      }
      throw new Error(`injected ${fault.mode} ${label}`);
    },
  } as unknown as S3Client;

  /** Every row in any table that still names the drive or account. */
  async function leftovers(column: 'drive_id' | 'account_id', id: string) {
    const tables = await pool.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.columns
        WHERE table_schema='public' AND column_name=$1 ORDER BY table_name`,
      [column],
    );
    const found: string[] = [];
    for (const { name } of tables.rows)
      if ((await pool.query(`SELECT 1 FROM "${name}" WHERE ${column}=$1 LIMIT 1`, [id])).rowCount)
        found.push(name);
    return found;
  }

  async function deletionCase(
    seed: number,
    kind: 'drive' | 'account',
    mode: FaultMode,
    at: number,
  ) {
    const rng = random(5000 + seed);
    const label = `${kind} seed ${seed} ${mode} #${at}`;
    const target = await fixture();
    const userId = `e2e_${randomUUID()}`;
    await pool.query('UPDATE accounts SET external_clerk_user_id=$2 WHERE id=$1', [
      target.accountId,
      userId,
    ]);
    await pool.query("INSERT INTO agents (account_id,name) VALUES ($1,'__console__')", [
      target.accountId,
    ]);
    const siblingId = (
      await pool.query<{ id: string }>(
        "INSERT INTO drives (account_id,name) VALUES ($1,'sibling') RETURNING id",
        [target.accountId],
      )
    ).rows[0]!.id;
    await pool.query('UPDATE api_keys SET drive_ids=drive_ids||$2::uuid WHERE account_id=$1', [
      target.accountId,
      siblingId,
    ]);
    const neighbor = kind === 'drive' ? { ...target, driveId: siblingId } : await fixture();
    const shares: string[] = [];
    for (const d of [target, neighbor]) {
      for (const name of ['x', 'y', 'z'])
        expect(
          (
            await run(d, {
              kind: 'put',
              path: `/${name}`,
              size: 5,
              wrapped: `d${(serial += 1)}`,
              mode: 'any',
            })
          ).status,
        ).toBe(201);
      const share = await post(d, 'shares', { path: '/x' });
      if (d === target) shares.push(share.body.id);
    }
    const state = await load(target);
    const kept = await load(neighbor);
    // One commit whose storage copy lands only after the purge has finished.
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const slow: Op = { kind: 'put', path: '/slow', size: 5, wrapped: 'slow', mode: 'any' };
    const copying = new Promise<void>((resolve) => {
      vi.mocked(copyObject).mockImplementationOnce(async (_source, key) => {
        resolve();
        await released;
        await putObject(key, bytesFor('slow', 5));
      });
    });
    const late = run(target, slow);
    await copying;
    const work = Array.from({ length: 7 }, async () => {
      const op = randomOp(rng, state);
      await new Promise((done) => setTimeout(done, rng.int(25)));
      return { op, reply: await run(target, op) };
    });
    const opened = handlePublicShareRequest(shares[0]!);
    await new Promise((done) => setTimeout(done, rng.int(40)));
    const request = () =>
      kind === 'drive'
        ? consoleDelete(userId, `drives/${target.driveId}`, 'fuzz-drive')
        : consoleDelete(userId, 'account', 'DELETE MY ACCOUNT');
    const [queued, again] = await Promise.all([request(), request()]);
    expect(queued.status, `${label} ${JSON.stringify(queued.body)}`).toBe(202);
    expect(again.body.deletion.id, label).toBe(queued.body.deletion.id);
    for (const { op, reply } of await Promise.all(work))
      expect(
        reply.status,
        `${label} ${JSON.stringify(op)} ${JSON.stringify(reply.body)}`,
      ).toBeLessThan(500);
    await opened;
    for (const op of ['put', 'move', 'rename', 'mkdir'])
      expect(
        (await post(target, op, { path: '/late', destinationPath: '/l' })).status,
        label,
      ).toBeGreaterThan(399);
    expect((await handlePublicShareRequest(shares[0]!)).status, label).toBe(404);

    const jobId = queued.body.deletion.id as string;
    const attempt = async (step: number) => {
      await pool.query('UPDATE deletion_jobs SET not_before=now(), lease_until=NULL WHERE id=$1', [
        jobId,
      ]);
      Object.assign(fault, { armed: true, at: step, mode, count: 0, hit: '' });
      try {
        await runDeletionMaintenance({
          objectStore: store,
          jobIds: [jobId],
          drainBilling: async () => undefined as never,
        });
      } catch (error) {
        // A fault while recording a fault is reported to the cron caller; the lease frees the job.
        if (!String(error).includes('injected') && !String(error).includes('unknown')) throw error;
      } finally {
        fault.armed = false;
      }
      return fault.hit;
    };
    const hit = await attempt(at);
    const done = async () =>
      (await pool.query('SELECT completed_at FROM deletion_jobs WHERE id=$1', [jobId])).rows[0]!
        .completed_at;
    if (await done()) {
      const prefix = `${target.accountId}/${kind === 'drive' ? `${target.driveId}/` : ''}`;
      expect(await objects(`objects/${prefix}`), `${label} ${hit}`).toEqual([]);
    }
    // A second worker takes the job over while the first one is still running.
    for (let tries = 0; tries < 6 && !(await done()); tries += 1) {
      const first = attempt(-1);
      await new Promise((resume) => setTimeout(resume, rng.int(30)));
      await Promise.all([first, tries < 2 ? attempt(-1) : undefined]);
    }
    const why = `${label} after ${hit}`;
    expect(await done(), `${why} never completes`).not.toBeNull();
    release();
    const lateReply = await late;
    expect(lateReply.status, `${why} ${JSON.stringify(lateReply.body)}`).toBeGreaterThan(399);
    const prefix = `${target.accountId}/${kind === 'drive' ? `${target.driveId}/` : ''}`;
    expect(await objects(`objects/${prefix}`), why).toEqual([]);
    expect(await objects(`staging/${prefix}`), why).toEqual([]);
    if (kind === 'drive') expect(await leftovers('drive_id', target.driveId), why).toEqual([]);
    else
      expect(await leftovers('account_id', target.accountId), why).toEqual([
        'deletion_billing_receipts',
        'deletion_jobs',
      ]);
    expect(signature(await load(neighbor)), why).toBe(signature(kept));
    await checkStorage(neighbor, kept, why);
    await checkUsage(neighbor, kept, why);
    return hit;
  }

  it.each(
    (['drive', 'account'] as const).flatMap((kind) =>
      (['before', 'after', 'rolled-back'] as const).map((mode) => ({ kind, mode })),
    ),
  )(
    '$kind deletion survives a fault $mode any step and leaves only the neighbors',
    { timeout: 1_200_000 },
    async ({ kind, mode }) => {
      const problems: string[] = [];
      let cases = 0;
      for (let at = FULL ? 0 : 5; ; at += FULL ? 1 : 60) {
        let hit = '';
        try {
          hit = await deletionCase((cases += 1), kind, mode, at);
        } catch (error) {
          if (!FULL) throw error;
          problems.push(String((error as Error).message).slice(0, 700));
          hit = 'failed';
          if (problems.length > 5) break;
        }
        if (!hit) break;
      }
      if (FULL) console.log(`${kind} ${mode} deletion cases: ${cases}`);
      expect(problems).toEqual([]);
    },
  );
});
