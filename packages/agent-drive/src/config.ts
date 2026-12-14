import { chmod, link, lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { hostname, homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { decodeDriveKey } from './crypto.js';
import { loadConfig } from './credentials.js';

export type AgentDriveConfig = {
  apiUrl?: string;
  apiKey?: string;
  driveKeys?: Record<string, string>;
  /** Origin each drive key was saved for; keys with none are assigned the saved apiUrl's origin when read, unless driveKeyOriginsComplete marks the record authoritative. */
  driveKeyOrigins?: Record<string, string>;
  /**
   * Written by writeConfig alongside driveKeyOrigins: the origins map accounts for every
   * drive key, so a missing entry is a deliberate "unbound" state — never back-filled by
   * the readConfig migration. Absent in files written before origins covered every key.
   */
  driveKeyOriginsComplete?: boolean;
  /** Where each stored drive key came from; absent in configs written before sources were tracked. */
  driveKeySources?: Record<string, DriveKeySource>;
  /** Where each drive key was last backed up (§9). */
  keyBackup?: Record<string, KeyBackup>;
  /** Account public key SHA-256 fingerprint pinned per API origin (key substitution defence). */
  accountKeyPins?: Record<string, string>;
  /** Set by `credentials export`, consumed by `credentials confirm`. Holds a hash, never the key. */
  pendingExport?: PendingExport | null;
  /** Drive paths kept downloaded in Finder (`agent-drive offline`), by API origin, then drive id. */
  offlinePaths?: Record<string, Record<string, string[]>>;
};

export type PendingExport = { apiKeyHash: string; driveIds: string[] };

export type KeyBackup = { at: string; method: 'file' | 'stdout' | 'env' };

/**
 * 'generated' was made on this machine; 'recovery-file', 'bundle' and 'grant' arrived from
 * elsewhere, so a copy already exists off this machine and no backup record is required.
 */
export type DriveKeySource = 'generated' | 'recovery-file' | 'bundle' | 'grant';

export const DEFAULT_API_URL = 'https://agentdrive.xyz/api';

export async function resolveLoginApiUrl(flag: string | undefined) {
  return flag || process.env.AGENT_DRIVE_API_URL || (await readConfig()).apiUrl || DEFAULT_API_URL;
}

/** The --drive flag, else the only drive key saved for this API origin, else an error naming the choices. */
export function resolveDriveId(flag: string | undefined, config: AgentDriveConfig, apiUrl: string) {
  // Drive ids are case-insensitive UUIDs; an explicit flag is normalized so every downstream
  // lookup and record write sees the canonical spelling.
  if (flag) return canonicalDriveId(flag);
  const origin = originOf(apiUrl);
  const ids = Object.keys(config.driveKeys ?? {}).filter(
    (id) => driveRecordEntry(config.driveKeyOrigins, id) === origin,
  );
  if (ids.length === 1) return ids[0]!;
  throw new Error(
    `A --drive ID is required. ${ids.length ? `Configured drives for this API: ${ids.join(', ')}.` : 'No drive key is configured for this API.'}`,
  );
}

export function configPath() {
  return process.env.AGENT_DRIVE_CONFIG ?? join(homedir(), '.config', 'agent-drive', 'config.json');
}

export async function readConfig(): Promise<AgentDriveConfig> {
  let serialized: string;
  try {
    serialized = await readFile(configPath(), 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw new Error('Unable to read Agent Drive configuration.', { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error('Agent Drive configuration is malformed; refusing to overwrite it.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Agent Drive configuration is malformed; refusing to overwrite it.');
  }
  const record = value as Record<string, unknown>;
  if (
    (record.apiUrl !== undefined && typeof record.apiUrl !== 'string') ||
    (record.apiKey !== undefined && typeof record.apiKey !== 'string') ||
    (record.driveKeys !== undefined &&
      (!record.driveKeys ||
        typeof record.driveKeys !== 'object' ||
        Array.isArray(record.driveKeys) ||
        Object.values(record.driveKeys).some((key) => typeof key !== 'string'))) ||
    (record.driveKeyOrigins !== undefined &&
      (!record.driveKeyOrigins ||
        typeof record.driveKeyOrigins !== 'object' ||
        Array.isArray(record.driveKeyOrigins) ||
        Object.values(record.driveKeyOrigins).some((origin) => typeof origin !== 'string'))) ||
    (record.driveKeyOriginsComplete !== undefined &&
      typeof record.driveKeyOriginsComplete !== 'boolean') ||
    (record.driveKeySources !== undefined &&
      (!record.driveKeySources ||
        typeof record.driveKeySources !== 'object' ||
        Array.isArray(record.driveKeySources) ||
        Object.values(record.driveKeySources).some((source) => typeof source !== 'string'))) ||
    (record.keyBackup !== undefined &&
      (!record.keyBackup ||
        typeof record.keyBackup !== 'object' ||
        Array.isArray(record.keyBackup))) ||
    (record.accountKeyPins !== undefined &&
      (!record.accountKeyPins ||
        typeof record.accountKeyPins !== 'object' ||
        Array.isArray(record.accountKeyPins) ||
        Object.values(record.accountKeyPins).some((pin) => typeof pin !== 'string'))) ||
    (record.pendingExport != null &&
      (typeof record.pendingExport !== 'object' ||
        typeof (record.pendingExport as PendingExport).apiKeyHash !== 'string' ||
        !Array.isArray((record.pendingExport as PendingExport).driveIds)))
  ) {
    throw new Error('Agent Drive configuration is malformed; refusing to overwrite it.');
  }
  // One-time migration: a key saved before origins were recorded belongs to the saved apiUrl's
  // origin. It is persisted by the next writeConfig, which merges what readConfig returns.
  // The migration applies only while the origins record is not authoritative: files written
  // before origins were tracked at all (field absent) and partial records written before
  // every key had an entry both bind missing keys to the saved apiUrl — the API the whole
  // config belongs to. Once writeConfig marks the record complete, a missing entry is an
  // explicit "unbound" state: a later apiUrl — e.g. one an imported credentials bundle just
  // saved — must never back-fill an origin the key was never proven to belong to.
  // Even without the marker, a missing entry is deliberate when the key carries recorded
  // provenance: driveKeySources is written by the same origins-aware flows that bind keys,
  // so a sourced key without an origin was left unbound on purpose, while a sourceless key
  // predates tracking and keeps the legacy apiUrl binding. Lookups go through
  // driveRecordEntry so an origin or source recorded under another spelling of the same
  // drive id still counts — and conflicting case variants fail closed.
  const legacyOrigin = typeof record.apiUrl === 'string' ? originOf(record.apiUrl) : undefined;
  const keys = (record.driveKeys ?? {}) as Record<string, string>;
  const origins = { ...(record.driveKeyOrigins as Record<string, string> | undefined) };
  const sources = (record.driveKeySources ?? {}) as Record<string, DriveKeySource>;
  if (legacyOrigin && record.driveKeyOriginsComplete !== true)
    for (const id of Object.keys(keys))
      if (
        driveRecordEntry(origins, id) === undefined &&
        driveRecordEntry(sources, id) === undefined
      )
        origins[id] = legacyOrigin;
  return {
    ...(typeof record.apiUrl === 'string' ? { apiUrl: record.apiUrl } : {}),
    ...(typeof record.apiKey === 'string' ? { apiKey: record.apiKey } : {}),
    ...(record.driveKeys !== undefined
      ? { driveKeys: { ...(record.driveKeys as Record<string, string>) } }
      : {}),
    ...(Object.keys(origins).length || record.driveKeyOrigins !== undefined
      ? { driveKeyOrigins: origins }
      : {}),
    ...(record.driveKeyOriginsComplete === true ? { driveKeyOriginsComplete: true } : {}),
    ...(record.driveKeySources !== undefined
      ? { driveKeySources: { ...(record.driveKeySources as Record<string, DriveKeySource>) } }
      : {}),
    // Backup records are reconciled on read too, so read-path lookups (check, whoami, unbackedUp)
    // never trip driveRecordEntry's strict case-variant rule on metadata the next write merges.
    ...(record.keyBackup !== undefined
      ? { keyBackup: canonicalizeKeyBackupRecord(record.keyBackup as Record<string, KeyBackup>) }
      : {}),
    ...(record.accountKeyPins !== undefined
      ? { accountKeyPins: { ...(record.accountKeyPins as Record<string, string>) } }
      : {}),
    ...(record.pendingExport != null
      ? { pendingExport: record.pendingExport as PendingExport }
      : {}),
    ...(record.offlinePaths !== undefined
      ? { offlinePaths: sanitizeOfflinePaths(record.offlinePaths) }
      : {}),
  };
}

/** Offline folders per drive; the Finder extension stores and diffs this list. */
export const MAX_OFFLINE_PATHS = 64;
/**
 * The Finder extension's canonical path limit (ItemPath.isCanonical, 1024 bytes) less the
 * `/<driveId>` prefix (37 bytes) of the one-location domain.
 */
export const MAX_OFFLINE_PATH_BYTES = 1024 - 37;
/** Serialized list budget, well under the Finder bridge's 64,000-byte response limit. */
export const MAX_OFFLINE_LIST_BYTES = 32 * 1024;

/** An absolute drive path in the canonical form the Finder extension compares against. */
export function normalizeOfflinePath(input: string) {
  if (!input.startsWith('/'))
    throw new Error('Offline paths are drive paths that start with /, for example /Projects.');
  if (input.includes('\u0000')) throw new Error('Offline paths must not contain NUL bytes.');
  // The extension never matches a path with a backslash (ItemPath.isCanonical).
  if (input.includes('\\')) throw new Error('Offline paths must not contain backslashes.');
  if (input.split('/').includes('..')) throw new Error('Offline paths must not contain "..".');
  const normalized = posix.normalize(input).replace(/(?<=.)\/+$/u, '');
  if (Buffer.byteLength(normalized) > MAX_OFFLINE_PATH_BYTES)
    throw new Error('Offline path is too long.');
  return normalized;
}

export function isValidOfflineList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_OFFLINE_PATHS) return false;
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_OFFLINE_LIST_BYTES) return false;
  return value.every((path) => {
    if (typeof path !== 'string') return false;
    try {
      return normalizeOfflinePath(path) === path;
    } catch {
      return false;
    }
  });
}

let warnedInvalidOffline = false;

/**
 * A hand-edited offline list must never stop a command or a mount: invalid origins, drives
 * or lists are dropped (with one warning per process) and the next write leaves them out.
 */
function sanitizeOfflinePaths(value: unknown): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  let dropped = !isPlainRecord(value);
  for (const [origin, drives] of Object.entries(isPlainRecord(value) ? value : {})) {
    if (!isPlainRecord(drives)) {
      dropped = true;
      continue;
    }
    for (const [driveId, paths] of Object.entries(drives)) {
      if (isValidOfflineList(paths)) (out[origin] ??= {})[driveId] = [...paths];
      else dropped = true;
    }
  }
  if (dropped && !warnedInvalidOffline) {
    warnedInvalidOffline = true;
    process.stderr.write(
      'Ignoring invalid offline folder entries in the Agent Drive config; run `agent-drive offline add` to add them again.\n',
    );
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function originOf(url: string) {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export type WriteConfigOptions = {
  /**
   * Runs on the freshly-read config while the write lock is held, before merging.
   * Throw to abort the write without changing the file.
   */
  guard?: (current: AgentDriveConfig) => void;
};

// Drive-id-keyed records are canonicalized to lowercase before merging: drive ids are
// case-insensitive UUIDs, and persisting two spellings of one id would collide on the next
// read (exact-match lookups such as resolveDriveKey would also miss). Only UUID-shaped keys
// are treated as drive ids — anything else passes through untouched. A case collision
// carrying different values inside one record fails closed; across the saved config and the
// incoming write the incoming value wins.
const DRIVE_ID_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function canonicalizeDriveRecord<T>(record: Record<string, T>): Record<string, T>;
export function canonicalizeDriveRecord<T>(
  record: Record<string, T> | undefined,
): Record<string, T> | undefined;
export function canonicalizeDriveRecord<T>(record: Record<string, T> | undefined) {
  if (record === undefined) return undefined;
  const out: Record<string, T> = {};
  for (const [id, value] of Object.entries(record)) {
    const key = DRIVE_ID_KEY.test(id) ? id.toLowerCase() : id;
    if (Object.hasOwn(out, key)) {
      const existing = out[key];
      const same =
        typeof existing === 'object' &&
        existing !== null &&
        typeof value === 'object' &&
        value !== null
          ? JSON.stringify(existing) === JSON.stringify(value)
          : existing === value;
      if (!same) throw new Error('Saved config contains case variants of the same drive id.');
      continue;
    }
    out[key] = value;
  }
  return out;
}

const KEY_BACKUP_METHODS = new Set(['file', 'stdout', 'env']);

// A backup record is only meaningful when it carries a parseable timestamp and a known
// backup method; anything else is corrupt metadata. This is THE validity rule: readConfig and
// writeConfig drop invalid records, and check uses it for keys made on this machine.
export function isValidKeyBackup(value: unknown): value is KeyBackup {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { at, method } = value as { at?: unknown; method?: unknown };
  return (
    typeof at === 'string' &&
    !Number.isNaN(Date.parse(at)) &&
    typeof method === 'string' &&
    KEY_BACKUP_METHODS.has(method)
  );
}

// JSON with object keys sorted, so ordering never depends on the field order a hand-edited
// file happened to write its records in.
function stableJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, nested) =>
      nested !== null && typeof nested === 'object' && !Array.isArray(nested)
        ? Object.fromEntries(
            Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          )
        : nested,
    ) ?? 'null'
  );
}

// Orders VALID backup records best-first: a newer timestamp outranks an older one, and an
// exact tie resolves to the lexicographically smallest stable serialization — the survivor
// never depends on the order the spellings were written in.
function compareKeyBackups(a: KeyBackup, b: KeyBackup): number {
  const aTime = Date.parse(a.at);
  const bTime = Date.parse(b.at);
  if (aTime !== bTime) return bTime - aTime;
  const aJson = stableJson(a);
  const bJson = stableJson(b);
  return aJson < bJson ? -1 : aJson > bJson ? 1 : 0;
}

// keyBackup is reconcilable metadata, not identity: case-variant spellings of one drive id
// can legitimately carry different {at, method} records written by different releases, so
// the strict same-value collision rule does not apply — the newest valid record wins under
// the canonical lowercase id. Invalid records are dropped, and a drive whose every record is
// invalid has no backup record at all: corrupt metadata must never read as "backed up".
function canonicalizeKeyBackupRecord(record: Record<string, unknown>) {
  const groups = new Map<string, KeyBackup[]>();
  for (const [id, value] of Object.entries(record)) {
    if (!isValidKeyBackup(value)) continue;
    const key = DRIVE_ID_KEY.test(id) ? id.toLowerCase() : id;
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  const out: Record<string, KeyBackup> = {};
  for (const [key, values] of groups) out[key] = [...values].sort(compareKeyBackups)[0]!;
  return out;
}

export function canonicalizeDriveRecords(config: AgentDriveConfig): AgentDriveConfig {
  const out: AgentDriveConfig = { ...config };
  if (config.driveKeys !== undefined) out.driveKeys = canonicalizeDriveRecord(config.driveKeys);
  if (config.driveKeyOrigins !== undefined)
    out.driveKeyOrigins = canonicalizeDriveRecord(config.driveKeyOrigins);
  if (config.driveKeySources !== undefined)
    out.driveKeySources = canonicalizeDriveRecord(config.driveKeySources);
  if (config.keyBackup !== undefined) out.keyBackup = canonicalizeKeyBackupRecord(config.keyBackup);
  return out;
}

/** Canonical lowercase form of a UUID-shaped drive id; anything else passes through. */
export function canonicalDriveId(id: string) {
  return DRIVE_ID_KEY.test(id) ? id.toLowerCase() : id;
}

/**
 * Case-insensitive lookup in a drive-id-keyed config record. Records written before
 * canonicalization may still carry another spelling of the same UUID, and callers may pass a
 * --drive id in any case, so EVERY stored spelling of the id must agree before a value is
 * returned — an exact match does not exempt the other spellings from the conflict check.
 * Two stored spellings whose values differ fail closed — which is authoritative is
 * unknowable. Non-UUID keys match exactly only.
 */
export function driveRecordEntry<T>(
  record: Record<string, T> | undefined,
  id: string,
): T | undefined {
  if (record === undefined) return undefined;
  if (!DRIVE_ID_KEY.test(id)) return Object.hasOwn(record, id) ? record[id] : undefined;
  const lower = id.toLowerCase();
  let found: T | undefined;
  let matched = false;
  for (const [key, value] of Object.entries(record)) {
    // A case-variant of a UUID-shaped id is itself UUID-shaped, so case-insensitive
    // equality is the whole match — no shape check on the stored key is needed.
    if (key.toLowerCase() !== lower) continue;
    if (matched) {
      const same =
        typeof found === 'object' && found !== null && typeof value === 'object' && value !== null
          ? JSON.stringify(found) === JSON.stringify(value)
          : found === value;
      if (!same) throw new Error('Saved config contains case variants of the same drive id.');
    }
    found = value;
    matched = true;
  }
  return matched ? found : undefined;
}

export function writeConfig(config: AgentDriveConfig, options?: WriteConfigOptions) {
  const path = resolve(configPath());
  return withConfigWriteLock(`${path}.lock.sqlite`, () =>
    writeConfigUnlocked(config, path, options),
  );
}

async function writeConfigUnlocked(
  config: AgentDriveConfig,
  path: string,
  options?: WriteConfigOptions,
) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockDbPath = `${path}.lock.sqlite`;
  const lockPath = `${path}.lock`;
  const timeoutAt = Date.now() + 10_000;
  const database = await openConfigLockDatabase(lockDbPath);
  let databaseInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    databaseInfo = await lstat(lockDbPath);
    if (!databaseInfo.isFile())
      throw new Error(`Configuration lock database must be a regular file: ${lockDbPath}`);
  } catch (error) {
    database.close();
    throw error;
  }
  let databaseLocked = false;
  let lockOwned = false;
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let temporaryCreated = false;
  let backupsCleared = false;
  try {
    await acquireConfigLockDatabase(database, timeoutAt, lockDbPath);
    databaseLocked = true;
    await acquireConfigFileLock(lockPath, lockDbPath, databaseInfo, timeoutAt);
    lockOwned = true;

    const current = await readConfig();
    options?.guard?.(current);
    // Canonicalize drive-id-keyed records under the same lock, before merging, so a saved
    // uppercase id and an incoming lowercase id become one entry rather than two.
    const savedRecords = canonicalizeDriveRecords(current);
    const incomingRecords = canonicalizeDriveRecords(config);
    // A new API key makes an exported bundle's API key stale, but a drive key that did not
    // change is still backed up there. Only records of drive keys that changed are dropped;
    // backupsCleared tells the caller to mention the stale API key in that bundle.
    const keyChanged = config.apiKey !== undefined && config.apiKey !== current.apiKey;
    backupsCleared = keyChanged && Object.keys(savedRecords.keyBackup ?? {}).length > 0;
    const mergedDriveKeys = { ...savedRecords.driveKeys, ...incomingRecords.driveKeys };
    const previousBackup = keyChanged
      ? Object.fromEntries(
          Object.entries(savedRecords.keyBackup ?? {}).filter(
            ([id]) => savedRecords.driveKeys?.[id] === mergedDriveKeys[id],
          ),
        )
      : savedRecords.keyBackup;
    const merged: AgentDriveConfig = {
      ...savedRecords,
      ...Object.fromEntries(
        Object.entries(incomingRecords).filter(([, value]) => value !== undefined),
      ),
      ...(savedRecords.driveKeys || incomingRecords.driveKeys
        ? { driveKeys: mergedDriveKeys }
        : {}),
      // The origins field is emitted whenever drive keys are tracked — even when every key
      // is deliberately unbound ({}) — so the file records that origins-aware writes have
      // run. driveKeyOriginsComplete marks the merged map authoritative: readConfig's
      // legacy migration only fills missing entries while the record is NOT complete, so
      // persisting the marker is what keeps an unbound key unbound across a later apiUrl
      // change. (The merge input is already migrated by readConfig, so the persisted map
      // genuinely accounts for every key.)
      ...(savedRecords.driveKeys ||
      incomingRecords.driveKeys ||
      savedRecords.driveKeyOrigins ||
      incomingRecords.driveKeyOrigins
        ? {
            driveKeyOrigins: {
              ...savedRecords.driveKeyOrigins,
              // An imported origin is only meaningful paired with an imported key for the
              // same drive: an origin entry without its key would silently rebind the SAVED
              // key to a different API origin. Unpaired entries are dropped so the prior
              // binding is retained (fail closed).
              ...Object.fromEntries(
                Object.entries(incomingRecords.driveKeyOrigins ?? {}).filter(
                  ([id]) => incomingRecords.driveKeys?.[id] !== undefined,
                ),
              ),
            },
            driveKeyOriginsComplete: true,
          }
        : {}),
      ...(savedRecords.driveKeySources || incomingRecords.driveKeySources
        ? {
            driveKeySources: {
              ...savedRecords.driveKeySources,
              ...incomingRecords.driveKeySources,
            },
          }
        : {}),
      ...(Object.keys(previousBackup ?? {}).length || incomingRecords.keyBackup
        ? { keyBackup: { ...previousBackup, ...incomingRecords.keyBackup } }
        : {}),
    };
    // A key overwritten without a new source must not inherit the previous value's provenance.
    for (const [id, key] of Object.entries(incomingRecords.driveKeys ?? {}))
      if (
        key !== savedRecords.driveKeys?.[id] &&
        incomingRecords.driveKeySources?.[id] === undefined
      )
        delete merged.driveKeySources?.[id];
    if (keyChanged && !config.keyBackup && !Object.keys(previousBackup ?? {}).length)
      delete merged.keyBackup;
    if (merged.pendingExport === null) delete merged.pendingExport;
    const handle = await open(temporary, 'wx', 0o600);
    temporaryCreated = true;
    try {
      await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(merged, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    await chmod(path, 0o600);
  } finally {
    try {
      if (temporaryCreated) await rm(temporary, { force: true });
    } finally {
      try {
        if (lockOwned) await releaseConfigFileLock(lockPath, databaseInfo);
      } finally {
        try {
          if (databaseLocked && database.isTransaction) database.exec('ROLLBACK');
        } finally {
          database.close();
        }
      }
    }
  }
  return { backupsCleared };
}

// POSIX record locks are process-associated. Closing any descriptor for this inode can release
// another SQLite connection's live lock, so same-process writers must not open/close descriptors
// for one lock database while another writer is using its SQLite transaction.
const sqliteWriteTails = new Map<string, Promise<void>>();

async function withConfigWriteLock<T>(
  path: string,
  write: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const key = resolve(path);
  const previous = sqliteWriteTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveTail) => {
    release = resolveTail;
  });
  sqliteWriteTails.set(key, current);
  try {
    if (signal) {
      await new Promise<void>((resolveWait, rejectWait) => {
        if (signal.aborted) {
          rejectWait(signal.reason ?? new Error('The lock wait was aborted.'));
          return;
        }
        const onAbort = () => {
          signal.removeEventListener('abort', onAbort);
          rejectWait(signal.reason ?? new Error('The lock wait was aborted.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
        previous.then(
          () => {
            signal.removeEventListener('abort', onAbort);
            resolveWait();
          },
          (error: unknown) => {
            signal.removeEventListener('abort', onAbort);
            rejectWait(error);
          },
        );
      });
    } else {
      await previous;
    }
  } catch (error) {
    // Keep later same-process contenders queued behind the current writer even when this
    // waiter is interrupted before its turn.
    const releaseAbortedWaiter = () => {
      release();
      if (sqliteWriteTails.get(key) === current) sqliteWriteTails.delete(key);
    };
    void previous.then(releaseAbortedWaiter, releaseAbortedWaiter);
    throw error;
  }
  try {
    if (signal?.aborted) throw signal.reason ?? new Error('The lock wait was aborted.');
    return await write();
  } finally {
    release();
    if (sqliteWriteTails.get(key) === current) sqliteWriteTails.delete(key);
  }
}

/**
 * Hold an owner-private SQLite transaction while performing work for one local target.
 * With `legacyLockPath`, the same compatibility marker protocol as the config writer is
 * applied: after BEGIN IMMEDIATE a hard link to the database is placed at the legacy path,
 * so pre-SQLite clients using a directory lock there cannot enter the section concurrently,
 * and a stale marker is retired only when it is provably a link to this database.
 */
export async function withSqliteFileLock<T>(
  path: string,
  work: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    owner?: string;
    timeoutMs?: number;
    legacyLockPath?: string;
  } = {},
): Promise<T> {
  const owner = options.owner ?? 'configuration';
  const lockPath = resolve(path);
  return withConfigWriteLock(
    lockPath,
    async () => {
      const database = await openConfigLockDatabase(lockPath, owner);
      let lockOwned = false;
      let databaseInfo: Awaited<ReturnType<typeof lstat>> | undefined;
      try {
        const deadline = Date.now() + (options.timeoutMs ?? 10_000);
        await acquireConfigLockDatabase(database, deadline, lockPath, owner, options.signal);
        if (options.legacyLockPath !== undefined) {
          databaseInfo = await lstat(lockPath);
          if (!databaseInfo.isFile()) {
            throw new Error(`Configuration lock database must be a regular file: ${lockPath}`);
          }
          await acquireConfigFileLock(
            options.legacyLockPath,
            lockPath,
            databaseInfo,
            deadline,
            owner,
          );
          lockOwned = true;
        }
        return await work();
      } finally {
        try {
          if (lockOwned && databaseInfo)
            await releaseConfigFileLock(options.legacyLockPath!, databaseInfo, owner);
        } finally {
          try {
            if (database.isTransaction) database.exec('ROLLBACK');
          } finally {
            database.close();
          }
        }
      }
    },
    options.signal,
  );
}

function isSafeConfigLockMode(mode: number) {
  if ((mode & 0o200) === 0) return false;
  // Node exposes only owner read/write semantics on Windows; the other POSIX bits do not
  // describe Windows ACLs. Do not change an existing file's ACL or mode when accepting it.
  return process.platform === 'win32' || (mode & 0o077) === 0;
}

let sqliteImport: Promise<typeof import('node:sqlite')> | undefined;

async function openConfigLockDatabase(path: string, owner = 'configuration') {
  const lockName = `${owner} lock database`;
  const displayLockName = owner === 'configuration' ? 'Configuration lock database' : lockName;
  let handle;
  let created = false;
  try {
    handle = await open(path, 'wx', 0o600);
    created = true;
  } catch (error) {
    if (!isCode(error, 'EEXIST')) throw error;
    const existing = await lstat(path).catch((statError: unknown) => {
      throw new Error(`Unable to inspect ${lockName} at ${path}.`, {
        cause: statError,
      });
    });
    if (!existing.isFile()) throw new Error(`${displayLockName} must be a regular file: ${path}`);
    if (!isSafeConfigLockMode(existing.mode))
      throw new Error(`${displayLockName} has unsafe permissions: ${path}`);
    handle = await open(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  }
  try {
    if (created) await handle.chmod(0o600);
    const opened = await handle.stat();
    const current = await lstat(path);
    if (
      !opened.isFile() ||
      !current.isFile() ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino
    )
      throw new Error(`${displayLockName} changed while opening: ${path}`);
  } finally {
    await handle.close();
  }
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`${displayLockName} must be a regular file: ${path}`);
  } catch (error) {
    throw new Error(`Unable to access ${lockName} at ${path}.`, { cause: error });
  }
  const { DatabaseSync } = await getSqlite();
  try {
    return new DatabaseSync(path);
  } catch (error) {
    throw new Error(`Unable to open ${lockName} at ${path}.`, { cause: error });
  }
}

function getSqlite() {
  return (sqliteImport ??= import('node:sqlite'));
}

async function acquireConfigLockDatabase(
  database: import('node:sqlite').DatabaseSync,
  timeoutAt: number,
  path: string,
  owner = 'configuration',
  signal?: AbortSignal,
) {
  const lockName = `${owner} lock database`;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new Error('The lock wait was aborted.');
    try {
      database.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (!isSqliteBusy(error))
        throw new Error(`Unable to acquire ${lockName} at ${path}.`, {
          cause: error,
        });
      if (Date.now() >= timeoutAt) throw new Error(`Timed out waiting for ${lockName} at ${path}.`);
      await delayWithAbort(50, signal);
    }
  }
}

function delayWithAbort(delayMs: number, signal?: AbortSignal) {
  if (!signal) return new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delayMs));
  return new Promise<void>((resolveDelay, rejectDelay) => {
    if (signal.aborted) {
      rejectDelay(signal.reason ?? new Error('The lock wait was aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveDelay();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      rejectDelay(signal.reason ?? new Error('The lock wait was aborted.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function acquireConfigFileLock(
  lockPath: string,
  lockDbPath: string,
  databaseInfo: Awaited<ReturnType<typeof lstat>>,
  timeoutAt: number,
  owner = 'configuration',
) {
  while (true) {
    try {
      await link(lockDbPath, lockPath);
      return;
    } catch (error) {
      if (!isCode(error, 'EEXIST'))
        throw new Error(`Unable to acquire ${owner} lock at ${lockPath}.`, { cause: error });
    }

    const info = await lstat(lockPath).catch((error: unknown) => {
      if (isCode(error, 'ENOENT')) return undefined;
      throw new Error(`Unable to inspect ${owner} lock at ${lockPath}.`, { cause: error });
    });
    if (info?.isFile()) {
      if (info.dev === databaseInfo.dev && info.ino === databaseInfo.ino) {
        // This marker is a hard link to the lock database. Only a writer holding the SQLite
        // transaction can remove it; older clients can only create a directory at this path.
        await unlink(lockPath).catch((error: unknown) => {
          if (!isCode(error, 'ENOENT')) throw error;
        });
        continue;
      }
      throw new Error(`${owner} lock path is occupied by an unrelated file: ${lockPath}`);
    }
    if (info && !info.isDirectory())
      throw new Error(`${owner} lock path is not a regular file or legacy directory: ${lockPath}`);
    if (Date.now() >= timeoutAt) {
      const legacy = info?.isDirectory()
        ? ` The lock is a legacy directory; confirm no Agent Drive command is running, then remove ${lockPath} manually.`
        : '';
      throw new Error(`Timed out waiting for ${owner} lock at ${lockPath}.${legacy}`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
}

async function releaseConfigFileLock(
  lockPath: string,
  databaseInfo: Awaited<ReturnType<typeof lstat>>,
  owner = 'configuration',
) {
  const info = await lstat(lockPath).catch((error: unknown) => {
    if (isCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!info || !info.isFile() || info.dev !== databaseInfo.dev || info.ino !== databaseInfo.ino)
    return;
  await unlink(lockPath).catch((error: unknown) => {
    if (!isCode(error, 'ENOENT'))
      throw new Error(`Unable to release ${owner} lock at ${lockPath}.`, { cause: error });
  });
}

function isSqliteBusy(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'errcode' in error &&
    (error.errcode === 5 || error.errcode === 6)
  );
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export function machineName() {
  return process.env.AGENT_DRIVE_MACHINE ?? hostname();
}

/** A saved key is trusted for an origin only if it was saved for it and decodes to 32 bytes. */
export function keysForOrigin(config: AgentDriveConfig, origin: string) {
  return Object.fromEntries(
    Object.entries(config.driveKeys ?? {}).filter(
      ([id, key]) =>
        driveRecordEntry(config.driveKeyOrigins, id) === origin && isValidDriveKey(key),
    ),
  );
}

export function isValidDriveKey(key: string) {
  try {
    decodeDriveKey(key);
    return true;
  } catch {
    return false;
  }
}

export function driveKeyEnvironmentName(driveId: string) {
  return `AGENT_DRIVE_KEY_${driveId.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`;
}

export async function resolveConnection(apiUrlFlag?: string) {
  const saved = await loadConfig(apiUrlFlag);
  const apiUrl = apiUrlFlag || process.env.AGENT_DRIVE_API_URL || saved.apiUrl || DEFAULT_API_URL;
  const apiKey = process.env.AGENT_DRIVE_API_KEY || saved.apiKey;
  if (!apiUrl || !apiKey) {
    throw new Error(
      'API configuration is missing. Run `agent-drive login` or set AGENT_DRIVE_API_URL and AGENT_DRIVE_API_KEY.',
    );
  }
  return { apiUrl, apiKey, config: saved };
}

export async function resolveDriveKey(
  driveId: string,
  apiUrl: string,
  keyFile?: string,
  config?: AgentDriveConfig,
) {
  const fromDriveEnvironment = process.env[driveKeyEnvironmentName(driveId)];
  if (fromDriveEnvironment) return fromDriveEnvironment.trim();
  if (process.env.AGENT_DRIVE_KEY) return process.env.AGENT_DRIVE_KEY.trim();
  if (keyFile) return (await readFile(keyFile, 'utf8')).trim();
  // A saved drive key goes only to the origin it was recorded for; explicit env and
  // --key-file keys keep their precedence at any origin.
  const origin = originOf(apiUrl);
  if (origin === undefined) return undefined;
  const saved = config ?? {};
  const key = driveRecordEntry(saved.driveKeys, driveId);
  return key !== undefined &&
    driveRecordEntry(saved.driveKeyOrigins, driveId) === origin &&
    isValidDriveKey(key)
    ? key
    : undefined;
}
