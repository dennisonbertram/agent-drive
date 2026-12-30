import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat, mkdir, readdir, realpath, rename, unlink, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { withSqliteFileLock } from './config.js';
import type { AgentDriveClient, PutStreamOptions, Version } from './client.js';

export const MOUNT_WRITE_MAX_BYTES = 1024 * 1024;
export const MOUNT_READ_MAX_BYTES = 1024 * 1024;
export const MOUNT_FILE_MAX_BYTES = 5 * 1024 * 1024 * 1024;

export type MountWritebackRpcRequest =
  | {
      id: string;
      op: 'openWrite';
      path: string;
      baseVersionId: string | null;
      size?: number;
      truncateOnOpen?: boolean;
      incomplete?: boolean;
    }
  | { id: string; op: 'write'; handleId: string; offset: number; data: string }
  | { id: string; op: 'truncate'; handleId: string; size: number }
  | { id: string; op: 'completeWrite'; handleId: string }
  | { id: string; op: 'finalizeWrite'; handleId: string; operationId: string }
  | { id: string; op: 'readStaged'; handleId: string; offset: number; size: number }
  | { id: string; op: 'ackWrite'; handleId: string }
  | {
      id: string;
      op: 'closeWrite';
      handleId: string;
      recovery?: 'manual' | 'automatic' | 'detached';
    }
  | { id: string; op: 'flush' | 'release'; handleId: string };

export type MountNamespaceMutationRequest =
  | { id: string; op: 'mkdir' | 'rmdir'; path: string }
  | { id: string; op: 'unlink'; path: string; ifVersionId: string }
  | {
      id: string;
      op: 'rename';
      path: string;
      destinationPath: string;
      ifSourceVersionId: string;
      ifDestinationVersionId: string | null;
      operationId: string;
    };

export type MountWritebackOptions = {
  client: AgentDriveClient;
  driveId: string;
  /** Private local root; the scope directory and files are created mode 0700/0600. */
  journalRoot: string;
  /**
   * The mount bridge sends `ackWrite` after replying to the kernel for a
   * staged mutation. When enabled, applied mutations stay flagged
   * `unacknowledged` in the journal until that acknowledgement (or a
   * durable commit) arrives, so recovery can never auto-publish bytes the
   * caller may not have seen accepted. Consumers whose protocol has no
   * acknowledgement must leave this off.
   */
  writeAcknowledgement?: boolean;
};

export type WritebackVersion = Pick<Version, 'id' | 'path'>;

export type MountWritebackOpenedFile = {
  handleId: string;
  recoveryPath: string;
  size: number;
};

export type MountWritebackRead = { data: Uint8Array; eof: boolean };

export type MountWritebackRecovery = {
  path: string;
  state: 'committed' | 'conflict' | 'pending' | 'busy';
  recoveryPath: string;
  versionId?: string;
  currentVersionId?: string;
  errorCode?: string;
};

export type MountWritebackStagedEntry = {
  path: string;
  size: number;
  handleId?: string;
  recoveryPath: string;
  state: JournalState;
  versionId?: string;
};

export class MountWritebackError extends Error {
  readonly code: string;
  readonly recoveryPath?: string;
  readonly path?: string;
  readonly currentVersionId?: string;

  constructor(
    code: string,
    message: string,
    details: { path?: string; recoveryPath?: string; currentVersionId?: string } = {},
  ) {
    super(message);
    this.name = 'MountWritebackError';
    this.code = code;
    if (details.path !== undefined) this.path = details.path;
    if (details.recoveryPath !== undefined) this.recoveryPath = details.recoveryPath;
    if (details.currentVersionId !== undefined) this.currentVersionId = details.currentVersionId;
  }
}

export class MountWritebackConflictError extends MountWritebackError {
  constructor(path: string, recoveryPath: string, currentVersionId?: string) {
    super('ESTALE', `The remote file changed. Local edits are preserved at ${recoveryPath}.`, {
      path,
      recoveryPath,
      ...(currentVersionId ? { currentVersionId } : {}),
    });
    this.name = 'MountWritebackConflictError';
  }
}

export type MountWriteback = {
  readonly scopeId: string;
  readonly scopePath: string;
  openWrite(
    path: string,
    baseVersionId: string | null,
    sizeHint?: number,
    truncateOnOpen?: boolean,
    allowTrashedCreate?: boolean,
    incomplete?: boolean,
  ): Promise<MountWritebackOpenedFile>;
  write(handleId: string, offset: number, data: Uint8Array): Promise<{ bytesWritten: number }>;
  truncate(handleId: string, size: number): Promise<{ size: number }>;
  completeWrite(handleId: string): Promise<void>;
  readStaged(handleId: string, offset: number, size: number): Promise<MountWritebackRead>;
  flush(handleId: string): Promise<WritebackVersion>;
  finalize(handleId: string): Promise<WritebackVersion>;
  release(handleId: string): Promise<{ recoveryPath?: string }>;
  /**
   * Close without publishing. `manual` (the default) quarantines any
   * uncommitted edits for manual recovery. `automatic` is for a mount whose
   * kernel reply was delivered and acknowledged but whose publish then
   * failed: the journal stays eligible for automatic recovery, but only when
   * the durable record proves the acknowledgement and the session is
   * complete — otherwise it falls back to the manual quarantine.
   * `detached` is the normal last close of a detached stage (the file's
   * name is confirmed gone): POSIX discards those bytes. A helper that
   * cannot say the close is normal omits it, and the recovery copy stays.
   */
  closeWithoutFlush(
    handleId: string,
    recovery?: 'manual' | 'automatic' | 'detached',
  ): Promise<{ recoveryPath?: string }>;
  /**
   * Durable acknowledgement that the mount replied to the kernel for the
   * handle's staged mutations. Bridges without the operation simply never
   * call it, which keeps recovery conservative.
   */
  ackWrite(handleId: string): Promise<void>;
  /**
   * The file's name was removed while this handle stayed open (an unlink or
   * an overwriting rename): the stage's bytes belong to an unlinked file and
   * must never be published back to the removed path. Persists the marker in
   * the journal (fail closed: an unpersistable marker quarantines the
   * record) and frees the path so new files can use it again.
   */
  detach(handleId: string): Promise<void>;
  /**
   * Persist that an unlink of this handle's path is about to be submitted.
   * Must succeed before the unlink request is sent: a crash between the
   * server-side delete and `detach` would otherwise leave a journal that
   * republishes post-unlink writes over a restored copy. No path lock is
   * released — the name still exists until the unlink succeeds.
   */
  /** Resolves true when this call persisted a new intent. */
  detachIntent(handleId: string): Promise<boolean>;
  /** The unlink was rejected: clear the intent and keep serving the file. */
  cancelDetachIntent(handleId: string): Promise<void>;
  /**
   * Resolve the version an unlink of this live session must pin: flush its
   * uncommitted edits first (or confirm it is clean) and return the
   * committed version. A flush failure fails the unlink. `undefined` means
   * no session is live, so the caller may use its cached committed version.
   */
  resolveUnlinkVersion(handleId: string): Promise<{ versionId: string } | undefined>;
  listStaged(prefix?: string): Promise<MountWritebackStagedEntry[]>;
  /**
   * Keep a confirmed-deleted stage's uncommitted bytes as a manual recovery
   * copy instead of discarding them at the detached close. Only the bytes
   * that exist solely locally are at risk; a clean stage stays disposable.
   * In-memory only: a crash leaves the detached journal, which recover()
   * already quarantines for manual recovery.
   */
  retainDetached(handleId: string): Promise<boolean>;
  /** `closedOnly` leaves sessions that are still open to their own flush and close. */
  recover(options?: { closedOnly?: boolean }): Promise<MountWritebackRecovery[]>;
  close(): Promise<void>;
};

type JournalState = 'hydrating' | 'clean' | 'dirty' | 'uploading' | 'uploaded' | 'conflict';
type PendingMutation =
  | { kind: 'write'; offset: number; data: string }
  | { kind: 'truncate'; size: number };

type JournalRecord = {
  format: 1;
  scopeId: string;
  id: string;
  path: string;
  baseVersionId: string | null;
  allowTrashedCreate?: boolean;
  tags?: string[];
  description?: string | null;
  state: JournalState;
  producerComplete?: boolean;
  size: number;
  generation: number;
  committedGeneration: number;
  versionId?: string;
  intentId?: string;
  pendingMutation?: PendingMutation;
  conflictVersionId?: string;
  errorCode?: string;
  /**
   * A staged mutation was durably applied but the mount has not yet
   * confirmed the kernel accepted the bridge reply. Recovery treats the
   * record like pending data and never auto-publishes it; the flag clears
   * on `ackWrite` or when a commit intent becomes durable.
   */
  unacknowledged?: boolean;
  /**
   * The file's name was removed while the staged handle stayed open: the
   * staged bytes belong to an unlinked file. Recovery must never publish
   * such a record automatically, and the path is free for new files again.
   * Older journals without the field load unchanged.
   */
  detached?: boolean;
  /**
   * Persisted before an unlink of the staged path is submitted. The unlink
   * may have succeeded even if the process dies before `detached` is written,
   * so recovery and path reuse must treat this exactly like `detached`; it is
   * cleared if the unlink is rejected. Older journals lack the field.
   */
  detachIntent?: boolean;
};

type LockOwnership = {
  key: string;
  releaseWork: () => void;
  done: Promise<void>;
  released: boolean;
};
type ActiveSession = {
  record: JournalRecord;
  journalPath: string;
  dataPath: string;
  data: Awaited<ReturnType<typeof open>>;
  lock: LockOwnership;
  queue: Promise<void>;
  closed: boolean;
  /** A later absence confirmation must retain this stage's local bytes. */
  retainDetached?: boolean;
  /**
   * Teardown tried to quarantine this session's uncommitted edits but the
   * marker persist may have failed. recover() re-applies the marker to the
   * journal it reads from disk so a failed persist cannot silently
   * downgrade the record back to auto-publishable.
   */
  quarantineAttempted?: boolean;
};

const JOURNAL_MAX_BYTES = 2 * 1024 * 1024;
// Keyed by lock database path. The value is the lock that currently owns the
// key, so a released lock can only remove its own entry: after a detach frees
// a path, a new session may acquire the same key while the old release is
// still awaiting its database handoff, and deleting blindly would drop the new
// session's entry and admit a third session on the same path.
const activePathLocks = new Map<string, LockOwnership | null>();

function recordPath(scopePath: string, id: string) {
  return join(scopePath, `${id}.json`);
}

function stagePath(scopePath: string, id: string) {
  return join(scopePath, `${id}.data`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function apiErrorDetails(error: unknown) {
  if (!isRecord(error)) return {};
  return {
    code: typeof error.code === 'string' ? error.code : undefined,
    status: typeof error.status === 'number' ? error.status : undefined,
    state: typeof error.state === 'string' ? error.state : undefined,
    currentVersionId:
      typeof error.currentVersionId === 'string' ? error.currentVersionId : undefined,
  };
}

function checkRemotePath(path: string): void {
  if (
    !isAbsolute(path) ||
    path.length > 1024 ||
    path === '/' ||
    path.endsWith('/') ||
    path.includes('//') ||
    path.includes('\\') ||
    path.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new MountWritebackError('EINVAL', 'The remote path is not canonical.');
  }
}

function parentRemotePath(path: string): string {
  const separator = path.lastIndexOf('/');
  return separator <= 0 ? '/' : path.slice(0, separator);
}

function checkSize(value: number, label: string, max = MOUNT_FILE_MAX_BYTES): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new MountWritebackError('EINVAL', `${label} is outside the supported range.`);
  }
}

function errno(error: unknown): string {
  if (error instanceof MountWritebackError) return error.code;
  if (isRecord(error) && typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code)) {
    return error.code;
  }
  return 'EIO';
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  const absolute = resolve(path);
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  const info = await lstat(absolute);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
  ) {
    throw new MountWritebackError(
      'EACCES',
      'The writeback directory must be owner-only and must not be a symlink.',
    );
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function persistRecord(scopePath: string, record: JournalRecord): Promise<void> {
  const target = recordPath(scopePath, record.id);
  const temporary = join(scopePath, `${record.id}.${randomUUID()}.tmp`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, target);
    await chmod(target, 0o600);
    await syncDirectory(scopePath);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function readRegularFile(path: string, maxBytes: number): Promise<Buffer> {
  // Check the opened file, not the path: every journal update renames a new
  // file into place, so a path checked first may name another file by now.
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) {
      throw new MountWritebackError('EIO', 'The writeback journal file is invalid.');
    }
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw new MountWritebackError(
        'EACCES',
        'The writeback journal is not owned by the current user.',
      );
    }
    await file.chmod(0o600);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function parseJournal(raw: Buffer, expectedScopeId: string, expectedId?: string): JournalRecord {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new MountWritebackError('EIO', 'The writeback journal contains invalid data.');
  }
  if (!isRecord(value)) throw new MountWritebackError('EIO', 'The writeback journal is invalid.');
  const allowedFields = new Set([
    'format',
    'scopeId',
    'id',
    'path',
    'baseVersionId',
    'allowTrashedCreate',
    'tags',
    'description',
    'state',
    'producerComplete',
    'size',
    'generation',
    'committedGeneration',
    'versionId',
    'intentId',
    'pendingMutation',
    'conflictVersionId',
    'errorCode',
    'unacknowledged',
    'detached',
    'detachIntent',
  ]);
  if (Object.keys(value).some((key) => !allowedFields.has(key))) {
    throw new MountWritebackError('EIO', 'The writeback journal contains an unsupported field.');
  }
  const record = value as unknown as JournalRecord;
  if (
    record.format !== 1 ||
    record.scopeId !== expectedScopeId ||
    typeof record.id !== 'string' ||
    !/^[0-9a-f-]{36}$/i.test(record.id) ||
    (expectedId !== undefined && record.id !== expectedId) ||
    typeof record.path !== 'string' ||
    (typeof record.baseVersionId !== 'string' && record.baseVersionId !== null) ||
    !['hydrating', 'clean', 'dirty', 'uploading', 'uploaded', 'conflict'].includes(record.state) ||
    (record.producerComplete !== undefined && typeof record.producerComplete !== 'boolean') ||
    (record.unacknowledged !== undefined && typeof record.unacknowledged !== 'boolean') ||
    (record.detached !== undefined && typeof record.detached !== 'boolean') ||
    (record.detachIntent !== undefined && typeof record.detachIntent !== 'boolean') ||
    !Number.isSafeInteger(record.size) ||
    record.size < 0 ||
    record.size > MOUNT_FILE_MAX_BYTES ||
    !Number.isSafeInteger(record.generation) ||
    record.generation < 0 ||
    !Number.isSafeInteger(record.committedGeneration) ||
    record.committedGeneration < -1
  ) {
    throw new MountWritebackError('EIO', 'The writeback journal is invalid.');
  }
  checkRemotePath(record.path);
  if (
    record.tags !== undefined &&
    (!Array.isArray(record.tags) ||
      record.tags.length > 32 ||
      record.tags.some((tag) => typeof tag !== 'string'))
  ) {
    throw new MountWritebackError('EIO', 'The writeback journal tags are invalid.');
  }
  if (
    record.allowTrashedCreate !== undefined &&
    (typeof record.allowTrashedCreate !== 'boolean' || record.baseVersionId !== null)
  ) {
    throw new MountWritebackError('EIO', 'The writeback journal recreate option is invalid.');
  }
  if (
    record.description !== undefined &&
    record.description !== null &&
    typeof record.description !== 'string'
  ) {
    throw new MountWritebackError('EIO', 'The writeback journal description is invalid.');
  }
  if (
    record.intentId !== undefined &&
    (typeof record.intentId !== 'string' || record.intentId.length > 128)
  ) {
    throw new MountWritebackError('EIO', 'The writeback journal intent is invalid.');
  }
  if ((record.state === 'uploading' || record.state === 'uploaded') && !record.intentId) {
    throw new MountWritebackError('EIO', 'The writeback journal intent is missing.');
  }
  if (record.pendingMutation !== undefined) {
    const pending = record.pendingMutation;
    if (!isRecord(pending))
      throw new MountWritebackError('EIO', 'The writeback journal mutation is invalid.');
    if (pending.kind === 'write') {
      if (
        !Number.isSafeInteger(pending.offset) ||
        pending.offset < 0 ||
        typeof pending.data !== 'string'
      ) {
        throw new MountWritebackError('EIO', 'The writeback journal mutation is invalid.');
      }
      const bytes = Buffer.from(pending.data, 'base64');
      if (
        bytes.byteLength > MOUNT_WRITE_MAX_BYTES ||
        (pending.offset as number) + bytes.byteLength > MOUNT_FILE_MAX_BYTES ||
        bytes.toString('base64') !== pending.data
      ) {
        throw new MountWritebackError('EIO', 'The writeback journal mutation is invalid.');
      }
    } else if (pending.kind === 'truncate') {
      checkSize(pending.size, 'Journal truncate size');
    } else {
      throw new MountWritebackError('EIO', 'The writeback journal mutation is invalid.');
    }
  }
  return record;
}

async function acquirePathLock(lockDirectory: string, pathHash: string): Promise<LockOwnership> {
  const databasePath = resolve(join(lockDirectory, `${pathHash}.sqlite`));
  if (activePathLocks.has(databasePath)) {
    throw new MountWritebackError('EBUSY', 'Another local mount has this file open.');
  }
  try {
    const info = await lstat(databasePath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
      (process.platform !== 'win32' && (info.mode & 0o200) === 0) ||
      (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
    ) {
      throw new MountWritebackError('EACCES', 'The writeback lock database is unsafe.');
    }
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
  }
  if (activePathLocks.has(databasePath)) {
    throw new MountWritebackError('EBUSY', 'Another local mount has this file open.');
  }
  activePathLocks.set(databasePath, null);
  let releaseWork!: () => void;
  let resolveAcquired!: () => void;
  let rejectAcquired!: (error: unknown) => void;
  let enteredWork = false;
  const released = new Promise<void>((resolveRelease) => {
    releaseWork = resolveRelease;
  });
  const acquired = new Promise<void>((resolveAcquire, rejectAcquire) => {
    resolveAcquired = resolveAcquire;
    rejectAcquired = rejectAcquire;
  });
  const done = withSqliteFileLock(
    databasePath,
    async () => {
      enteredWork = true;
      resolveAcquired();
      await released;
    },
    { owner: 'mount-writeback', timeoutMs: 0 },
  ).catch((error: unknown) => {
    if (!enteredWork) rejectAcquired(error);
    throw error;
  });
  done.catch(() => undefined);
  try {
    await acquired;
    const lock: LockOwnership = {
      key: databasePath,
      releaseWork,
      done,
      released: false,
    };
    activePathLocks.set(databasePath, lock);
    return lock;
  } catch (error) {
    activePathLocks.delete(databasePath);
    if (error instanceof MountWritebackError) throw error;
    if (error instanceof Error && /timed out waiting for .* lock database/iu.test(error.message)) {
      throw new MountWritebackError('EBUSY', 'Another local mount has this file open.');
    }
    if (
      error instanceof Error &&
      /unsafe permissions|must be a regular file/iu.test(error.message)
    ) {
      throw new MountWritebackError('EACCES', 'The writeback lock database is unsafe.');
    }
    throw new MountWritebackError('EIO', 'The writeback lock could not be acquired.');
  }
}

async function releasePathLock(lock: LockOwnership): Promise<void> {
  if (lock.released) return;
  lock.released = true;
  lock.releaseWork();
  try {
    await lock.done;
  } finally {
    if (activePathLocks.get(lock.key) === lock) activePathLocks.delete(lock.key);
  }
}

async function unlinkOwnedRegular(
  path: string,
  expected?: { dev: number; ino: number },
): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return false;
    if (expected && (info.dev !== expected.dev || info.ino !== expected.ino)) return false;
    const confirmed = await lstat(path);
    if (
      !confirmed.isFile() ||
      confirmed.isSymbolicLink() ||
      confirmed.dev !== info.dev ||
      confirmed.ino !== info.ino
    )
      return false;
    await unlink(path);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return true;
    throw error;
  }
}

async function unlinkJournalRecord(
  scopePath: string,
  scopeId: string,
  id: string,
): Promise<boolean> {
  const path = recordPath(scopePath, id);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    const record = parseJournal(await readRegularFile(path, JOURNAL_MAX_BYTES), scopeId, id);
    const confirmed = await lstat(path);
    if (
      !confirmed.isFile() ||
      confirmed.isSymbolicLink() ||
      confirmed.dev !== info.dev ||
      confirmed.ino !== info.ino
    )
      return false;
    if (record.id !== id) return false;
    await unlink(path);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return true;
    throw error;
  }
}

async function writeAll(
  file: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let written = 0;
  while (written < buffer.byteLength) {
    const result = await file.write(
      buffer,
      written,
      buffer.byteLength - written,
      position + written,
    );
    if (result.bytesWritten === 0)
      throw new MountWritebackError('EIO', 'A local write made no progress.');
    written += result.bytesWritten;
  }
}

async function applyPendingMutation(session: ActiveSession): Promise<void> {
  const mutation = session.record.pendingMutation;
  if (!mutation) return;
  if (mutation.kind === 'write') {
    const bytes = Buffer.from(mutation.data, 'base64');
    await writeAll(session.data, bytes, mutation.offset);
    session.record.size = Math.max(session.record.size, mutation.offset + bytes.byteLength);
  } else {
    await session.data.truncate(mutation.size);
    session.record.size = mutation.size;
  }
  await session.data.sync();
  // Persist the post-mutation record before clearing the recovery marker
  // in memory: if the durable write fails, the session must stay
  // quarantined so no later flush, release, or recovery can publish or
  // discard bytes whose journal commit never succeeded.
  const committed: JournalRecord = {
    ...session.record,
    generation: session.record.generation + 1,
    state: 'dirty',
  };
  delete committed.pendingMutation;
  delete committed.errorCode;
  // Only a finished upload is ever committed, so an unfinished one has no
  // outcome to settle before the next save.
  if (session.record.state === 'uploading') delete committed.intentId;
  await persistRecord(dirname(session.journalPath), committed);
  session.record.generation = committed.generation;
  session.record.state = committed.state;
  if (committed.intentId === undefined) delete session.record.intentId;
  delete session.record.pendingMutation;
  delete session.record.errorCode;
}

async function mutate(
  session: ActiveSession,
  mutation: PendingMutation,
  writeAcknowledgement: boolean,
): Promise<void> {
  if (session.record.errorCode === 'MANUAL_RECOVERY') {
    throw new MountWritebackError(
      'EINPROGRESS',
      'This staged copy was retained for manual recovery and will not accept new mutations.',
      { path: session.record.path, recoveryPath: session.dataPath },
    );
  }
  // The non-publishable marker is persisted in the same write-ahead record as
  // the mutation itself: if applying or syncing the mutation fails, recovery
  // must never replay or publish the ambiguous bytes without depending on a
  // second best-effort disk write. applyPendingMutation clears the marker
  // only after the mutation and the final journal record persist together.
  // `unacknowledged` rides the same records and survives the post-apply
  // persist: the mutation is durable but the mount has not yet confirmed
  // the kernel accepted the bridge reply, so recovery must keep treating
  // the staged bytes as unconfirmed until ackWrite or a durable commit.
  session.record.pendingMutation = mutation;
  session.record.errorCode = 'MANUAL_RECOVERY';
  if (writeAcknowledgement) session.record.unacknowledged = true;
  await persistRecord(dirname(session.journalPath), session.record);
  await applyPendingMutation(session);
}

function serialized<T>(session: ActiveSession, operation: () => Promise<T>): Promise<T> {
  const previous = session.queue;
  let release!: () => void;
  session.queue = new Promise<void>((resolveQueue) => {
    release = resolveQueue;
  });
  return previous
    .then(() => {
      // The handle may have closed while this operation waited. Running it now
      // would write a journal record whose staged copy and path lock are gone.
      if (session.closed) throw new MountWritebackError('EBADF', 'The write handle is closed.');
      return operation();
    })
    .finally(release);
}

function attachRecovery(error: unknown, record: JournalRecord, dataPath: string): Error {
  const details = apiErrorDetails(error);
  if (details.status === 409 && details.code === 'conflict') {
    record.state = 'conflict';
    if (details.currentVersionId) record.conflictVersionId = details.currentVersionId;
    else delete record.conflictVersionId;
    if (details.state !== undefined) {
      record.errorCode = 'ESTALE';
      return new MountWritebackConflictError(record.path, dataPath, details.currentVersionId);
    }
    record.errorCode = 'EIO';
    return new MountWritebackError(
      'EIO',
      `The upload intent expired. Local edits are preserved at ${dataPath}.`,
      {
        path: record.path,
        recoveryPath: dataPath,
      },
    );
  }
  if (error instanceof Error) {
    Object.assign(error as Error & { recoveryPath?: string; path?: string }, {
      recoveryPath: dataPath,
      path: record.path,
    });
    return error;
  }
  return new MountWritebackError(
    'EIO',
    'The write could not be committed; local edits are preserved.',
    {
      path: record.path,
      recoveryPath: dataPath,
    },
  );
}

function toVersion(record: JournalRecord): WritebackVersion {
  if (!record.versionId)
    throw new MountWritebackError('EIO', 'The staged file has no committed version.');
  return { id: record.versionId, path: record.path };
}

// Local edits that no commit has durably published yet: an in-flight
// mutation or a generation ahead of the committed one. Uploaded and
// conflicted records already carry their own recovery semantics.
function hasUncommittedEdits(record: JournalRecord): boolean {
  return (
    (record.pendingMutation !== undefined || record.generation !== record.committedGeneration) &&
    record.state !== 'uploaded' &&
    record.state !== 'conflict'
  );
}

async function removeJournalFiles(session: ActiveSession): Promise<void> {
  const dir = dirname(session.journalPath);
  const dataInfo = await session.data.stat().catch(() => undefined);
  await session.data.close().catch(() => undefined);
  session.closed = true;
  await unlinkOwnedRegular(session.dataPath, dataInfo);
  await unlinkJournalRecord(dir, session.record.scopeId, session.record.id);
  await syncDirectory(dir);
}

export async function createMountWriteback(
  options: MountWritebackOptions,
): Promise<MountWriteback> {
  if (!options.driveId || options.driveId.length > 256)
    throw new MountWritebackError('EINVAL', 'A drive id is required.');
  if (!options.journalRoot.trim())
    throw new MountWritebackError('EINVAL', 'A private journal root is required.');
  if (!options.client || typeof options.client.writebackScopeId !== 'function') {
    throw new MountWritebackError(
      'EINVAL',
      'The client does not support scoped writeback journals.',
    );
  }
  const scopeId = options.client.writebackScopeId(options.driveId);
  if (!/^[a-f0-9]{64}$/.test(scopeId))
    throw new MountWritebackError('EINVAL', 'The writeback scope identity is invalid.');
  const writeAcknowledgement = options.writeAcknowledgement === true;
  const requestedRoot = resolve(options.journalRoot);
  await mkdir(requestedRoot, { recursive: true, mode: 0o700 });
  const rootInfo = await lstat(requestedRoot);
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    (typeof process.getuid === 'function' && rootInfo.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (rootInfo.mode & 0o077) !== 0)
  ) {
    throw new MountWritebackError('EACCES', 'The writeback root must be an owner-only directory.');
  }
  const root = await realpath(requestedRoot);
  if (root === '/' || dirname(root) === '/' || root === resolve(homedir())) {
    throw new MountWritebackError(
      'EINVAL',
      'The writeback root must be a dedicated private directory.',
    );
  }
  await ensurePrivateDirectory(root);
  const scopePath = join(root, scopeId);
  await ensurePrivateDirectory(scopePath);
  const lockDirectory = join(scopePath, '.locks');
  await ensurePrivateDirectory(lockDirectory);
  const sessions = new Map<string, ActiveSession>();

  const requireSession = (handleId: string): ActiveSession => {
    const session = sessions.get(handleId);
    if (!session || session.closed)
      throw new MountWritebackError('EBADF', 'The write handle is closed.');
    return session;
  };

  const hydrate = async (
    session: ActiveSession,
    sizeHint?: number,
    truncateOnOpen = false,
  ): Promise<void> => {
    const record = session.record;
    if (record.baseVersionId === null) {
      if (sizeHint !== undefined && sizeHint !== 0)
        throw new MountWritebackError('EINVAL', 'A new file must start empty.');
      record.state = 'dirty';
      record.committedGeneration = -1;
      record.size = 0;
      // Creating the staged file is itself a mutation whose bridge reply
      // can be lost after this durable record lands.
      if (writeAcknowledgement) record.unacknowledged = true;
      await session.data.sync();
      await persistRecord(scopePath, record);
      return;
    }
    if (truncateOnOpen) {
      const metadata = await options.client.getVersionMetadata(options.driveId, record.path, {
        versionId: record.baseVersionId,
      });
      if (metadata.id !== record.baseVersionId || (sizeHint !== undefined && sizeHint !== 0)) {
        throw new MountWritebackError('ESTALE', 'The opened remote version changed.');
      }
      record.tags = [...metadata.tags];
      record.description = metadata.description;
      record.size = 0;
      record.state = 'dirty';
      record.generation = 0;
      record.committedGeneration = -1;
      // Truncating on open mutates the staged copy before the open reply
      // can be lost, so it carries the same acknowledgement requirement.
      if (writeAcknowledgement) record.unacknowledged = true;
      await session.data.truncate(0);
      await session.data.sync();
      await persistRecord(scopePath, record);
      return;
    }
    const stream = await options.client.getStream(options.driveId, record.path, {
      versionId: record.baseVersionId,
    });
    if (stream.version.id !== record.baseVersionId)
      throw new MountWritebackError('ESTALE', 'The opened remote version changed.');
    if (
      stream.plaintextBytes > MOUNT_FILE_MAX_BYTES ||
      (sizeHint !== undefined && sizeHint !== stream.plaintextBytes)
    ) {
      throw new MountWritebackError('ESTALE', 'The opened remote size changed.');
    }
    let offset = 0;
    for await (const chunk of stream.plaintext) {
      offset += chunk.byteLength;
      if (offset > stream.plaintextBytes || offset > MOUNT_FILE_MAX_BYTES) {
        throw new MountWritebackError(
          'EIO',
          'The opened remote stream exceeded its declared size.',
        );
      }
      await writeAll(session.data, chunk, offset - chunk.byteLength);
    }
    if (offset !== stream.plaintextBytes)
      throw new MountWritebackError('EIO', 'The opened remote stream was incomplete.');
    await session.data.truncate(offset);
    await session.data.sync();
    record.size = offset;
    record.state = 'clean';
    record.generation = 0;
    record.committedGeneration = 0;
    record.versionId = stream.version.id;
    record.tags = [...stream.version.tags];
    record.description = stream.version.description;
    await persistRecord(scopePath, record);
  };

  const commitSession = async (session: ActiveSession): Promise<WritebackVersion> => {
    const record = session.record;
    // A detached stage, or one whose unlink may have landed, belongs to a
    // file whose name is gone or may be gone: publishing it could recreate
    // the removed path or overwrite a copy restored from trash. The staged
    // bytes stay as the recovery copy and every publishing path — flush,
    // finalize, release, replay, and recovery — refuses here. Only a later
    // unlink or lookup may resolve the intent.
    if (record.detached === true || record.detachIntent === true) {
      throw new MountWritebackError(
        'EIO',
        'The file was deleted while this handle stayed open; its bytes are kept locally.',
        { path: record.path, recoveryPath: session.dataPath },
      );
    }
    if (record.errorCode === 'MANUAL_RECOVERY') {
      throw new MountWritebackError(
        'EINPROGRESS',
        'This staged copy was retained for manual recovery and will not be uploaded automatically.',
        { path: record.path, recoveryPath: session.dataPath },
      );
    }
    // A mutation whose bridge reply was never proven delivered must not
    // be published by an ordinary commit: the write caller may have seen
    // it fail. The flag clears only on ackWrite, so uncommitted
    // unacknowledged edits stay quarantined here exactly as recover()
    // already treats them — flush, finalize, release, and replay all
    // share this boundary.
    if (record.unacknowledged === true && hasUncommittedEdits(record)) {
      throw new MountWritebackError(
        'EINPROGRESS',
        'The staged write was never confirmed by the mount and stays local until acknowledged or recovered.',
        { path: record.path, recoveryPath: session.dataPath },
      );
    }
    if (record.pendingMutation) await applyPendingMutation(session);
    if (record.producerComplete === false) {
      throw new MountWritebackError(
        'EINPROGRESS',
        'The staged copy is incomplete and cannot be published.',
        { path: record.path, recoveryPath: session.dataPath },
      );
    }
    if (record.state === 'conflict') {
      throw new MountWritebackConflictError(
        record.path,
        session.dataPath,
        record.conflictVersionId,
      );
    }
    if (record.generation === record.committedGeneration) return toVersion(record);
    await session.data.sync();
    if (record.state === 'uploaded' && record.intentId) {
      try {
        const version = await options.client.replayCommit(options.driveId, record.intentId);
        record.state = 'clean';
        record.baseVersionId = version.id;
        record.versionId = version.id;
        record.committedGeneration = record.generation;
        delete record.intentId;
        delete record.errorCode;
        delete record.allowTrashedCreate;
        // A durable commit supersedes the write acknowledgement: the
        // replayable intent is itself the recovery record now.
        delete record.unacknowledged;
        await persistRecord(scopePath, record);
        return { id: version.id, path: version.path };
      } catch (error) {
        const failure = attachRecovery(error, record, session.dataPath);
        if (apiErrorDetails(error).status === 409 && apiErrorDetails(error).code === 'conflict') {
          await persistRecord(scopePath, record);
        }
        throw failure;
      }
    }
    if (record.state === 'dirty' && record.intentId) {
      // These edits followed an upload whose commit reply never arrived. That
      // commit may have landed, so settle it first: otherwise its own version
      // looks like someone else's change and every later save conflicts.
      try {
        const version = await options.client.replayCommit(options.driveId, record.intentId);
        record.baseVersionId = version.id;
        record.versionId = version.id;
        delete record.allowTrashedCreate;
      } catch (error) {
        const { status, code, state } = apiErrorDetails(error);
        const conflict = status === 409 && code === 'conflict';
        // An expired intent never landed. A missing one may have: the server
        // forgets old intents, committed or not. An upload that names its base
        // version is still safe, but a create could bring back a file that was
        // deleted since, so its edits stay local.
        if (!(conflict && state === undefined) && !(status === 404 && record.baseVersionId)) {
          const failure =
            status === 404
              ? new MountWritebackConflictError(record.path, session.dataPath)
              : attachRecovery(error, record, session.dataPath);
          if (status === 404) {
            record.state = 'conflict';
            record.errorCode = 'ESTALE';
            delete record.conflictVersionId;
          }
          if (record.state === 'conflict') await persistRecord(scopePath, record);
          throw failure;
        }
      }
      delete record.intentId;
      await persistRecord(scopePath, record);
    }
    if (record.state === 'uploading') {
      record.state = 'dirty';
      delete record.intentId;
      await persistRecord(scopePath, record);
    }
    const plaintext = (async function* () {
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < record.size) {
        const length = Math.min(buffer.byteLength, record.size - offset);
        const result = await session.data.read(buffer, 0, length, offset);
        if (result.bytesRead === 0)
          throw new MountWritebackError('EIO', 'The local staging file was truncated.');
        offset += result.bytesRead;
        yield buffer.slice(0, result.bytesRead);
      }
    })();
    const putOptions: PutStreamOptions = {
      ...(record.baseVersionId === null
        ? { mode: 'create' as const }
        : { ifVersionId: record.baseVersionId }),
      ...(record.baseVersionId === null && record.allowTrashedCreate
        ? { allowTrashedCreate: true }
        : {}),
      ...(record.tags !== undefined ? { tags: [...record.tags] } : {}),
      ...(typeof record.description === 'string' ? { description: record.description } : {}),
      onIntent: async (intentId) => {
        record.state = 'uploading';
        record.intentId = intentId;
        await persistRecord(scopePath, record);
      },
      onUploadComplete: async (intentId) => {
        if (record.intentId !== intentId)
          throw new MountWritebackError('EIO', 'The upload intent changed.');
        record.state = 'uploaded';
        // The durable uploaded intent is replayable on recovery, so the
        // staged bytes no longer need the write acknowledgement.
        delete record.unacknowledged;
        await persistRecord(scopePath, record);
      },
    };
    try {
      const version = await options.client.putStream(
        options.driveId,
        record.path,
        plaintext,
        record.size,
        putOptions,
      );
      record.state = 'clean';
      record.baseVersionId = version.id;
      record.versionId = version.id;
      record.committedGeneration = record.generation;
      delete record.intentId;
      delete record.errorCode;
      delete record.allowTrashedCreate;
      delete record.unacknowledged;
      await persistRecord(scopePath, record);
      return { id: version.id, path: version.path };
    } catch (error) {
      const failure = attachRecovery(error, record, session.dataPath);
      if (apiErrorDetails(error).status === 409 && apiErrorDetails(error).code === 'conflict') {
        await persistRecord(scopePath, record);
      }
      throw failure;
    }
  };

  const releaseSession = async (
    session: ActiveSession,
    flush: boolean,
  ): Promise<{ recoveryPath?: string }> => {
    let recoveryPath: string | undefined;
    try {
      if (flush) await commitSession(session);
    } catch {
      recoveryPath = session.dataPath;
    }
    sessions.delete(session.record.id);
    const pending =
      session.record.pendingMutation !== undefined ||
      session.record.producerComplete === false ||
      session.record.state === 'conflict' ||
      session.record.state === 'uploading' ||
      session.record.state === 'uploaded' ||
      session.record.errorCode === 'MANUAL_RECOVERY' ||
      session.record.generation !== session.record.committedGeneration;
    try {
      if (!recoveryPath && !pending) await removeJournalFiles(session);
      else {
        await session.data.close().catch(() => undefined);
        session.closed = true;
      }
    } finally {
      // The path lock must be released even when journal cleanup fails, or
      // the file stays unopenable until process restart.
      await releasePathLock(session.lock);
    }
    return recoveryPath || pending ? { recoveryPath: session.dataPath } : {};
  };

  // Whether a no-flush close may leave the session's edits to automatic
  // recovery: the mount must confirm writes, and both the in-memory and the
  // on-disk record must show every applied mutation acknowledged, complete,
  // and not quarantined. Anything unproven fails closed to manual recovery.
  const durablyAcknowledged = async (session: ActiveSession): Promise<boolean> => {
    const publishable = (record: JournalRecord) =>
      record.unacknowledged !== true &&
      record.pendingMutation === undefined &&
      record.producerComplete !== false &&
      record.errorCode !== 'MANUAL_RECOVERY';
    if (!writeAcknowledgement || session.quarantineAttempted || !publishable(session.record)) {
      return false;
    }
    try {
      const durable = parseJournal(
        await readRegularFile(session.journalPath, JOURNAL_MAX_BYTES),
        scopeId,
        session.record.id,
      );
      return publishable(durable) && durable.generation === session.record.generation;
    } catch {
      return false;
    }
  };

  const guardExistingJournal = async (path: string): Promise<void> => {
    const entries = await readdir(scopePath, { withFileTypes: true });
    for (const entry of entries) {
      const match = /^([0-9a-f-]{36})\.json$/i.exec(entry.name);
      if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
      const id = match[1]!;
      let record: JournalRecord;
      try {
        record = parseJournal(
          await readRegularFile(recordPath(scopePath, id), JOURNAL_MAX_BYTES),
          scopeId,
          id,
        );
      } catch (error) {
        // Another file was closed after the folder was read.
        if (errno(error) === 'ENOENT') continue;
        throw new MountWritebackError(
          'EIO',
          'An unreadable writeback journal must be recovered before opening files.',
          {
            recoveryPath: recordPath(scopePath, id),
          },
        );
      }
      if (record.path !== path) continue;
      // A detached stage's bytes belong to a file whose name was removed;
      // the path is free, and its recovery copy is resolved by recover(). An
      // in-flight detach intent is treated the same way: the delete may have
      // landed before the marker did.
      if (record.detached === true || record.detachIntent === true) continue;
      const hasPendingData =
        record.pendingMutation !== undefined ||
        record.producerComplete === false ||
        record.state === 'dirty' ||
        record.state === 'uploading' ||
        record.state === 'uploaded' ||
        record.state === 'conflict' ||
        record.generation !== record.committedGeneration;
      // Any retained pending data fails closed: recoverable records must
      // be committed through recover() first, and MANUAL_RECOVERY records
      // are quarantined for manual recovery — in both cases the stage
      // bytes are the sole copy of uncommitted edits, so a same-path
      // reopen must not proceed until they are resolved. The marker alone
      // also fails closed: every path that could clear it is guarded by the
      // marker itself, so a quarantined record can never reach one.
      if (hasPendingData || record.errorCode === 'MANUAL_RECOVERY') {
        throw new MountWritebackError('EBUSY', `Recover local edits before opening this path.`, {
          path,
          recoveryPath: stagePath(scopePath, id),
          ...(record.conflictVersionId ? { currentVersionId: record.conflictVersionId } : {}),
        });
      }
      if (record.state === 'hydrating' || record.state === 'clean') {
        await unlinkOwnedRegular(stagePath(scopePath, id));
        await unlinkJournalRecord(scopePath, scopeId, id);
      }
    }
  };

  const writeback: MountWriteback = {
    scopeId,
    scopePath,
    async openWrite(
      path,
      baseVersionId,
      sizeHint,
      truncateOnOpen = false,
      allowTrashedCreate = false,
      incomplete = false,
    ) {
      checkRemotePath(path);
      if (baseVersionId !== null && (!baseVersionId || baseVersionId.length > 128)) {
        throw new MountWritebackError('EINVAL', 'The opened base version is invalid.');
      }
      if (sizeHint !== undefined) checkSize(sizeHint, 'Open size');
      if (allowTrashedCreate && baseVersionId !== null) {
        throw new MountWritebackError('EINVAL', 'Trashed recreation requires a create-only open.');
      }
      const pathHash = createHash('sha256').update(path).digest('hex');
      const lock = await acquirePathLock(lockDirectory, pathHash);
      try {
        await guardExistingJournal(path);
      } catch (error) {
        await releasePathLock(lock);
        throw error;
      }
      const id = randomUUID();
      const dataPath = stagePath(scopePath, id);
      const journalPath = recordPath(scopePath, id);
      let data: ActiveSession['data'] | undefined;
      try {
        data = await open(
          dataPath,
          constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        await data.chmod(0o600);
        const record: JournalRecord = {
          format: 1,
          scopeId,
          id,
          path,
          baseVersionId,
          ...(allowTrashedCreate ? { allowTrashedCreate: true } : {}),
          ...(incomplete ? { producerComplete: false } : {}),
          state: 'hydrating',
          size: 0,
          generation: 0,
          committedGeneration: -1,
        };
        await persistRecord(scopePath, record);
        const session: ActiveSession = {
          record,
          journalPath,
          dataPath,
          data,
          lock,
          queue: Promise.resolve(),
          closed: false,
        };
        await hydrate(session, sizeHint, truncateOnOpen);
        sessions.set(id, session);
        return { handleId: id, recoveryPath: dataPath, size: record.size };
      } catch (error) {
        const dataInfo = await data?.stat().catch(() => undefined);
        await data?.close().catch(() => undefined);
        await unlinkOwnedRegular(dataPath, dataInfo).catch(() => undefined);
        await unlinkJournalRecord(scopePath, scopeId, id).catch(() => undefined);
        await releasePathLock(lock);
        throw error;
      }
    },
    async write(handleId, offset, data) {
      const session = requireSession(handleId);
      checkSize(offset, 'Write offset');
      if (!(data instanceof Uint8Array) || data.byteLength > MOUNT_WRITE_MAX_BYTES) {
        throw new MountWritebackError('EINVAL', 'A write must contain at most 1 MiB.');
      }
      if (offset + data.byteLength > MOUNT_FILE_MAX_BYTES)
        throw new MountWritebackError('EFBIG', 'The local file is too large.');
      const copy = Buffer.from(data).toString('base64');
      await serialized(
        session,
        async () =>
          await mutate(session, { kind: 'write', offset, data: copy }, writeAcknowledgement),
      );
      return { bytesWritten: data.byteLength };
    },
    async truncate(handleId, size) {
      const session = requireSession(handleId);
      checkSize(size, 'Truncate size');
      await serialized(session, async () =>
        mutate(session, { kind: 'truncate', size }, writeAcknowledgement),
      );
      return { size };
    },
    async completeWrite(handleId) {
      const session = requireSession(handleId);
      await serialized(session, async () => {
        if (session.record.producerComplete === undefined) {
          throw new MountWritebackError(
            'EINVAL',
            'This write does not require producer completion.',
          );
        }
        if (session.record.producerComplete) return;
        if (session.record.errorCode === 'MANUAL_RECOVERY') {
          throw new MountWritebackError(
            'EINPROGRESS',
            'This staged copy was retained for manual recovery and will not be uploaded automatically.',
            { path: session.record.path, recoveryPath: session.dataPath },
          );
        }
        if (session.record.pendingMutation) await applyPendingMutation(session);
        const info = await session.data.stat();
        if (!info.isFile() || info.size < session.record.size) {
          throw new MountWritebackError(
            'EIO',
            'The staged copy does not contain its declared bytes.',
            { path: session.record.path, recoveryPath: session.dataPath },
          );
        }
        await session.data.sync();
        session.record.producerComplete = true;
        delete session.record.errorCode;
        await persistRecord(scopePath, session.record);
      });
    },
    async readStaged(handleId, offset, size) {
      const session = requireSession(handleId);
      checkSize(offset, 'Read offset');
      checkSize(size, 'Read size', MOUNT_READ_MAX_BYTES);
      return await serialized(session, async () => {
        const length = Math.min(size, Math.max(0, session.record.size - offset));
        const data = Buffer.alloc(length);
        let read = 0;
        while (read < length) {
          const result = await session.data.read(data, read, length - read, offset + read);
          if (result.bytesRead === 0) break;
          read += result.bytesRead;
        }
        return { data: data.subarray(0, read), eof: offset + read >= session.record.size };
      });
    },
    async flush(handleId) {
      const session = requireSession(handleId);
      try {
        return await serialized(session, async () => await commitSession(session));
      } catch (error) {
        if (error instanceof MountWritebackError && !error.recoveryPath) {
          throw new MountWritebackError(error.code, error.message, {
            path: session.record.path,
            recoveryPath: session.dataPath,
            ...(error.currentVersionId ? { currentVersionId: error.currentVersionId } : {}),
          });
        }
        throw error;
      }
    },
    async finalize(handleId) {
      const session = requireSession(handleId);
      return await serialized(session, async () => {
        let version: WritebackVersion | undefined;
        let failure: unknown;
        try {
          if (session.record.producerComplete === false) {
            session.record.producerComplete = true;
            await persistRecord(scopePath, session.record);
          }
          version = await commitSession(session);
        } catch (error) {
          failure = error;
          if (session.record.state !== 'uploaded' && session.record.state !== 'conflict') {
            session.record.producerComplete = false;
            session.record.errorCode = 'MANUAL_RECOVERY';
            await persistRecord(scopePath, session.record).catch(() => undefined);
          }
        }
        try {
          await releaseSession(session, false);
        } catch (error) {
          await session.data.close().catch(() => undefined);
          session.closed = true;
          sessions.delete(session.record.id);
          await releasePathLock(session.lock);
          if (!failure && !version) failure = error;
        }
        if (failure) throw failure;
        if (!version) throw new MountWritebackError('EIO', 'The Finder save did not complete.');
        return version;
      });
    },
    async release(handleId) {
      const session = requireSession(handleId);
      return await serialized(session, async () => await releaseSession(session, true));
    },
    async closeWithoutFlush(handleId, recovery = 'manual') {
      const session = requireSession(handleId);
      return await serialized(session, async () => {
        // POSIX discards the bytes of an unlinked file at its last close, but
        // only when the file is confirmed detached and the helper says this
        // is that normal last close. A handle retired after a failed kernel
        // reply (no disposition) keeps its recovery copy, as does one an
        // error already quarantined, and after a crash no close arrives —
        // recover() quarantines the detached record instead.
        if (
          recovery === 'detached' &&
          session.record.detached === true &&
          session.retainDetached !== true &&
          !session.quarantineAttempted &&
          session.record.errorCode !== 'MANUAL_RECOVERY'
        ) {
          await removeJournalFiles(session);
          sessions.delete(session.record.id);
          await releasePathLock(session.lock);
          return {};
        }
        const automatic = recovery === 'automatic' && (await durablyAcknowledged(session));
        // When the quarantine marker itself cannot be persisted the
        // session must stay live: releasing it would leave a journal that
        // recover() could auto-commit. The retained session keeps the data
        // handle, journal, and path lock so a retried close or recover()
        // can finish the quarantine; quarantineAttempted lets recover()
        // re-apply the marker to whatever the disk actually holds.
        let quarantinePersisted = automatic || !hasUncommittedEdits(session.record);
        try {
          if (!automatic && hasUncommittedEdits(session.record)) {
            session.quarantineAttempted = true;
            session.record.producerComplete = false;
            session.record.errorCode = 'MANUAL_RECOVERY';
            await persistRecord(scopePath, session.record);
            quarantinePersisted = true;
          }
          return await releaseSession(session, false);
        } catch (error) {
          if (quarantinePersisted) {
            await releaseSession(session, false).catch(() => undefined);
          }
          throw error;
        }
      });
    },
    async retainDetached(handleId) {
      const session = requireSession(handleId);
      return await serialized(session, async () => {
        // The program was told the unlink failed and then kept writing; a
        // later lookup confirmed the name is gone. Those bytes exist only
        // locally, so the detached close must quarantine them rather than
        // discard them. Nothing new is persisted: a crash leaves the
        // detached record, which recover() quarantines (see recover()).
        if (!hasUncommittedEdits(session.record)) return false;
        session.retainDetached = true;
        return true;
      });
    },
    async detachIntent(handleId) {
      const session = requireSession(handleId);
      return await serialized(session, async () => {
        if (session.record.detached || session.record.detachIntent) return false;
        const intent: JournalRecord = { ...session.record, detachIntent: true };
        // Fail closed: without a durable intent the unlink must not be sent,
        // because a crash after the server-side delete could republish these
        // bytes over a restored copy.
        await persistRecord(scopePath, intent);
        session.record = intent;
        return true;
      });
    },
    async cancelDetachIntent(handleId) {
      const session = requireSession(handleId);
      await serialized(session, async () => {
        if (!session.record.detachIntent) return;
        const cleared: JournalRecord = { ...session.record };
        delete cleared.detachIntent;
        // The file still exists and the edits were flushed by the failed
        // mutation, so keep serving it. If this persist fails the stale
        // intent merely quarantines the record later; bytes are not lost.
        await persistRecord(scopePath, cleared);
        session.record = cleared;
      });
    },
    async detach(handleId) {
      const session = requireSession(handleId);
      await serialized(session, async () => {
        if (session.record.detached) return;
        const detached: JournalRecord = { ...session.record, detached: true };
        try {
          await persistRecord(scopePath, detached);
        } catch {
          // The durable intent already protects the stage exactly like a
          // stored detached mark, so keep the session detached in memory and
          // keep serving its descriptor. Quarantining it here would fail
          // every later write through the still-open handle.
        } finally {
          session.record = detached;
          // The name is gone: the path is free for new files while the open
          // descriptor keeps writing to the stage.
          await releasePathLock(session.lock);
        }
      });
    },
    async resolveUnlinkVersion(handleId) {
      const session = sessions.get(handleId);
      if (!session || session.closed) return undefined;
      return await serialized(session, async () => {
        // An unreadable journal makes listStaged skip this session, so the
        // bridge must ask the session itself: its edits are flushed (or
        // proven clean) before the unlink pins their committed version.
        const version = await commitSession(session);
        return { versionId: version.id };
      });
    },
    async ackWrite(handleId) {
      const session = requireSession(handleId);
      await serialized(session, async () => {
        if (session.record.unacknowledged !== true) return;
        // Persist the cleared record before updating memory, matching the
        // commit-then-mutate discipline everywhere else: a failed persist
        // leaves the flag set so recovery stays conservative.
        const acknowledged: JournalRecord = { ...session.record };
        delete acknowledged.unacknowledged;
        await persistRecord(scopePath, acknowledged);
        session.record = acknowledged;
      });
    },
    async listStaged(folderPath) {
      const folder = folderPath ?? '/';
      if (folder !== '/') checkRemotePath(folder);
      const entries = await readdir(scopePath, { withFileTypes: true });
      const staged: MountWritebackStagedEntry[] = [];
      for (const entry of entries) {
        const match = /^([0-9a-f-]{36})\.json$/i.exec(entry.name);
        if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
        const id = match[1]!;
        let record: JournalRecord;
        try {
          record = parseJournal(
            await readRegularFile(recordPath(scopePath, id), JOURNAL_MAX_BYTES),
            scopeId,
            id,
          );
        } catch {
          // A corrupt journal cannot be mapped to a folder; skip it here and let
          // recover() report it instead of blocking every valid entry.
          continue;
        }
        const active = sessions.get(id);
        if (
          record.state === 'clean' ||
          record.state === 'hydrating' ||
          record.errorCode === 'MANUAL_RECOVERY' ||
          record.detached === true ||
          // An intent whose session is gone belongs to an unlink that may have
          // landed: it must not keep hiding a copy restored from trash. A live
          // session whose unlink failed is still shown so its edits stay
          // visible over the existing file.
          (record.detachIntent === true && !active) ||
          parentRemotePath(record.path) !== folder
        )
          continue;
        staged.push({
          path: record.path,
          size: record.size,
          ...(active ? { handleId: id } : {}),
          recoveryPath: stagePath(scopePath, id),
          state: record.state,
          ...(record.versionId ? { versionId: record.versionId } : {}),
        });
        if (staged.length > 1000)
          throw new MountWritebackError('E2BIG', 'Too many staged files to list at once.');
      }
      return staged.sort((left, right) => left.path.localeCompare(right.path));
    },
    async recover({ closedOnly = false } = {}) {
      const results: MountWritebackRecovery[] = [];
      const entries = await readdir(scopePath, { withFileTypes: true });
      for (const entry of entries) {
        const match = /^([0-9a-f-]{36})\.json$/i.exec(entry.name);
        if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
        const id = match[1]!;
        const path = recordPath(scopePath, id);
        let record: JournalRecord;
        try {
          record = parseJournal(await readRegularFile(path, JOURNAL_MAX_BYTES), scopeId, id);
        } catch (error) {
          // The file was saved and closed after the folder was read.
          if (errno(error) === 'ENOENT' && (closedOnly || !sessions.has(id))) continue;
          results.push({ path: '', state: 'pending', recoveryPath: path, errorCode: 'EIO' });
          continue;
        }
        const active = sessions.get(id);
        if (closedOnly && active) continue;
        let session = active;
        if (!session) {
          const pathHash = createHash('sha256').update(record.path).digest('hex');
          let lock: LockOwnership;
          try {
            lock = await acquirePathLock(lockDirectory, pathHash);
          } catch (error) {
            if (error instanceof MountWritebackError && error.code === 'EBUSY') {
              results.push({
                path: record.path,
                state: 'busy',
                recoveryPath: stagePath(scopePath, id),
                errorCode: 'EBUSY',
              });
              continue;
            }
            throw error;
          }
          try {
            record = parseJournal(await readRegularFile(path, JOURNAL_MAX_BYTES), scopeId, id);
          } catch (error) {
            await releasePathLock(lock);
            if (errno(error) === 'ENOENT') continue;
            results.push({ path: '', state: 'pending', recoveryPath: path, errorCode: 'EIO' });
            continue;
          }
          const currentLockPath = resolve(
            join(lockDirectory, `${createHash('sha256').update(record.path).digest('hex')}.sqlite`),
          );
          if (currentLockPath !== lock.key) {
            await releasePathLock(lock);
            results.push({
              path: record.path,
              state: 'pending',
              recoveryPath: stagePath(scopePath, id),
              errorCode: 'ESTALE',
            });
            continue;
          }
          // An interrupted hydration is disposable only when it carries no
          // pending data: a retained mutation or MANUAL_RECOVERY marker
          // means the stage bytes may be the sole copy of local edits.
          // Any other progress in the record means its state is damaged.
          const freshHydration =
            record.state === 'hydrating' &&
            record.size === 0 &&
            record.generation === 0 &&
            record.committedGeneration === -1 &&
            record.versionId === undefined &&
            record.intentId === undefined;
          if (
            freshHydration &&
            record.producerComplete !== false &&
            record.pendingMutation === undefined &&
            record.errorCode !== 'MANUAL_RECOVERY'
          ) {
            await unlinkOwnedRegular(stagePath(scopePath, id)).catch(() => undefined);
            await unlinkJournalRecord(scopePath, scopeId, id).catch(() => undefined);
            await releasePathLock(lock);
            continue;
          }
          const dataPath = stagePath(scopePath, id);
          let data: ActiveSession['data'] | undefined;
          try {
            const info = await lstat(dataPath);
            if (!info.isFile() || info.isSymbolicLink())
              throw new MountWritebackError('EIO', 'The staging file is unsafe.');
            // No crash leaves an unsaved record like this, so it is damaged:
            // trusting it would publish cut-off bytes or delete the only copy.
            if (
              record.pendingMutation === undefined &&
              ((record.state === 'hydrating' && !freshHydration) ||
                (['dirty', 'uploading', 'uploaded'].includes(record.state) &&
                  (info.size !== record.size || record.generation === record.committedGeneration)))
            )
              throw new MountWritebackError('EIO', 'The writeback journal is damaged.');
            data = await open(dataPath, constants.O_RDWR | constants.O_NOFOLLOW);
            await data.chmod(0o600);
            if (record.pendingMutation && record.errorCode !== 'MANUAL_RECOVERY') {
              session = {
                record,
                journalPath: path,
                dataPath,
                data,
                lock,
                queue: Promise.resolve(),
                closed: false,
              };
              await applyPendingMutation(session);
            }
            session ??= {
              record,
              journalPath: path,
              dataPath,
              data,
              lock,
              queue: Promise.resolve(),
              closed: false,
            };
          } catch (error) {
            // The session was never registered, so nothing else owns this
            // descriptor: close it on every recovery error path.
            await data?.close().catch(() => undefined);
            // Cleanup deletes the staged copy, then the record. A crash in
            // between leaves a record of saved or discarded bytes: finish it.
            if (
              !data &&
              errno(error) === 'ENOENT' &&
              record.pendingMutation === undefined &&
              record.errorCode !== 'MANUAL_RECOVERY' &&
              (record.detached === true ||
                (record.state === 'clean' && record.generation === record.committedGeneration))
            ) {
              await unlinkJournalRecord(scopePath, scopeId, id).catch(() => undefined);
              await releasePathLock(lock);
              continue;
            }
            await releasePathLock(lock);
            results.push({
              path: record.path,
              state: 'pending',
              recoveryPath: dataPath,
              errorCode: errno(error),
            });
            continue;
          }
        }
        if (active) {
          try {
            const current = await serialized(active, async () =>
              parseJournal(await readRegularFile(path, JOURNAL_MAX_BYTES), scopeId, id),
            );
            const currentLockPath = resolve(
              join(
                lockDirectory,
                `${createHash('sha256').update(current.path).digest('hex')}.sqlite`,
              ),
            );
            if (currentLockPath !== active.lock.key) {
              results.push({
                path: current.path,
                state: 'pending',
                recoveryPath: active.dataPath,
                errorCode: 'ESTALE',
              });
              continue;
            }
            if (active.quarantineAttempted) {
              // Teardown tried to quarantine this session but the marker
              // persist failed, so the journal on disk may still look
              // auto-publishable. Re-apply the marker to the record just
              // read — in memory always, on disk best-effort — before it
              // can reach commitSession.
              current.producerComplete = false;
              current.errorCode = 'MANUAL_RECOVERY';
              await persistRecord(scopePath, current).catch(() => undefined);
            }
            active.record = current;
            session = active;
          } catch {
            results.push({
              path: active.record.path,
              state: 'pending',
              recoveryPath: active.dataPath,
              errorCode: 'EIO',
            });
            continue;
          }
        }
        // A detached record's bytes belong to a file whose name was removed:
        // they must never be published back to that path. A live session
        // keeps serving its open descriptor and discards on close; a
        // recovered one is quarantined for manual recovery.
        if (session?.record.detached === true || session?.record.detachIntent === true) {
          if (!active) {
            session.quarantineAttempted = true;
            session.record.producerComplete = false;
            session.record.errorCode = 'MANUAL_RECOVERY';
            await persistRecord(scopePath, session.record).catch(() => undefined);
          }
          results.push({
            path: session.record.path,
            state: 'pending',
            recoveryPath: session.dataPath,
            errorCode: active ? 'EINPROGRESS' : 'EIO',
          });
          if (!active) await releaseSession(session, false);
          continue;
        }
        if (session?.record.producerComplete === false) {
          results.push({
            path: session.record.path,
            state: 'pending',
            recoveryPath: session.dataPath,
            errorCode: 'EINPROGRESS',
          });
          if (!active) await releaseSession(session, false);
          continue;
        }
        // A mutation the mount never confirmed reaching the kernel is
        // indistinguishable from one the caller saw fail: recovery must
        // not auto-publish it. The flag clears only on ackWrite or once a
        // commit intent is durable, so uncommitted unacknowledged bytes
        // stay pending for manual recovery.
        if (session?.record.unacknowledged === true && hasUncommittedEdits(session.record)) {
          results.push({
            path: session.record.path,
            state: 'pending',
            recoveryPath: session.dataPath,
            errorCode: 'EINPROGRESS',
          });
          if (!active) await releaseSession(session, false);
          continue;
        }
        try {
          const version = await serialized(session, async () => await commitSession(session!));
          results.push({
            path: record.path,
            state: 'committed',
            recoveryPath: session.dataPath,
            versionId: version.id,
          });
          if (!active) await releaseSession(session, false);
        } catch (error) {
          const details = apiErrorDetails(error);
          const failure = attachRecovery(error, session.record, session.dataPath);
          if (session.record.state === 'conflict')
            await persistRecord(scopePath, session.record).catch(() => undefined);
          results.push({
            path: session.record.path,
            state: session.record.state === 'conflict' ? 'conflict' : 'pending',
            recoveryPath: session.dataPath,
            ...(details.currentVersionId ? { currentVersionId: details.currentVersionId } : {}),
            errorCode: errno(failure),
          });
          if (!active) {
            sessions.set(session.record.id, session);
            await releaseSession(session, false);
          }
        }
      }
      return results;
    },
    async close() {
      const failures: string[] = [];
      for (const session of [...sessions.values()]) {
        // Teardown must never publish residual staged data; close each session
        // without flushing so uncommitted local bytes stay recoverable. A
        // session still holding uncommitted edits may carry bytes the mount
        // caller never saw acknowledged — a lost bridge response looks
        // identical to a completed write here — so it is quarantined as
        // manual recovery before release instead of letting recover()
        // auto-commit it later. Only edits the durable journal proves
        // acknowledged and complete stay eligible for automatic recovery.
        try {
          const result = await serialized(session, async () => {
            if (hasUncommittedEdits(session.record) && !(await durablyAcknowledged(session))) {
              session.quarantineAttempted = true;
              session.record.producerComplete = false;
              session.record.errorCode = 'MANUAL_RECOVERY';
              await persistRecord(scopePath, session.record);
            }
            return await releaseSession(session, false);
          });
          if (result.recoveryPath) failures.push(result.recoveryPath);
        } catch (error) {
          // A close that was already running finished this session.
          if (error instanceof MountWritebackError && error.code === 'EBADF') continue;
          failures.push(session.dataPath);
        }
      }
      if (failures.length) {
        throw new MountWritebackError(
          'EIO',
          `Uncommitted local edits remain at: ${failures.join(', ')}`,
        );
      }
    },
  };
  return writeback;
}
