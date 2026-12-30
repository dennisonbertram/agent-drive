import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDriveClient, PutStreamOptions, Version } from './client.js';
import * as config from './config.js';
import { createMountWriteback, MountWritebackConflictError } from './mount-writeback.js';

// Arms a one-shot failure for the journal record persisted after a staged
// mutation: the record carrying pendingMutation still writes, the clean
// record that follows it does not. Tests set the key to a session's
// handleId; the mock consumes it on the first matching write.
const JOURNAL_FAIL_KEY = '__agentDriveTestFailJournalPersist__';

// Runs once, just before the write-back opens the journal file at the given path.
const beforeJournalOpen: { path?: string; run?: () => Promise<unknown> } = {};

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const openFile = actual.open as unknown as (
    ...args: unknown[]
  ) => Promise<Awaited<ReturnType<typeof actual.open>>>;
  return {
    ...actual,
    open: async (...args: unknown[]) => {
      if (args[0] === beforeJournalOpen.path) {
        const run = beforeJournalOpen.run;
        delete beforeJournalOpen.path;
        await run?.();
      }
      const handle = await openFile(...args);
      const target = args[0];
      if (typeof target !== 'string' || !target.endsWith('.tmp')) return handle;
      if (typeof (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY] !== 'string')
        return handle;
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'writeFile') {
            return async (data: unknown, options?: unknown) => {
              let record: { id?: unknown; pendingMutation?: unknown } | undefined;
              try {
                record = JSON.parse(String(data));
              } catch {
                record = undefined;
              }
              if (
                record?.id === (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY] &&
                record?.pendingMutation === undefined
              ) {
                delete (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY];
                throw new Error('injected journal persist failure');
              }
              return object.writeFile(data as never, options as never);
            };
          }
          const value = Reflect.get(object, property);
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(object)
            : value;
        },
      });
    },
  };
});

const roots: string[] = [];
const version = (id: string, path = '/doc.txt'): Version => ({
  id,
  path,
  ciphertextSize: 20,
  wrappedKey: 'wrapped',
  agentId: 'agent',
  machineId: null,
  userId: null,
  tags: ['keep-tag'],
  description: 'keep description',
  createdAt: '2026-11-26T00:00:00.000Z',
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  delete (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY];
  delete beforeJournalOpen.path;
  vi.restoreAllMocks();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agent-drive-writeback-'));
  roots.push(root);
  return root;
}

type FakeSettings = {
  remote?: Uint8Array;
  baseVersionId?: string | null;
  loseFirstCommitAck?: boolean;
  conflict?: boolean;
  expireIntent?: boolean;
  /** Fail this many uploads before any intent is created. */
  failPuts?: number;
};

function fakeClient(settings: FakeSettings = {}) {
  const initial = settings.remote ?? new TextEncoder().encode('abcdefghij');
  const commits: string[] = [];
  const uploads: { path: string; options: PutStreamOptions; bytes: Uint8Array }[] = [];
  const streamReads: string[] = [];
  const metadataReads: string[] = [];
  let intentNumber = 0;
  let lostAck = false;
  let failedPuts = 0;
  const committed = new Map<string, Version>();
  const client = {
    apiOrigin: 'https://api.synthetic.invalid',
    writebackScopeId: () => 'a'.repeat(64),
    async getStream(_driveId: string, path: string, options: { versionId?: string } = {}) {
      streamReads.push(options.versionId ?? 'latest');
      if (settings.baseVersionId === null) throw new Error('not found');
      const selected = settings.baseVersionId ?? 'base-version';
      if (options.versionId !== undefined && options.versionId !== selected)
        throw new Error('wrong pinned version');
      const plaintext = (async function* () {
        yield initial.slice();
      })();
      return { plaintextBytes: initial.byteLength, plaintext, version: version(selected, path) };
    },
    async getVersionMetadata(_driveId: string, path: string, options: { versionId?: string } = {}) {
      const selected = settings.baseVersionId ?? 'base-version';
      metadataReads.push(options.versionId ?? 'latest');
      return version(selected, path);
    },
    async putStream(
      _driveId: string,
      path: string,
      plaintext: AsyncIterable<Uint8Array>,
      _size: number,
      options: PutStreamOptions,
    ) {
      if (failedPuts < (settings.failPuts ?? 0)) {
        failedPuts += 1;
        throw Object.assign(new Error('upload unavailable'), { status: 503 });
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of plaintext) chunks.push(chunk.slice());
      const bytes = joinBytes(chunks);
      const intentId = `intent-${++intentNumber}`;
      await options.onIntent?.(intentId);
      await options.onUploadComplete?.(intentId);
      uploads.push({ path, options, bytes });
      const result = version(`committed-${intentId}`, path);
      if (settings.conflict) {
        throw Object.assign(new Error('conditional write conflict'), {
          code: 'conflict',
          status: 409,
          state: 'changed',
          currentVersionId: 'newer-remote-version',
        });
      }
      committed.set(intentId, result);
      if (settings.loseFirstCommitAck && !lostAck) {
        lostAck = true;
        throw Object.assign(new Error('commit response lost'), { status: 502 });
      }
      return result;
    },
    async replayCommit(_driveId: string, intentId: string) {
      commits.push(intentId);
      const result = committed.get(intentId);
      if (settings.conflict) {
        throw Object.assign(new Error('conditional write conflict'), {
          code: 'conflict',
          status: 409,
          state: 'changed',
          currentVersionId: 'newer-remote-version',
        });
      }
      if (!result)
        throw Object.assign(new Error('expired intent'), { code: 'conflict', status: 409 });
      if (settings.expireIntent)
        throw Object.assign(new Error('expired intent'), { code: 'conflict', status: 409 });
      return result;
    },
  };
  return {
    client: client as unknown as AgentDriveClient,
    commits,
    uploads,
    streamReads,
    metadataReads,
    seedCommit: (id: string, value: Version) => committed.set(id, value),
  };
}

function joinBytes(chunks: Uint8Array[]) {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function crashFixture(
  root: string,
  client: AgentDriveClient,
  record: Record<string, unknown>,
  stagedBytes: string,
) {
  const canonicalRoot = await realpath(root);
  const scopeId = client.writebackScopeId('drive-a');
  const scopePath = join(canonicalRoot, scopeId);
  const lockDirectory = join(scopePath, '.locks');
  await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
  await chmod(scopePath, 0o700).catch(() => undefined);
  const id = typeof record.id === 'string' ? record.id : randomUUID();
  const recoveryPath = join(scopePath, `${id}.data`);
  await writeFile(recoveryPath, stagedBytes, { mode: 0o600 });
  await writeFile(
    join(scopePath, `${id}.json`),
    JSON.stringify({ ...record, format: 1, scopeId, id }),
    { mode: 0o600 },
  );
  return { scopeId, scopePath, recoveryPath };
}

describe('mount writeback journal protocol', () => {
  it('keeps an incomplete Finder copy local after a copy failure and process restart', async () => {
    const root = await fixture();
    const { client, uploads } = fakeClient();
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite(
      '/doc.txt',
      'base-version',
      undefined,
      true,
      false,
      true,
    );
    await journal.truncate(handle.handleId, 8);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('partial'));

    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({ code: 'EINPROGRESS' });
    await expect(journal.release(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    expect(uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('partial\0');
    await journal.close();

    const restarted = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('partial\0');
    await restarted.close();
  });

  it('preserves an incomplete copy when the writeback service closes', async () => {
    const root = await fixture();
    const { client, uploads } = fakeClient();
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite(
      '/doc.txt',
      'base-version',
      undefined,
      true,
      false,
      true,
    );
    await journal.truncate(handle.handleId, 6);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('partial'));

    await expect(journal.close()).rejects.toMatchObject({ code: 'EIO' });
    expect(uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('partial');
  });

  it('finalizes an incomplete Finder stage and retires its lock in one writeback operation', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true, true);
    await journal.truncate(handle.handleId, 5);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('saved'));

    await expect(journal.finalize(handle.handleId)).resolves.toMatchObject({
      id: 'committed-intent-1',
      path: '/doc.txt',
    });
    expect(fake.uploads).toHaveLength(1);
    await expect(journal.listStaged('/')).resolves.toEqual([]);
    await expect(journal.finalize(handle.handleId)).rejects.toMatchObject({ code: 'EBADF' });
    await journal.close();
  });

  it('keeps a never-submitted stage as manual recovery data across remount', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true);
    await journal.truncate(handle.handleId, 6);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('staged'));

    await expect(journal.closeWithoutFlush(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('staged');
    await journal.close();

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('staged');
    // A same-path reopen fails closed while the quarantined record retains
    // pending data; the recovery file stays readable for manual recovery.
    await expect(restarted.openWrite('/doc.txt', null, 0, true)).rejects.toMatchObject({
      code: 'EBUSY',
      path: '/doc.txt',
      recoveryPath: handle.recoveryPath,
    });
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('staged');
    // Resolving the quarantine manually — removing the retained journal and
    // stage — unblocks the path for a fresh write session.
    await rm(handle.recoveryPath);
    await rm(handle.recoveryPath.replace(/\.data$/u, '.json'));
    const next = await restarted.openWrite('/doc.txt', null, 0, true);
    await expect(restarted.listStaged('/')).resolves.toEqual([
      expect.objectContaining({ path: '/doc.txt', handleId: next.handleId }),
    ]);
    await restarted.write(next.handleId, 0, new TextEncoder().encode('fresh'));
    await expect(restarted.flush(next.handleId)).resolves.toMatchObject({
      id: 'committed-intent-1',
      path: '/doc.txt',
    });
    expect(fake.uploads).toHaveLength(1);
    await restarted.close();
  });

  it('reconciles an uploaded intent on no-flush close without starting another upload', async () => {
    const root = await fixture();
    const fake = fakeClient({ loseFirstCommitAck: true });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('new'));

    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await expect(journal.closeWithoutFlush(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    expect(fake.uploads).toHaveLength(1);
    await journal.close();

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'committed', versionId: 'committed-intent-1' },
    ]);
    expect(fake.uploads).toHaveLength(1);
    expect(fake.commits).toEqual(['intent-1']);
    await restarted.close();
  });

  it('recovers a Finder copy after the producer persisted completion but before upload', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 8,
        generation: 1,
        committedGeneration: 0,
        producerComplete: true,
      },
      'complete',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'committed', recoveryPath: persisted.recoveryPath },
    ]);
    expect(new TextDecoder().decode(fake.uploads[0]?.bytes)).toBe('complete');
    await journal.close();
  });

  it('publishes a Finder copy only after completion is durably marked', async () => {
    const root = await fixture();
    const { client, uploads } = fakeClient();
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite(
      '/doc.txt',
      'base-version',
      undefined,
      true,
      false,
      true,
    );
    const contents = new TextEncoder().encode('complete');
    await journal.truncate(handle.handleId, contents.byteLength);
    await journal.write(handle.handleId, 0, contents);

    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({ code: 'EINPROGRESS' });
    await journal.completeWrite(handle.handleId);
    await expect(
      readFile(join(journal.scopePath, `${handle.handleId}.json`), 'utf8').then((raw) =>
        JSON.parse(raw),
      ),
    ).resolves.toMatchObject({ producerComplete: true });
    await expect(journal.flush(handle.handleId)).resolves.toMatchObject({
      id: 'committed-intent-1',
      path: '/doc.txt',
    });
    expect(new TextDecoder().decode(uploads[0]?.bytes)).toBe('complete');
    await journal.release(handle.handleId);
    await journal.close();
  });

  it('re-reads the journal after locking and recovers the latest acknowledged bytes', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 5,
        generation: 1,
        committedGeneration: 0,
      },
      'stale',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const originalLock = config.withSqliteFileLock;
    let changed = false;
    vi.spyOn(config, 'withSqliteFileLock').mockImplementation(async (path, work, options) => {
      if (!changed && String(path).includes('/.locks/')) {
        changed = true;
        await writeFile(persisted.recoveryPath, 'latest-bytes');
        await writeFile(
          join(
            persisted.scopePath,
            `${persisted.recoveryPath
              .split('/')
              .at(-1)!
              .replace(/\.data$/u, '')}.json`,
          ),
          JSON.stringify({
            format: 1,
            scopeId: persisted.scopeId,
            id: persisted.recoveryPath
              .split('/')
              .at(-1)!
              .replace(/\.data$/u, ''),
            path: '/doc.txt',
            baseVersionId: 'base-version',
            state: 'dirty',
            size: 12,
            generation: 2,
            committedGeneration: 0,
          }),
        );
      }
      return await originalLock(path, work, options);
    });

    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'committed', recoveryPath: persisted.recoveryPath },
    ]);
    expect(changed).toBe(true);
    expect(new TextDecoder().decode(fake.uploads[0]?.bytes)).toBe('latest-bytes');
    await journal.close();
  });

  it('does not act under a stale path lock when the journal path changes before acquisition', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 6,
        generation: 1,
        committedGeneration: 0,
      },
      'staged',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const originalLock = config.withSqliteFileLock;
    let changed = false;
    vi.spyOn(config, 'withSqliteFileLock').mockImplementation(async (path, work, options) => {
      if (!changed && String(path).includes('/.locks/')) {
        changed = true;
        const journalPath = join(
          persisted.scopePath,
          `${persisted.recoveryPath
            .split('/')
            .at(-1)!
            .replace(/\.data$/u, '')}.json`,
        );
        const record = JSON.parse(await readFile(journalPath, 'utf8')) as Record<string, unknown>;
        record.path = '/moved.txt';
        await writeFile(journalPath, JSON.stringify(record));
      }
      return await originalLock(path, work, options);
    });

    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/moved.txt', state: 'pending', recoveryPath: persisted.recoveryPath },
    ]);
    expect(changed).toBe(true);
    expect(fake.uploads).toHaveLength(0);
    expect(await readFile(persisted.recoveryPath, 'utf8')).toBe('staged');
    await journal.close();
  });

  it('stages random writes, reads its own changes, and commits against the opened base version', async () => {
    const root = await fixture();
    const { client, uploads, streamReads } = fakeClient();
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite('/doc.txt', 'base-version');

    await journal.write(handle.handleId, 3, new TextEncoder().encode('ZZ'));
    expect(new TextDecoder().decode((await journal.readStaged(handle.handleId, 2, 5)).data)).toBe(
      'cZZfg',
    );
    expect(await journal.listStaged('/')).toMatchObject([
      {
        path: '/doc.txt',
        size: 10,
        handleId: handle.handleId,
        recoveryPath: handle.recoveryPath,
        state: 'dirty',
      },
    ]);
    expect((await journal.truncate(handle.handleId, 8)).size).toBe(8);
    const committed = await journal.flush(handle.handleId);

    expect(streamReads).toEqual(['base-version']);
    expect(uploads[0]?.options.ifVersionId).toBe('base-version');
    expect(uploads[0]?.options.mode).toBeUndefined();
    expect(uploads[0]?.options.tags).toEqual(['keep-tag']);
    expect(uploads[0]?.options.description).toBe('keep description');
    expect(new TextDecoder().decode(uploads[0]?.bytes)).toBe('abcZZfgh');
    expect(committed.id).toBe('committed-intent-1');
    await journal.release(handle.handleId);
    await journal.close();
  });

  it('truncates at open through metadata-only lookup and preserves the opened version metadata', async () => {
    const root = await fixture();
    const { client, uploads, streamReads, metadataReads } = fakeClient();
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const opened = await journal.openWrite('/doc.txt', 'base-version', 0, true);

    expect(opened.size).toBe(0);
    expect(metadataReads).toEqual(['base-version']);
    expect(streamReads).toEqual([]);
    await journal.flush(opened.handleId);
    expect(uploads[0]?.bytes.byteLength).toBe(0);
    expect(uploads[0]?.options.ifVersionId).toBe('base-version');
    expect(uploads[0]?.options.tags).toEqual(['keep-tag']);
    expect(uploads[0]?.options.description).toBe('keep description');
    await journal.release(opened.handleId);
    await journal.close();
  });

  it('uses create-only on a missing file and forces owner-only durable staging files', async () => {
    const root = await fixture();
    const { client, uploads } = fakeClient({ baseVersionId: null, remote: new Uint8Array() });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite('/new.txt', null, undefined, false, true);

    await journal.write(handle.handleId, 0, new TextEncoder().encode('new local content'));
    const stagePath = handle.recoveryPath;
    const files = await readdir(root, { recursive: true });
    const privateFiles = files.filter((name) => !String(name).includes('.lock'));
    for (const name of privateFiles) {
      const metadata = await stat(join(root, String(name)));
      expect(metadata.mode & 0o777).toBe(metadata.isDirectory() ? 0o700 : 0o600);
    }
    expect(stagePath).toContain(await realpath(root));

    await journal.flush(handle.handleId);
    expect(uploads[0]?.options.mode).toBe('create');
    expect(uploads[0]?.options.ifVersionId).toBeUndefined();
    expect(uploads[0]?.options.allowTrashedCreate).toBe(true);
    await journal.release(handle.handleId);
    await journal.close();
  });

  it('persists trashed-create permission with the upload intent across an ambiguous commit', async () => {
    const root = await fixture();
    const { client, uploads, commits } = fakeClient({
      baseVersionId: null,
      remote: new Uint8Array(),
      loseFirstCommitAck: true,
    });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const opened = await journal.openWrite('/recreated.txt', null, undefined, false, true);
    await journal.write(opened.handleId, 0, new TextEncoder().encode('restored content'));

    await expect(journal.flush(opened.handleId)).rejects.toMatchObject({
      status: 502,
      recoveryPath: opened.recoveryPath,
    });
    const record = JSON.parse(
      await readFile(opened.recoveryPath.replace(/\.data$/u, '.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(record.allowTrashedCreate).toBe(true);
    expect(uploads[0]?.options.allowTrashedCreate).toBe(true);

    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/recreated.txt', state: 'committed' },
    ]);
    expect(commits).toEqual(['intent-1']);
    expect(uploads).toHaveLength(1);
    await journal.release(opened.handleId);
    await journal.close();
  });

  it('rejects a preexisting journal root with broad permissions without changing it', async () => {
    const root = await fixture();
    await chmod(root, 0o755);
    const { client } = fakeClient();

    await expect(
      createMountWriteback({ client, driveId: 'drive-a', journalRoot: root }),
    ).rejects.toMatchObject({ code: 'EACCES' });
    expect((await stat(root)).mode & 0o777).toBe(0o755);
  });

  it('canonicalizes symlinked parent paths before choosing the journal scope and SQLite lock paths', async () => {
    const realTemp = await realpath('/tmp');
    const root = await mkdtemp(join(realTemp, 'agent-drive-writeback-alias-'));
    roots.push(root);
    const realJournalRoot = join(root, 'journal');
    let aliasedJournalRoot: string;
    if (process.platform === 'darwin' && root.startsWith('/private/tmp/')) {
      const aliasRoot = `/tmp/${root.slice('/private/tmp/'.length)}`;
      expect(await realpath(aliasRoot)).toBe(root);
      aliasedJournalRoot = join(aliasRoot, 'journal');
    } else {
      const aliasParent = `${root}-alias`;
      roots.push(aliasParent);
      await symlink(root, aliasParent);
      aliasedJournalRoot = join(aliasParent, 'journal');
    }
    const { client } = fakeClient();
    const first = await createMountWriteback({
      client,
      driveId: 'drive-a',
      journalRoot: realJournalRoot,
    });
    const second = await createMountWriteback({
      client,
      driveId: 'drive-a',
      journalRoot: aliasedJournalRoot,
    });

    expect(second.scopePath).toBe(first.scopePath);
    const opened = await first.openWrite('/same-path.txt', null);
    const [databaseName] = (await readdir(join(first.scopePath, '.locks'))).filter((name) =>
      name.endsWith('.sqlite'),
    );
    expect(databaseName).toBeDefined();
    expect((await stat(join(first.scopePath, '.locks', databaseName!))).mode & 0o777).toBe(0o600);
    await expect(second.openWrite('/same-path.txt', null)).rejects.toMatchObject({ code: 'EBUSY' });
    await first.release(opened.handleId);
    await first.close();
    await second.close();
  });

  it('replays the same persisted intent after a lost commit acknowledgement and deduplicates fsync', async () => {
    const root = await fixture();
    const { client, commits } = fakeClient({ loseFirstCommitAck: true });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('local'));

    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      status: 502,
      recoveryPath: handle.recoveryPath,
    });
    const recovered = await journal.recover();

    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ path: '/doc.txt', state: 'committed' });
    expect(commits).toEqual(['intent-1']);
    expect(await journal.flush(handle.handleId)).toMatchObject({ id: 'committed-intent-1' });
    expect(commits).toEqual(['intent-1']);
    await journal.release(handle.handleId);
    await journal.close();
  });

  it('recovers a prior-process uploaded journal by replaying its persisted intent id', async () => {
    const root = await fixture();
    const fake = fakeClient();
    fake.seedCommit('intent-after-crash', version('recovered-version'));
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        tags: ['keep-tag'],
        description: 'keep description',
        state: 'uploaded',
        size: 5,
        generation: 1,
        committedGeneration: 0,
        versionId: 'base-version',
        intentId: 'intent-after-crash',
      },
      'local',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    await expect(journal.recover()).resolves.toEqual([
      {
        path: '/doc.txt',
        state: 'committed',
        recoveryPath: persisted.recoveryPath,
        versionId: 'recovered-version',
      },
    ]);
    expect(fake.commits).toEqual(['intent-after-crash']);
    expect(fake.uploads).toHaveLength(0);
    await journal.close();
  });

  it('replays a write-ahead mutation after a crash before the staged data write completed', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const pendingBytes = Buffer.from('CRASH').toString('base64');
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        tags: ['keep-tag'],
        description: 'keep description',
        state: 'dirty',
        size: 10,
        generation: 0,
        committedGeneration: -1,
        pendingMutation: { kind: 'write', offset: 2, data: pendingBytes },
      },
      'abcdefghij',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'committed', recoveryPath: persisted.recoveryPath },
    ]);
    expect(new TextDecoder().decode(fake.uploads[0]?.bytes)).toBe('abCRASHhij');
    expect(fake.uploads[0]?.options.ifVersionId).toBe('base-version');
    await journal.close();
  });

  it('preserves local bytes and reports the recovery path when the opened remote version is stale', async () => {
    const root = await fixture();
    const { client, uploads } = fakeClient({ conflict: true });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('local edit'));

    await expect(journal.flush(handle.handleId)).rejects.toBeInstanceOf(
      MountWritebackConflictError,
    );
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      path: '/doc.txt',
      currentVersionId: 'newer-remote-version',
      recoveryPath: handle.recoveryPath,
    });
    expect(await readFile(handle.recoveryPath, 'utf8')).toContain('local edit');
    expect(uploads[0]?.options.ifVersionId).toBe('base-version');
    await expect(journal.release(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await journal.close();
  });

  it('preserves local bytes and reports the recovery path when an uploaded intent expires', async () => {
    const root = await fixture();
    const { client } = fakeClient({ loseFirstCommitAck: true, expireIntent: true });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('local edit'));

    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({ status: 502 });
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      recoveryPath: handle.recoveryPath,
      path: '/doc.txt',
    });
    expect(await readFile(handle.recoveryPath, 'utf8')).toContain('local edit');
    await expect(journal.release(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await journal.close();
  });

  it('uses a stable SQLite lock after a killed owner and lets only one process win a contention race', async () => {
    const root = await fixture();
    const { client, uploads } = fakeClient({ baseVersionId: null, remote: new Uint8Array() });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const lockHash = createHash('sha256').update('/doc.txt').digest('hex');
    const databasePath = join(journal.scopePath, '.locks', `${lockHash}.sqlite`);
    await writeFile(databasePath, '', { mode: 0o600 });
    const oldOwnerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      'const db = new DatabaseSync(process.env.LOCK_DB);',
      "db.exec('BEGIN IMMEDIATE');",
      "process.stdout.write('held\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const contenderScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      'const db = new DatabaseSync(process.env.LOCK_DB, { timeout: 0 });',
      "process.stdout.write('ready\\n');",
      "process.stdin.once('data', () => {",
      "  try { db.exec('BEGIN IMMEDIATE'); process.stdout.write('acquired\\n'); setInterval(() => {}, 1000); }",
      "  catch (error) { if (error.errcode === 5 || error.errcode === 6) { process.stdout.write('busy\\n'); db.close(); process.exit(0); } throw error; }",
      '});',
    ].join('\n');
    const oldOwner = spawn(process.execPath, ['--input-type=module', '-e', oldOwnerScript], {
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', LOCK_DB: databasePath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let oldOwnerOutput = '';
    oldOwner.stdout?.setEncoding('utf8');
    oldOwner.stdout?.on('data', (chunk: string) => {
      oldOwnerOutput += chunk;
    });
    const waitForOutput = async (getOutput: () => string, marker: string) => {
      await vi.waitFor(() => expect(getOutput()).toContain(marker), { timeout: 5_000 });
    };
    const contenderOutputs = ['', ''];
    let contenders: ChildProcessByStdio<Writable, Readable, Readable>[] = [];
    try {
      await waitForOutput(() => oldOwnerOutput, 'held');
      await expect(journal.openWrite('/doc.txt', null)).rejects.toMatchObject({ code: 'EBUSY' });
      const oldOwnerExit = once(oldOwner, 'exit');
      oldOwner.kill('SIGKILL');
      const [, oldSignal] = (await oldOwnerExit) as [number | null, NodeJS.Signals | null];
      expect(oldSignal).toBe('SIGKILL');
      const databaseIdentity = await stat(databasePath);

      contenders = [0, 1].map(() =>
        spawn(process.execPath, ['--input-type=module', '-e', contenderScript], {
          env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', LOCK_DB: databasePath },
          stdio: ['pipe', 'pipe', 'pipe'] as const,
        }),
      );
      contenders.forEach((child, index) => {
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          contenderOutputs[index] += chunk;
        });
      });
      await Promise.all(
        contenders.map((_child, index) => waitForOutput(() => contenderOutputs[index]!, 'ready')),
      );
      for (const child of contenders) child.stdin?.write('go');
      await vi.waitFor(
        () => expect(contenderOutputs.join('')).toMatch(/acquired[\s\S]*busy|busy[\s\S]*acquired/u),
        { timeout: 5_000 },
      );
      const winner = contenders.find((_child, index) =>
        contenderOutputs[index]?.includes('acquired'),
      );
      const loser = contenders.find((_child, index) => contenderOutputs[index]?.includes('busy'));
      expect(winner).toBeDefined();
      expect(loser).toBeDefined();
      const winnerExit = once(winner!, 'exit');
      winner!.kill('SIGKILL');
      await winnerExit;
      if (loser!.exitCode === null && loser!.signalCode === null) await once(loser!, 'exit');

      const reopened = await journal.openWrite('/doc.txt', null);
      await journal.write(reopened.handleId, 0, new TextEncoder().encode('retained bytes'));
      await journal.release(reopened.handleId);
      expect(new TextDecoder().decode(uploads[0]?.bytes)).toBe('retained bytes');
      expect((await stat(databasePath)).ino).toBe(databaseIdentity.ino);
      await journal.close();
    } finally {
      for (const child of [oldOwner, ...contenders]) {
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, 'exit');
          child.kill('SIGKILL');
          await exit;
        }
      }
      await journal.close().catch(() => undefined);
    }
  });

  it('keeps a manual-recovery pending mutation local across remount', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const { recoveryPath } = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 7,
        generation: 2,
        committedGeneration: 0,
        producerComplete: true,
        errorCode: 'MANUAL_RECOVERY',
        pendingMutation: {
          kind: 'write',
          offset: 0,
          data: Buffer.from('MUTANTS').toString('base64'),
        },
      },
      'partial',
    );
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    // Recovery honored the manual-recovery marker before replaying the
    // persisted mutation: the staged bytes are untouched.
    expect(await readFile(recoveryPath, 'utf8')).toBe('partial');
    await restarted.close();
  });

  it('fails closed on a clean manual-recovery journal when reopening the path', async () => {
    const root = await fixture();
    const fake = fakeClient();
    // mutate() persists the pending mutation and MANUAL_RECOVERY marker
    // before applyPendingMutation marks the record dirty; a failure in
    // between leaves state 'clean' on disk while the stage still holds the
    // only copy of the edit. Reopening the same path must not unlink it.
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'clean',
        size: 10,
        generation: 0,
        committedGeneration: 0,
        versionId: 'base-version',
        errorCode: 'MANUAL_RECOVERY',
        pendingMutation: {
          kind: 'write',
          offset: 0,
          data: Buffer.from('MUTANTS!').toString('base64'),
        },
      },
      'abcdefghij',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    // The same-path reopen must fail closed while the quarantined record
    // retains pending data, exposing the preserved recovery location.
    await expect(journal.openWrite('/doc.txt', 'base-version')).rejects.toMatchObject({
      code: 'EBUSY',
      path: '/doc.txt',
      recoveryPath: persisted.recoveryPath,
    });
    // The quarantined journal and its staged bytes survive untouched.
    expect(await readFile(persisted.recoveryPath, 'utf8')).toBe('abcdefghij');
    const retained = JSON.parse(
      await readFile(persisted.recoveryPath.replace(/\.data$/u, '.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(retained.errorCode).toBe('MANUAL_RECOVERY');
    expect(retained.pendingMutation).toMatchObject({ kind: 'write' });

    // Recovery still surfaces the retained record for manual recovery
    // instead of publishing or deleting it.
    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: persisted.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(await readFile(persisted.recoveryPath, 'utf8')).toBe('abcdefghij');
    await journal.close();
  });

  it('fails closed on a manual-recovery marker without other pending signals', async () => {
    const root = await fixture();
    const fake = fakeClient();
    // A quarantined record whose pending signals were already resolved
    // still carries the marker; reopen and recovery must retain it for a
    // human rather than treating it as an ordinary clean journal.
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'clean',
        size: 10,
        generation: 1,
        committedGeneration: 1,
        versionId: 'committed-v1',
        errorCode: 'MANUAL_RECOVERY',
      },
      'abcdefghij',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    await expect(journal.openWrite('/doc.txt', 'base-version')).rejects.toMatchObject({
      code: 'EBUSY',
      path: '/doc.txt',
      recoveryPath: persisted.recoveryPath,
    });
    expect(await readFile(persisted.recoveryPath, 'utf8')).toBe('abcdefghij');
    // recover() reports the quarantine and must not delete the retained
    // stage while releasing the recovered session.
    await expect(journal.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: persisted.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(await readFile(persisted.recoveryPath, 'utf8')).toBe('abcdefghij');
    await journal.close();
  });

  it('still retires an ordinary clean journal when reopening the same path', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'clean',
        size: 10,
        generation: 1,
        committedGeneration: 1,
        versionId: 'committed-v1',
      },
      'abcdefghij',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    const reopened = await journal.openWrite('/doc.txt', 'base-version');
    await expect(stat(persisted.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(persisted.recoveryPath.replace(/\.data$/u, '.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await journal.closeWithoutFlush(reopened.handleId);
    await journal.close();
  });

  it('keeps the session quarantined when the final journal record fails to persist', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('aaaa'));

    // Fail only the journal record written after the mutation is applied
    // and synced: the marker record carrying pendingMutation still
    // persists, the clean record that follows it does not.
    (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY] = handle.handleId;
    await expect(
      journal.write(handle.handleId, 4, new TextEncoder().encode('BBBB')),
    ).rejects.toThrow('injected journal persist failure');

    // The failed write must not become publishable: the live session stays
    // quarantined and nothing uploads.
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      code: 'EINPROGRESS',
    });
    expect(fake.uploads).toHaveLength(0);
    await expect(journal.closeWithoutFlush(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await journal.close();

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('aaaaBBBB');
    await restarted.close();
  });

  it('marks applied writes unacknowledged until the mount confirms them', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
      writeAcknowledgement: true,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('partial-data'));

    // The durable record must carry the acknowledgement boundary: the
    // bytes are applied locally but the mount has not yet confirmed the
    // kernel accepted them, so recovery must not publish them.
    const scopeId = fake.client.writebackScopeId('drive-a');
    const record = JSON.parse(
      await readFile(join(root, scopeId, `${handle.handleId}.json`), 'utf8'),
    );
    expect(record.unacknowledged).toBe(true);
    expect(record.errorCode).toBeUndefined();
    expect(record.pendingMutation).toBeUndefined();

    // A mount that dies after the durable apply but before the bridge
    // reply reached the caller leaves exactly this record behind.
    await journal.closeWithoutFlush(handle.handleId);
    await journal.close();
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('partial-data');
    await restarted.close();
  });

  it('reports unacknowledged staged writes as pending on recovery', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const { recoveryPath } = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 12,
        generation: 1,
        committedGeneration: 0,
        unacknowledged: true,
      },
      'partial-data',
    );
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    // The staged bytes may never have reached the kernel caller, so they
    // stay local for manual recovery instead of auto-publishing.
    await expect(restarted.recover()).resolves.toMatchObject([
      {
        path: '/doc.txt',
        state: 'pending',
        recoveryPath,
        errorCode: 'EINPROGRESS',
      },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(recoveryPath))).toBe('partial-data');
    await restarted.close();
  });

  it('publishes acknowledged staged writes through the normal flush path', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
      writeAcknowledgement: true,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('published'));

    // The mount acknowledges the write after the kernel accepted it; the
    // acknowledgement is idempotent and clears only the durable marker.
    await journal.ackWrite(handle.handleId);
    await journal.ackWrite(handle.handleId);
    const scopeId = fake.client.writebackScopeId('drive-a');
    const record = JSON.parse(
      await readFile(join(root, scopeId, `${handle.handleId}.json`), 'utf8'),
    );
    expect(record.unacknowledged).toBeUndefined();

    await expect(journal.flush(handle.handleId)).resolves.toMatchObject({
      id: 'committed-intent-1',
      path: '/doc.txt',
    });
    expect(fake.uploads).toHaveLength(1);
    expect(new TextDecoder().decode(fake.uploads[0]!.bytes)).toBe('published');
    await journal.close();
  });

  it('keeps unacknowledged staged writes quarantined through flush and release', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
      writeAcknowledgement: true,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('unconfirmed'));

    // The reply was never proven delivered, so no ackWrite arrived: a
    // direct flush must not upload bytes the caller may have seen fail.
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      code: 'EINPROGRESS',
    });
    expect(fake.uploads).toHaveLength(0);

    // release() shares the same commit boundary: the session is retained
    // with its recovery path instead of publishing the staged bytes.
    await expect(journal.release(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    expect(fake.uploads).toHaveLength(0);

    // The durable record still carries the marker, and a remounted
    // writeback reports the stage pending rather than committing it.
    await journal.close();
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('unconfirmed');
    await restarted.close();
  });

  type Journal = Awaited<ReturnType<typeof createMountWriteback>>;
  const encode = (text: string) => new TextEncoder().encode(text);

  it.each([
    {
      name: 'a temporary size setattr retired without another publish attempt',
      baseVersionId: 'base-version' as string | null,
      mutate: async (journal: Journal, handleId: string) => {
        await journal.truncate(handleId, 3);
      },
      retire: async (journal: Journal, handleId: string) =>
        await journal.closeWithoutFlush(handleId, 'automatic'),
      failPuts: 1,
      expected: 'abc',
    },
    {
      name: 'a created file whose release also failed to publish',
      baseVersionId: null,
      mutate: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('created'));
      },
      retire: async (journal: Journal, handleId: string) => await journal.release(handleId),
      failPuts: 2,
      expected: 'created',
    },
    {
      name: 'a written file whose release also failed to publish',
      baseVersionId: 'base-version',
      mutate: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('XY'));
      },
      retire: async (journal: Journal, handleId: string) => await journal.release(handleId),
      failPuts: 2,
      expected: 'XYcdefghij',
    },
  ])(
    'recovers acknowledged edits automatically on remount after $name',
    async ({ baseVersionId, mutate, retire, failPuts, expected }) => {
      const root = await fixture();
      const fake = fakeClient({ baseVersionId, failPuts });
      const journal = await createMountWriteback({
        client: fake.client,
        driveId: 'drive-a',
        journalRoot: root,
        writeAcknowledgement: true,
      });
      const handle =
        baseVersionId === null
          ? await journal.openWrite('/doc.txt', null, 0, true, true)
          : await journal.openWrite('/doc.txt', baseVersionId);
      await mutate(journal, handle.handleId);
      // The kernel reply was delivered and acknowledged; only the
      // publish that followed it failed.
      await journal.ackWrite(handle.handleId);
      await expect(journal.flush(handle.handleId)).rejects.toThrow('upload unavailable');
      await expect(retire(journal, handle.handleId)).resolves.toMatchObject({
        recoveryPath: handle.recoveryPath,
      });
      expect(fake.uploads).toHaveLength(0);
      await journal.close();

      const restarted = await createMountWriteback({
        client: fake.client,
        driveId: 'drive-a',
        journalRoot: root,
        writeAcknowledgement: true,
      });
      await expect(restarted.recover()).resolves.toMatchObject([
        { path: '/doc.txt', state: 'committed', recoveryPath: handle.recoveryPath },
      ]);
      expect(fake.uploads).toHaveLength(1);
      expect(new TextDecoder().decode(fake.uploads[0]!.bytes)).toBe(expected);
      await restarted.close();
    },
  );

  it.each([
    {
      name: 'an unacknowledged write closed for automatic recovery',
      incomplete: false,
      recovery: 'automatic' as const,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('unconfirmed'));
      },
    },
    {
      name: 'a write whose acknowledgement was never persisted',
      incomplete: false,
      recovery: 'automatic' as const,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('unconfirmed'));
        (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY] = handleId;
        await expect(journal.ackWrite(handleId)).rejects.toThrow(
          'injected journal persist failure',
        );
      },
    },
    {
      name: 'an incomplete copy closed for automatic recovery',
      incomplete: true,
      recovery: 'automatic' as const,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('partial'));
        await journal.ackWrite(handleId);
      },
    },
    {
      name: 'an acknowledged write closed by the ordinary ambiguous close',
      incomplete: false,
      recovery: undefined,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('acknowledged'));
        await journal.ackWrite(handleId);
      },
    },
  ])('keeps $name for manual recovery', async ({ incomplete, recovery, prepare }) => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
      writeAcknowledgement: true,
    });
    const handle = await journal.openWrite(
      '/doc.txt',
      'base-version',
      undefined,
      incomplete,
      false,
      incomplete,
    );
    await prepare(journal, handle.handleId);
    await expect(journal.closeWithoutFlush(handle.handleId, recovery)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await journal.close();

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
      writeAcknowledgement: true,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      {
        path: '/doc.txt',
        state: 'pending',
        recoveryPath: handle.recoveryPath,
        errorCode: 'EINPROGRESS',
      },
    ]);
    expect(fake.uploads).toHaveLength(0);
    await restarted.close();
  });

  it.each([
    {
      name: 'publishes acknowledged edits',
      writeAcknowledgement: true,
      incomplete: false,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('XY'));
        await journal.ackWrite(handleId);
      },
      recovered: 'XYcdefghij' as string | undefined,
    },
    {
      name: 'keeps edits from a mount without write acknowledgement',
      writeAcknowledgement: false,
      incomplete: false,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('XY'));
      },
      recovered: undefined,
    },
    {
      name: 'keeps unacknowledged edits',
      writeAcknowledgement: true,
      incomplete: false,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('XY'));
        await journal.ackWrite(handleId);
        await journal.write(handleId, 2, encode('Z'));
      },
      recovered: undefined,
    },
    {
      name: 'keeps a half-written mutation',
      writeAcknowledgement: true,
      incomplete: false,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('XY'));
        await journal.ackWrite(handleId);
        (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY] = handleId;
        await expect(journal.write(handleId, 2, encode('Z'))).rejects.toThrow(
          'injected journal persist failure',
        );
      },
      recovered: undefined,
    },
    {
      name: 'keeps an incomplete copy',
      writeAcknowledgement: true,
      incomplete: true,
      prepare: async (journal: Journal, handleId: string) => {
        await journal.write(handleId, 0, encode('XY'));
        await journal.ackWrite(handleId);
      },
      recovered: undefined,
    },
  ])(
    'helper-style teardown $name on remount',
    async ({ writeAcknowledgement, incomplete, prepare, recovered }) => {
      const root = await fixture();
      const fake = fakeClient();
      const journal = await createMountWriteback({
        client: fake.client,
        driveId: 'drive-a',
        journalRoot: root,
        writeAcknowledgement,
      });
      const handle = await journal.openWrite(
        '/doc.txt',
        'base-version',
        undefined,
        incomplete,
        false,
        incomplete,
      );
      await prepare(journal, handle.handleId);
      // The helper exited without closing the handle: only the bridge's
      // teardown close runs, and it must never publish.
      await expect(journal.close()).rejects.toMatchObject({ code: 'EIO' });
      expect(fake.uploads).toHaveLength(0);

      const restarted = await createMountWriteback({
        client: fake.client,
        driveId: 'drive-a',
        journalRoot: root,
        writeAcknowledgement,
      });
      await expect(restarted.recover()).resolves.toMatchObject([
        {
          path: '/doc.txt',
          state: recovered === undefined ? 'pending' : 'committed',
          recoveryPath: handle.recoveryPath,
        },
      ]);
      if (recovered === undefined) {
        expect(fake.uploads).toHaveLength(0);
      } else {
        expect(fake.uploads).toHaveLength(1);
        expect(new TextDecoder().decode(fake.uploads[0]!.bytes)).toBe(recovered);
      }
      await restarted.close();
    },
  );

  it('retains the session when teardown cannot persist the quarantine marker', async () => {
    const root = await fixture();
    const fake = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', null, 0, true, true);
    await journal.write(handle.handleId, 0, new TextEncoder().encode('staged'));

    // Fail only the quarantine persist inside close(): the session must
    // stay retained — data handle and path lock — so recovery can never
    // auto-publish and a retried close can finish the teardown.
    (globalThis as Record<string, unknown>)[JOURNAL_FAIL_KEY] = handle.handleId;
    await expect(journal.close()).rejects.toMatchObject({ code: 'EIO' });
    expect(fake.uploads).toHaveLength(0);

    // Recovery on the retained session must still see the in-memory
    // quarantine even though the marker never reached disk.
    await expect(journal.recover()).resolves.toMatchObject([
      {
        path: '/doc.txt',
        state: 'pending',
        recoveryPath: handle.recoveryPath,
        errorCode: 'EINPROGRESS',
      },
    ]);
    expect(fake.uploads).toHaveLength(0);

    // A retried close persists the marker and releases the session; the
    // retained record then survives a restart for manual recovery. The
    // second close still reports the pending edits as a failure; the
    // third resolves cleanly once no sessions remain.
    await expect(journal.close()).rejects.toMatchObject({ code: 'EIO' });
    await journal.close();

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('staged');
    await restarted.close();
  });

  it('replays a durable pending mutation before committing on recovery', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const { recoveryPath } = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 7,
        generation: 2,
        committedGeneration: 0,
        pendingMutation: { kind: 'truncate', size: 3 },
      },
      'partial',
    );
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'committed', recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(1);
    expect(new TextDecoder().decode(fake.uploads[0]!.bytes)).toBe('par');
    await restarted.close();
  });

  it('teardown preserves uncommitted staged edits without publishing them', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('newbytes'));

    await expect(journal.close()).rejects.toMatchObject({ code: 'EIO' });
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('newbytesij');

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    // Teardown cannot prove the mount caller saw the write acknowledged —
    // a lost bridge response looks identical — so recovery must surface the
    // stage as pending manual recovery instead of auto-committing it.
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('newbytesij');
    await restarted.close();
  });

  it('marks the whole stage manual-recovery when a mutation cannot be retired', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('aaaa'));
    // Make the journal directory unwritable so the next mutation's write-ahead
    // record cannot persist; the in-memory pending mutation must still mark the
    // stage non-publishable when the handle is closed without flushing.
    await chmod(journal.scopePath, 0o500);
    await expect(
      journal.write(handle.handleId, 4, new TextEncoder().encode('BBBB')),
    ).rejects.toThrow();
    await chmod(journal.scopePath, 0o700);
    await expect(journal.closeWithoutFlush(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await journal.close();
    expect(fake.uploads).toHaveLength(0);
    // The failed mutation was never applied; the byte at offset 4 is original.
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('aaaaefghij');

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('aaaaefghij');
    await restarted.close();
  });

  it('preserves the complete staged file for manual recovery after a failed later write', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    // Hydrates 'abcdefghij'; 'WXYZ' at offset 2 overwrites 'cdef', leaving 'ghij'.
    await journal.write(handle.handleId, 2, new TextEncoder().encode('WXYZ'));
    // A later chunk fails with unknown outcome; the mount retires the handle
    // through closeWrite/closeWithoutFlush instead of flushing or truncating.
    await expect(journal.closeWithoutFlush(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    await journal.close();
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('abWXYZghij');

    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath: handle.recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    // The complete recovery file — accepted write plus the original suffix —
    // remains readable for manual recovery.
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('abWXYZghij');
    await restarted.close();
  });

  it('reports a corrupt journal without blocking listing or recovery of valid journals', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const valid = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 8,
        generation: 1,
        committedGeneration: 0,
        producerComplete: true,
      },
      'complete',
    );
    const corruptId = randomUUID();
    await writeFile(join(valid.scopePath, `${corruptId}.data`), 'orphan', { mode: 0o600 });
    await writeFile(join(valid.scopePath, `${corruptId}.json`), '{broken', { mode: 0o600 });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });

    // The corrupt entry cannot be mapped to a folder, so it is skipped; the
    // valid staged entry is still listed.
    await expect(journal.listStaged('/')).resolves.toEqual([
      expect.objectContaining({ path: '/doc.txt' }),
    ]);

    const results = await journal.recover();
    expect(results).toHaveLength(2);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: '/doc.txt',
          state: 'committed',
          recoveryPath: valid.recoveryPath,
        }),
        expect.objectContaining({ state: 'pending', errorCode: 'EIO' }),
      ]),
    );
    // Neither corrupt nor committed-away recovery data is deleted as cleanup.
    await expect(readFile(join(valid.scopePath, `${corruptId}.json`), 'utf8')).resolves.toBe(
      '{broken',
    );
    await expect(readFile(join(valid.scopePath, `${corruptId}.data`), 'utf8')).resolves.toBe(
      'orphan',
    );
    await journal.close();
  });

  it.skipIf(process.platform === 'win32')(
    'closes the staged data descriptor when recovery fails after opening it',
    async () => {
      const root = await fixture();
      const fake = fakeClient();
      const journalId = randomUUID();
      const persisted = await crashFixture(
        root,
        fake.client,
        {
          id: journalId,
          path: '/doc.txt',
          baseVersionId: 'base-version',
          state: 'dirty',
          size: 5,
          generation: 1,
          committedGeneration: 0,
          pendingMutation: {
            kind: 'write',
            offset: 0,
            data: Buffer.from('patch').toString('base64'),
          },
        },
        'base!',
      );
      const journal = await createMountWriteback({
        client: fake.client,
        driveId: 'drive-a',
        journalRoot: root,
      });
      try {
        // Read-only journal directory: the data descriptor opens, then
        // persistRecord fails — the opened descriptor must still be closed.
        await chmod(persisted.scopePath, 0o500);
        const countFds = async () => (await readdir('/dev/fd')).length;
        const before = await countFds();
        const results = await journal.recover();
        expect(results).toEqual([
          expect.objectContaining({
            path: '/doc.txt',
            state: 'pending',
            recoveryPath: persisted.recoveryPath,
          }),
        ]);
        expect(await countFds()).toBeLessThanOrEqual(before);
        // The pending mutation is preserved for the next recovery attempt.
        const persistedRecord = JSON.parse(
          await readFile(join(persisted.scopePath, `${journalId}.json`), 'utf8'),
        ) as { pendingMutation?: { kind: string } };
        expect(persistedRecord.pendingMutation?.kind).toBe('write');
      } finally {
        await chmod(persisted.scopePath, 0o700);
        await journal.close().catch(() => undefined);
      }
    },
  );

  it('never publishes a durable detach intent on recovery', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const { recoveryPath } = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 9,
        generation: 1,
        committedGeneration: 0,
        detachIntent: true,
      },
      'late-data',
    );
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(recoveryPath))).toBe('late-data');
    await restarted.close();
  });

  it('discards a detached stage on a normal close', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.detachIntent(handle.handleId);
    await journal.detach(handle.handleId);
    // A write after the unlink is what a normal close may discard.
    await journal.write(handle.handleId, 0, new TextEncoder().encode('ZZ'));
    await expect(journal.closeWithoutFlush(handle.handleId, 'detached')).resolves.toEqual({});
    await expect(readdir(journal.scopePath)).resolves.toEqual(['.locks']);
    await journal.close();
  });

  it('frees a detached path without releasing a newer session lock', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const first = await journal.openWrite('/doc.txt', 'base-version');
    await journal.detachIntent(first.handleId);
    await journal.detach(first.handleId);
    // Open the second session while the first's close is still pending.
    const closing = journal.closeWithoutFlush(first.handleId, 'detached');
    const second = await journal.openWrite('/doc.txt', null);
    await expect(closing).resolves.toEqual({});
    await expect(journal.openWrite('/doc.txt', null)).rejects.toMatchObject({ code: 'EBUSY' });
    await journal.closeWithoutFlush(second.handleId);
    await journal.close();
  });
  it('refuses every upload while a detach intent is set and keeps the bytes', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('ok'));
    await journal.detachIntent(handle.handleId);
    // A successful upload never resolves an unlink intent: only evidence
    // about the file does.
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({
      code: 'EIO',
      recoveryPath: handle.recoveryPath,
    });
    await expect(journal.release(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath))).toBe('okcdefghij');
    // The intent survives on disk for recovery.
    const scope = join(await realpath(root), 'a'.repeat(64));
    const records = (await readdir(scope)).filter((name) => name.endsWith('.json'));
    expect(records).toHaveLength(1);
    const record = JSON.parse(await readFile(join(scope, records[0]!), 'utf8')) as {
      detachIntent?: boolean;
    };
    expect(record.detachIntent).toBe(true);
    await journal.close();
  });

  it('refuses to publish a detached stage and keeps it as recovery', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.detachIntent(handle.handleId);
    await journal.detach(handle.handleId);
    // Writes after the unlink still succeed: the descriptor stays usable.
    await journal.write(handle.handleId, 0, new TextEncoder().encode('XY'));
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({ code: 'EIO' });
    await expect(journal.closeWithoutFlush(handle.handleId)).resolves.toMatchObject({
      recoveryPath: handle.recoveryPath,
    });
    expect(fake.uploads).toHaveLength(0);
    expect(new TextDecoder().decode(await readFile(handle.recoveryPath)).slice(0, 2)).toBe('XY');
    await journal.close();
  });

  it('keeps the session detached in memory when the detached mark cannot persist', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.detachIntent(handle.handleId);
    await chmod(journal.scopePath, 0o500);
    await expect(journal.detach(handle.handleId)).resolves.toBeUndefined();
    await chmod(journal.scopePath, 0o700);
    // The durable intent is the protection; the open descriptor keeps working.
    await expect(
      journal.write(handle.handleId, 0, new TextEncoder().encode('ok')),
    ).resolves.toEqual({ bytesWritten: 2 });
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({ code: 'EIO' });
    await expect(journal.closeWithoutFlush(handle.handleId, 'detached')).resolves.toEqual({});
    expect(fake.uploads).toHaveLength(0);
    await journal.close();
  });

  it('resolves an unlink through a live session whose journal cannot be listed', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('ok'));
    await expect(journal.resolveUnlinkVersion(handle.handleId)).resolves.toEqual({
      versionId: 'committed-intent-1',
    });
    expect(fake.uploads).toHaveLength(1);
    await journal.close().catch(() => undefined);
  });
  it('marks an unacknowledged detach intent for manual recovery and hides it', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const { recoveryPath, scopePath } = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        state: 'dirty',
        size: 9,
        generation: 1,
        committedGeneration: 0,
        unacknowledged: true,
        detachIntent: true,
      },
      'late-data',
    );
    const restarted = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    await expect(restarted.recover()).resolves.toMatchObject([
      { path: '/doc.txt', state: 'pending', recoveryPath },
    ]);
    expect(fake.uploads).toHaveLength(0);
    const records = (await readdir(scopePath)).filter((name) => name.endsWith('.json'));
    const record = JSON.parse(await readFile(join(scopePath, records[0]!), 'utf8')) as {
      errorCode?: string;
      producerComplete?: boolean;
    };
    expect(record).toMatchObject({ errorCode: 'MANUAL_RECOVERY', producerComplete: false });
    await expect(restarted.listStaged('/')).resolves.toEqual([]);
    await restarted.close();
  });
  it('keeps a live intent session listed while its unlink has not landed', async () => {
    const root = await fixture();
    const fake = fakeClient();
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('x'));
    await journal.detachIntent(handle.handleId);
    await expect(journal.listStaged('/')).resolves.toMatchObject([
      { path: '/doc.txt', handleId: handle.handleId },
    ]);
    await journal.cancelDetachIntent(handle.handleId);
    await expect(journal.listStaged('/')).resolves.toMatchObject([
      { path: '/doc.txt', handleId: handle.handleId },
    ]);
    await journal.close().catch(() => undefined);
  });

  it('opens and lists files while the journal of another open file is being replaced', async () => {
    const root = await fixture();
    const { client } = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const busy = await journal.openWrite('/busy.txt', null);
    const journalPath = join(journal.scopePath, `${busy.handleId}.json`);

    // Each call replaces the journal file exactly once.
    Object.assign(beforeJournalOpen, {
      path: journalPath,
      run: () => journal.detachIntent(busy.handleId),
    });
    const other = await journal.openWrite('/other.txt', null);
    expect(beforeJournalOpen.path).toBeUndefined();

    Object.assign(beforeJournalOpen, {
      path: journalPath,
      run: () => journal.cancelDetachIntent(busy.handleId),
    });
    expect((await journal.listStaged('/')).map(({ path }) => path)).toContain('/busy.txt');

    await journal.release(other.handleId);
    await journal.release(busy.handleId);
    await journal.close();
  });

  it('opens a file while the journal of another file is being removed', async () => {
    const root = await fixture();
    const { client } = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const closing = await journal.openWrite('/closing.txt', null);
    Object.assign(beforeJournalOpen, {
      path: join(journal.scopePath, `${closing.handleId}.json`),
      run: () => rm(join(journal.scopePath, `${closing.handleId}.json`)),
    });
    const other = await journal.openWrite('/other.txt', null);
    expect(beforeJournalOpen.path).toBeUndefined();
    await journal.release(other.handleId);
    await journal.release(closing.handleId);
    await journal.close();
  });

  it('refuses a write that was queued behind the close and keeps the path usable', async () => {
    const root = await fixture();
    const { client } = fakeClient({ baseVersionId: null });
    const journal = await createMountWriteback({ client, driveId: 'drive-a', journalRoot: root });
    const handle = await journal.openWrite('/doc.txt', null);
    const closing = journal.release(handle.handleId);
    const late = journal.write(handle.handleId, 0, new TextEncoder().encode('late'));
    const lateResult = expect(late).rejects.toMatchObject({ code: 'EBADF' });
    await expect(closing).resolves.toEqual({});
    await lateResult;

    const reopened = await journal.openWrite('/doc.txt', 'base-version').catch((error) => error);
    expect(reopened).not.toMatchObject({ code: 'EBUSY' });
    expect(await journal.recover()).toEqual([]);
    await journal.close();
  });

  it('saves later writes after the reply to an earlier commit was lost', async () => {
    const root = await fixture();
    // A server that enforces the base version, as the real one does.
    let current = 'base-version';
    const intents = new Map<string, Version>();
    const saved: string[] = [];
    const fake = fakeClient();
    const conflict = () =>
      Object.assign(new Error('conflict'), {
        code: 'conflict',
        status: 409,
        state: 'changed',
        currentVersionId: current,
      });
    Object.assign(fake.client, {
      async putStream(
        _drive: string,
        path: string,
        plaintext: AsyncIterable<Uint8Array>,
        _size: number,
        options: PutStreamOptions,
      ) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of plaintext) chunks.push(chunk.slice());
        const intent = `intent-${intents.size + 1}`;
        await options.onIntent?.(intent);
        await options.onUploadComplete?.(intent);
        if (options.ifVersionId !== current) throw conflict();
        const result = version(`version-${intents.size + 1}`, path);
        intents.set(intent, result);
        current = result.id;
        saved.push(new TextDecoder().decode(joinBytes(chunks)));
        if (intents.size === 1)
          throw Object.assign(new Error('commit response lost'), { status: 502 });
        return result;
      },
      replayCommit: async (_drive: string, intent: string) => intents.get(intent),
    });
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    const handle = await journal.openWrite('/doc.txt', 'base-version');
    await journal.write(handle.handleId, 0, new TextEncoder().encode('first'));
    await expect(journal.flush(handle.handleId)).rejects.toMatchObject({ status: 502 });
    await journal.write(handle.handleId, 0, new TextEncoder().encode('again'));
    await expect(journal.flush(handle.handleId)).resolves.toMatchObject({ id: 'version-2' });
    expect(saved).toEqual(['firstfghij', 'againfghij']);
    await journal.release(handle.handleId);
    await journal.close();
  });

  it.each([
    ['a clean file', { state: 'clean', generation: 1, committedGeneration: 1, versionId: 'v1' }],
    ['a deleted file', { state: 'dirty', generation: 2, committedGeneration: 1, detached: true }],
  ])('finishes a journal cleanup of %s that a crash interrupted', async (_name, fields) => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      { path: '/doc.txt', baseVersionId: 'v1', size: 5, ...fields },
      'local',
    );
    // Cleanup deletes the staged copy first and the journal record second.
    await rm(persisted.recoveryPath);
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    expect(await journal.recover()).toEqual([]);
    expect((await readdir(persisted.scopePath)).filter((name) => name !== '.locks')).toEqual([]);
    await journal.close();
  });

  it.each([
    ['a size that does not match the staged copy', { size: 2, generation: 1 }],
    ['no edits despite its unsaved state', { size: 5, generation: 0 }],
    ['an unfinished download despite its edits', { size: 5, generation: 1, state: 'hydrating' }],
  ])('keeps the staged copy when a damaged journal claims %s', async (_name, fields) => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'base-version',
        versionId: 'base-version',
        state: 'dirty',
        committedGeneration: 0,
        ...fields,
      },
      'local',
    );
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    expect(await journal.recover()).toMatchObject([{ state: 'pending' }]);
    expect(fake.uploads).toHaveLength(0);
    expect(await readFile(persisted.recoveryPath, 'utf8')).toBe('local');
    await journal.close();
  });

  describe('later edits after an upload with an unknown outcome', () => {
    async function editAfterFailedSave(
      baseVersionId: string | null,
      replayError: Record<string, unknown>,
      failBeforeUpload = false,
    ) {
      const root = await fixture();
      const fake = fakeClient();
      const saved: string[] = [];
      let puts = 0;
      Object.assign(fake.client, {
        async putStream(
          _drive: string,
          path: string,
          plaintext: AsyncIterable<Uint8Array>,
          _size: number,
          options: PutStreamOptions,
        ) {
          const chunks: Uint8Array[] = [];
          for await (const chunk of plaintext) chunks.push(chunk.slice());
          puts += 1;
          await options.onIntent?.(`intent-${puts}`);
          if (puts === 1 && failBeforeUpload)
            throw Object.assign(new Error('upload failed'), { status: 503 });
          await options.onUploadComplete?.(`intent-${puts}`);
          if (puts === 1) throw Object.assign(new Error('reply lost'), { status: 502 });
          saved.push(new TextDecoder().decode(joinBytes(chunks)));
          return version(`version-${puts}`, path);
        },
        async replayCommit() {
          throw Object.assign(new Error('synthetic'), replayError);
        },
      });
      const journal = await createMountWriteback({
        client: fake.client,
        driveId: 'drive-a',
        journalRoot: root,
      });
      const handle = await journal.openWrite(
        '/doc.txt',
        baseVersionId,
        undefined,
        baseVersionId !== null,
        baseVersionId === null,
      );
      await journal.write(handle.handleId, 0, new TextEncoder().encode('first'));
      await expect(journal.flush(handle.handleId)).rejects.toThrow();
      await journal.write(handle.handleId, 0, new TextEncoder().encode('again'));
      return { journal, handle, saved };
    }
    const forgotten = { status: 404, code: 'not_found' };

    it.each([
      ['a create the server has forgotten', null, forgotten],
      [
        'a create that met another file',
        null,
        { status: 409, code: 'conflict', state: 'exists', currentVersionId: 'theirs' },
      ],
      [
        'a save over a changed file',
        'base-version',
        { status: 409, code: 'conflict', state: 'changed', currentVersionId: 'theirs' },
      ],
    ])('stay local after %s', async (_name, base, replayError) => {
      const { journal, handle, saved } = await editAfterFailedSave(base, replayError);
      const expected = { code: 'ESTALE', recoveryPath: handle.recoveryPath };
      await expect(journal.flush(handle.handleId)).rejects.toMatchObject(expected);
      // Writing more must not turn the refusal into a new upload.
      await journal.write(handle.handleId, 0, new TextEncoder().encode('third'));
      await expect(journal.flush(handle.handleId)).rejects.toMatchObject(expected);
      await journal.release(handle.handleId);
      expect(await journal.recover()).toMatchObject([{ path: '/doc.txt', state: 'conflict' }]);
      expect(saved).toEqual([]);
      expect(await readFile(handle.recoveryPath, 'utf8')).toBe('third');
      await journal.close();
    });

    it.each([
      ['a versioned save the server has forgotten', 'base-version', forgotten, false],
      ['an expired create', null, { status: 409, code: 'conflict' }, false],
      ['a create whose upload never finished', null, forgotten, true],
    ])('are saved after %s', async (_name, base, replayError, failBeforeUpload) => {
      const { journal, handle, saved } = await editAfterFailedSave(
        base,
        replayError,
        failBeforeUpload,
      );
      await expect(journal.flush(handle.handleId)).resolves.toMatchObject({ id: 'version-2' });
      expect(saved).toEqual(['again']);
      await journal.release(handle.handleId);
      await journal.close();
    });
  });

  it.each([
    [
      'an unapplied write',
      {
        pendingMutation: { kind: 'write', offset: 0, data: Buffer.from('kept').toString('base64') },
      },
    ],
    ['a manual-recovery marker', { errorCode: 'MANUAL_RECOVERY' }],
  ])('reports a deleted file journal with %s but no staged copy', async (_name, fields) => {
    const root = await fixture();
    const fake = fakeClient();
    const persisted = await crashFixture(
      root,
      fake.client,
      {
        path: '/doc.txt',
        baseVersionId: 'v1',
        state: 'dirty',
        size: 5,
        generation: 2,
        committedGeneration: 1,
        detached: true,
        ...fields,
      },
      'local',
    );
    await rm(persisted.recoveryPath);
    const journalPath = persisted.recoveryPath.replace(/data$/u, 'json');
    const before = await readFile(journalPath, 'utf8');
    const journal = await createMountWriteback({
      client: fake.client,
      driveId: 'drive-a',
      journalRoot: root,
    });
    expect(await journal.recover()).toMatchObject([{ path: '/doc.txt', state: 'pending' }]);
    expect(await readFile(journalPath, 'utf8')).toBe(before);
    await journal.close();
  });
});
