import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { childEnvironment } from './mount-mac-install.js';
import type { MountCapabilities } from './mount.js';
import { mergeOfflinePaths, offlineRevision } from './offline.js';

// One Finder location for every drive (macOS): the Finder helper's `connect-drives` domain sees
// paths `/<driveId>/...`. This router strips the drive id and hands the request to that drive's
// own bridge (`createMountBridge`), which keeps enforcing its scopes and owns its journal.

/** `mtimeMs`: when the drive was created, shown as its folder's date. */
export type MountDrive = { id: string; name: string; mtimeMs?: number };

/** A per-drive request dispatcher, as returned by `createMountBridge`. */
export type DriveBridge = {
  request(input: unknown, signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
};

const DRIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLDER_NAME_MAX = 100;
const MOUNTED_LIST_MAX = 120;
const HANDLE_OPS = new Set([
  'write',
  'truncate',
  'readStaged',
  'finalizeWrite',
  'flushStatus',
  'release',
  'closeWrite',
  'completeWrite',
]);
const PATH_OPS = new Set([
  'stat',
  'list',
  'read',
  'openWrite',
  'mkdir',
  'rmdir',
  'unlink',
  'rename',
  'restore',
]);

/**
 * A drive name as a Finder folder name: no `/`, `:` or `\\` (the Finder extension rejects a
 * backslash), no control characters, not hidden, at most 100 characters and 255 UTF-8 bytes.
 */
export function sanitizeDriveFolderName(name: string) {
  const cleaned = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[/:\\]/gu, '-')
    .replace(/^[.\s]+/u, '')
    .trimEnd();
  return fitFolderName(cleaned);
}

function fitFolderName(base: string, suffix = '') {
  // Suffixes are ASCII. Keep them intact and truncate only at code point boundaries.
  const byteLimit = 255 - suffix.length;
  let result = '';
  let bytes = 0;
  let remaining = FOLDER_NAME_MAX - suffix.length;
  for (const character of base) {
    bytes += Buffer.byteLength(character);
    if (bytes > byteLimit || remaining-- === 0) break;
    result += character;
  }
  return result.trimEnd() + suffix;
}

/** APFS compares names case-insensitively after normalization: `Straße` equals `STRASSE`. */
function apfsKey(name: string) {
  return name.normalize('NFD').toUpperCase().toLowerCase().normalize('NFD');
}

/**
 * Folder names for drives. A name already chosen for a drive is kept while it still fits that
 * drive's current name, so folders do not move around; a collision (case-insensitive, as on
 * APFS) or an empty name gets ` (<first 4 of the id>)`.
 */
export function assignDriveFolderNames(
  drives: MountDrive[],
  previous: Record<string, string> = {},
): Record<string, string> {
  const suffixed = (drive: MountDrive, suffix: string) =>
    fitFolderName(sanitizeDriveFolderName(drive.name) || 'Drive', ` (${suffix})`);
  const candidates = (drive: MountDrive) => [
    sanitizeDriveFolderName(drive.name),
    ...[4, 8, 36].map((length) => suffixed(drive, drive.id.slice(0, length))),
  ];
  // Used only when other drives are literally named like every candidate above.
  const numbered = (drive: MountDrive, n: string | number) => suffixed(drive, `${drive.id} ${n}`);
  const taken = new Set<string>();
  const result: Record<string, string> = {};
  const claim = (drive: MountDrive, name: string) => {
    taken.add(apfsKey(name));
    result[drive.id] = name;
  };
  const sorted = [...drives].sort((left, right) => left.id.localeCompare(right.id));
  for (const drive of sorted) {
    const kept = previous[drive.id];
    if (
      kept !== undefined &&
      (candidates(drive).includes(kept) ||
        kept === numbered(drive, / (\d{1,9})\)$/u.exec(kept)?.[1] ?? '')) &&
      kept !== '' &&
      !taken.has(apfsKey(kept))
    )
      claim(drive, kept);
  }
  for (const drive of sorted) {
    if (result[drive.id] !== undefined) continue;
    let name = candidates(drive).find((name) => name && !taken.has(apfsKey(name)));
    for (let n = 2; name === undefined; n += 1)
      if (!taken.has(apfsKey(numbered(drive, n)))) name = numbered(drive, n);
    claim(drive, name);
  }
  return result;
}

/** Saved folder names by drive id; empty when the file is missing or unreadable. */
export async function readDriveFolderNames(path: string): Promise<Record<string, string>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] =>
          DRIVE_ID.test(entry[0]) && typeof entry[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

export async function writeDriveFolderNames(path: string, names: Record<string, string>) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.mount-drive-names.${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(names)}\n`, 'utf8');
    await handle.close();
    await rename(temporary, path);
  } finally {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true });
  }
}

/** `Mounted 3 drives at ~/AgentDrive: free-pi Claude Code, Notes, Backups.` (names capped). */
export function formatMountedLine(names: string[], shown: string) {
  const count = `${names.length} ${names.length === 1 ? 'drive' : 'drives'}`;
  if (!names.length) return `Mounted ${count} at ${shown}.`;
  let list = '';
  let listed = 0;
  for (const name of names) {
    const next = listed ? `${list}, ${name}` : name;
    if (listed && next.length > MOUNTED_LIST_MAX) break;
    list = next;
    listed += 1;
  }
  const more = names.length - listed;
  return `Mounted ${count} at ${shown}: ${list}${more ? `, and ${more} more` : ''}.`;
}

function failure(id: unknown, errno: string) {
  return { id, ok: false, errno };
}

/**
 * Routes Finder helper requests for `/<driveId>/...` to each drive's bridge. The root lists one
 * folder per drive; the drive list is refetched when the root is listed or `drives()` is called
 * and the cached list is older than `refreshMs`. A drive that disappears is hidden; its bridge
 * (with its key and caches) is closed once it has no open write handle, so uploads in flight
 * finish first. No bridge, and so no journal recovery, starts before `activate()`.
 */
export function createDriveRouter(options: {
  /** The drives to show, already named for Finder. */
  loadDrives(): Promise<MountDrive[]>;
  openBridge(driveId: string, capabilities: MountCapabilities): Promise<DriveBridge>;
  /** The drives' capabilities without Finder's Trash (the API key's scopes apply to every drive). */
  capabilities: MountCapabilities;
  /** One drive's capabilities, e.g. with Trash on where its server supports it; default `capabilities`. */
  driveCapabilities?(driveId: string): Promise<MountCapabilities>;
  refreshMs?: number;
  now?: () => number;
  onChange?(drives: MountDrive[]): void;
  /** The API rejected the key (401/403): every drive is hidden. */
  onRevoked?(error: unknown): void;
  /** A hidden drive's bridge was closed; its key can be forgotten. */
  onDropped?(driveId: string): void;
  /** One drive's offline folders (`agent-drive offline`), re-read on each request. */
  offlinePaths?(driveId: string): Promise<string[]>;
}) {
  const refreshMs = options.refreshMs ?? 30_000;
  const now = options.now ?? Date.now;
  const bridges = new Map<string, Promise<DriveBridge>>();
  /** Bridges of hidden drives that are still closing; a drive reopens only after its old one. */
  const closing = new Map<string, Promise<void>>();
  const driveCapabilities = new Map<string, Promise<MountCapabilities>>();
  /** Router trash page tokens: opaque to the helper, never a drive's own cursor. */
  const trashPages = new Map<string, { driveIds: string[]; index: number; cursor?: string }>();
  /** Open write handles per drive; a hidden drive is closed only once it has none. */
  const handles = new Map<string, Set<string>>();
  let drives: MountDrive[] = [];
  let loadedAt: number | undefined;
  let loading: Promise<MountDrive[]> | undefined;
  let active = false;
  let revoked = false;
  /** Folder dates fall back to the mount's start, never 0 (Finder would show 1970). */
  const startedAt = Date.now();

  const capabilitiesFor = (driveId: string) => {
    let capabilities = driveCapabilities.get(driveId);
    if (!capabilities) {
      const probed = options.driveCapabilities?.(driveId) ?? Promise.resolve(options.capabilities);
      capabilities = probed;
      driveCapabilities.set(driveId, probed);
      probed.catch(() => {
        if (driveCapabilities.get(driveId) === probed) driveCapabilities.delete(driveId);
      });
    }
    return capabilities;
  };

  const bridgeFor = (driveId: string) => {
    let bridge = bridges.get(driveId);
    if (!bridge) {
      const opening = (closing.get(driveId) ?? Promise.resolve())
        .then(() => capabilitiesFor(driveId))
        .then((capabilities) => options.openBridge(driveId, capabilities));
      bridge = opening;
      bridges.set(driveId, opening);
      opening.catch(() => {
        if (bridges.get(driveId) === opening) bridges.delete(driveId);
      });
    }
    return bridge;
  };

  /** Closes the bridges of hidden drives that have no open write handle. */
  const dropHidden = () => {
    for (const driveId of [...bridges.keys()]) {
      if (drives.some((drive) => drive.id === driveId) || handles.get(driveId)?.size) continue;
      const bridge = bridges.get(driveId)!;
      bridges.delete(driveId);
      handles.delete(driveId);
      driveCapabilities.delete(driveId);
      const closed = bridge
        .then((opened) => opened.close())
        .catch(() => undefined)
        .then(async () => {
          // A load in progress may be about to show the drive again, with its key just read.
          await loading?.catch(() => undefined);
          if (closing.get(driveId) === closed) closing.delete(driveId);
          if (!drives.some((drive) => drive.id === driveId)) options.onDropped?.(driveId);
        });
      closing.set(driveId, closed);
    }
  };

  const refresh = async (force = false) => {
    if (!force && loadedAt !== undefined && now() - loadedAt < refreshMs) return drives;
    loading ??= (async () => {
      try {
        const next = (await options.loadDrives()).filter((drive) => DRIVE_ID.test(drive.id));
        const changed =
          loadedAt !== undefined &&
          JSON.stringify(next.map((drive) => [drive.id, drive.name])) !==
            JSON.stringify(drives.map((drive) => [drive.id, drive.name]));
        drives = next;
        revoked = false;
        loadedAt = now();
        if (active) {
          // Open each drive at once so its startup recovery of unfinished uploads runs now.
          for (const drive of next) void bridgeFor(drive.id).catch(() => undefined);
          dropHidden();
        }
        if (changed) options.onChange?.(drives);
        return drives;
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        if (status === 401 || status === 403) {
          // A revoked key hides every drive; a network error keeps the last list.
          const hadDrives = drives.length > 0;
          drives = [];
          loadedAt = now();
          if (active) dropHidden();
          if (!revoked) options.onRevoked?.(error);
          revoked = true;
          if (hadDrives) options.onChange?.(drives);
          return drives;
        }
        if (loadedAt === undefined) throw error;
        loadedAt = now();
        return drives;
      } finally {
        loading = undefined;
      }
    })();
    return await loading;
  };

  const folder = (drive: MountDrive) => ({
    name: drive.name,
    kind: 'directory',
    size: 0,
    mtimeMs: drive.mtimeMs !== undefined && drive.mtimeMs > 0 ? drive.mtimeMs : startedAt,
    driveId: drive.id,
  });

  /** `/<driveId>/rest` -> the drive and `/rest`; any character may follow the drive id. */
  const split = (path: string) => {
    if (!path.startsWith('/')) return undefined;
    const slash = path.indexOf('/', 1);
    const driveId = slash < 0 ? path.slice(1) : path.slice(1, slash);
    const drive = drives.find((candidate) => candidate.id === driveId);
    return drive ? { drive, path: slash < 0 ? '/' : path.slice(slash) } : undefined;
  };

  const trackHandle = (
    driveId: string,
    bridge: Promise<DriveBridge>,
    op: unknown,
    handleId: string,
    result: unknown,
  ) => {
    // The drive was hidden and this bridge closed meanwhile; its handles are gone with it.
    if (bridges.get(driveId) !== bridge) return;
    const ok = (result as { ok?: unknown } | undefined)?.ok === true;
    const open = handles.get(driveId) ?? new Set<string>();
    if (op === 'openWrite' && ok) open.add(handleId);
    // A finished flush retires the handle; closeWrite and release retire it either way.
    if ((op === 'finalizeWrite' && ok) || op === 'closeWrite' || op === 'release')
      open.delete(handleId);
    handles.set(driveId, open);
    if (!open.size && active && !drives.some((drive) => drive.id === driveId)) dropHidden();
  };

  /**
   * The mounted drives' offline paths as `/<driveId>/...`, merged within the extension's budget.
   * If the config cannot be read, the last list is kept.
   */
  let lastOffline: string[] = [];
  const offlinePaths = async (current: MountDrive[]) => {
    const read = options.offlinePaths!;
    try {
      const lists = await Promise.all(
        current.map(async (drive) => [drive.id, await read(drive.id)] as const),
      );
      lastOffline = mergeOfflinePaths(lists);
    } catch {
      // Keep lastOffline: a busy config must not unpin anything.
    }
    return lastOffline;
  };

  async function request(input: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('', 'EINVAL');
    const rpc = input as Record<string, unknown>;
    const { id, op } = rpc;
    if (op === 'offline') {
      if (!options.offlinePaths) return failure(id, 'ENOSYS');
      return { id, ok: true, offlinePaths: await offlinePaths(await refresh()) };
    }
    if (op === 'capabilities') {
      const current = await refresh();
      // Only a digest: the list itself comes from the optional `offline` call.
      const offline = options.offlinePaths
        ? { offlineRevision: offlineRevision(await offlinePaths(current)) }
        : {};
      const perDrive = await Promise.all(current.map((drive) => capabilitiesFor(drive.id)));
      // One shared capability object plus the ids keeps the reply small for many drives; the
      // drives whose server cannot restore a pinned version keep Trash off.
      const withTrash = perDrive.find((capabilities) => capabilities.trash === true);
      const shared = withTrash ?? options.capabilities;
      return {
        id,
        ok: true,
        capabilities: {
          readOnly: true,
          write: false,
          delete: false,
          trash: withTrash !== undefined,
          writePaths: [],
          maxReadBytes: options.capabilities.maxReadBytes,
          maxWriteBytes: options.capabilities.maxWriteBytes,
          ops: shared.ops,
          driveIds: current.map((drive) => drive.id),
          driveCapabilities: shared,
          trashOffDriveIds: withTrash
            ? current.filter((_, index) => perDrive[index]!.trash !== true).map((drive) => drive.id)
            : [],
          ...offline,
        },
      };
    }
    if (op === 'trash') return await trashPage(id, rpc.cursor, signal);
    if (typeof op === 'string' && HANDLE_OPS.has(op)) {
      const handleId = typeof rpc.handleId === 'string' ? rpc.handleId : '';
      const dot = handleId.indexOf('.');
      const driveId = dot > 0 ? handleId.slice(0, dot) : '';
      const inner = dot > 0 ? handleId.slice(dot + 1) : '';
      // Handles stay valid for a drive that has just been hidden, until they are closed.
      const bridge = DRIVE_ID.test(driveId) && inner ? bridges.get(driveId) : undefined;
      if (!bridge) return failure(id, 'EBADF');
      const result = await (await bridge).request({ ...rpc, handleId: inner }, signal);
      trackHandle(driveId, bridge, op, inner, result);
      return prefixResult(result, driveId);
    }
    if (typeof op !== 'string' || !PATH_OPS.has(op) || typeof rpc.path !== 'string')
      return failure(id, 'EINVAL');
    if (rpc.path === '/') {
      if (op === 'list') {
        const current = await refresh();
        return { id, ok: true, entries: current.map(folder), nextCursor: null };
      }
      if (op === 'stat')
        return {
          id,
          ok: true,
          entry: { name: 'Agent Drive', kind: 'directory', size: 0, mtimeMs: startedAt },
        };
      return failure(id, 'EROFS');
    }
    if (!drives.length) await refresh();
    const target = split(rpc.path);
    if (!target) {
      // Nothing can be created next to the drive folders.
      const atRoot = rpc.path.indexOf('/', 1) < 0 && !['stat', 'list', 'read'].includes(op);
      return failure(id, atRoot ? 'EROFS' : 'ENOENT');
    }
    if (target.path === '/' && op === 'stat') return { id, ok: true, entry: folder(target.drive) };
    if (target.path === '/' && op !== 'list') return failure(id, 'EROFS');
    let destinationPath: string | undefined;
    if (op === 'rename') {
      const destination =
        typeof rpc.destinationPath === 'string' ? split(rpc.destinationPath) : undefined;
      if (!destination || destination.path === '/') return failure(id, 'EROFS');
      if (destination.drive.id !== target.drive.id) return failure(id, 'EXDEV');
      destinationPath = destination.path;
    }
    const bridge = bridgeFor(target.drive.id);
    const result = await (
      await bridge
    ).request(
      { ...rpc, path: target.path, ...(destinationPath ? { destinationPath } : {}) },
      signal,
    );
    const handleId = (result as { handleId?: unknown } | undefined)?.handleId;
    if (op === 'openWrite' && typeof handleId === 'string')
      trackHandle(target.drive.id, bridge, op, handleId, result);
    return prefixResult(result, target.drive.id);
  }

  /**
   * Finder's Trash across drives: one drive's page at a time, entries prefixed with
   * `/<driveId>`. Page tokens are the router's own random ids, so the helper never sees a
   * drive's cursor (which could hint at entries outside the key's write paths).
   */
  async function trashPage(id: unknown, cursor: unknown, signal?: AbortSignal) {
    let state: { driveIds: string[]; index: number; cursor?: string } | undefined;
    if (cursor === undefined) {
      const current = await refresh();
      const perDrive = await Promise.all(current.map((drive) => capabilitiesFor(drive.id)));
      state = {
        driveIds: current.filter((_, index) => perDrive[index]!.trash === true).map((d) => d.id),
        index: 0,
      };
    } else {
      state = typeof cursor === 'string' ? trashPages.get(cursor) : undefined;
      if (!state) return failure(id, 'ESTALE');
    }
    const entries: unknown[] = [];
    let next: { driveIds: string[]; index: number; cursor?: string } | undefined;
    const driveId = state.driveIds[state.index];
    if (driveId !== undefined && drives.some((drive) => drive.id === driveId)) {
      const bridge = await bridgeFor(driveId);
      const result = (await bridge.request(
        { id, op: 'trash', ...(state.cursor ? { cursor: state.cursor } : {}) },
        signal,
      )) as { ok?: unknown; entries?: unknown; nextCursor?: unknown };
      if (result?.ok !== true) return result;
      for (const entry of Array.isArray(result.entries) ? result.entries : []) {
        const path = (entry as { path?: unknown }).path;
        if (typeof path === 'string' && path.startsWith('/'))
          entries.push({ ...(entry as object), path: `/${driveId}${path}` });
      }
      if (typeof result.nextCursor === 'string') next = { ...state, cursor: result.nextCursor };
    }
    if (!next && state.index + 1 < state.driveIds.length)
      next = { driveIds: state.driveIds, index: state.index + 1 };
    let nextCursor: string | null = null;
    if (next) {
      nextCursor = randomUUID();
      trashPages.set(nextCursor, next);
      // ponytail: oldest-first eviction; an evicted token reads as an expired page.
      while (trashPages.size > 256) trashPages.delete(trashPages.keys().next().value!);
    }
    return { id, ok: true, entries, nextCursor };
  }

  /** Puts the drive back on paths and handle ids in a drive bridge's reply. */
  function prefixResult(result: unknown, driveId: string) {
    if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true)
      return result;
    const value = { ...(result as Record<string, unknown>) };
    if (typeof value.handleId === 'string') value.handleId = `${driveId}.${value.handleId}`;
    for (const key of ['entry', 'version'] as const) {
      const nested = value[key] as Record<string, unknown> | undefined;
      if (nested && typeof nested.path === 'string' && nested.path.startsWith('/'))
        value[key] = {
          ...nested,
          path: nested.path === '/' ? `/${driveId}` : `/${driveId}${nested.path}`,
        };
    }
    return value;
  }

  return {
    request,
    /** The current drives, refreshed when the cached list is older than `refreshMs`. */
    drives: () => refresh(),
    /** Call once the Finder helper accepted the mount: opens every drive's bridge. */
    activate() {
      active = true;
      for (const drive of drives) void bridgeFor(drive.id).catch(() => undefined);
    },
    async close() {
      const open = [...bridges.values()];
      bridges.clear();
      const results = await Promise.allSettled(
        open.map(async (bridge) => await (await bridge).close()),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
    },
  };
}

type DriveLister = {
  whoami(): Promise<{ driveIds: string[] | null }>;
  listDrives(
    limit?: number,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<{
    items: Array<{ id: string; name: string; created_at?: string }>;
    nextCursor?: string | null;
  }>;
};

/**
 * The drives to show: those with a usable key on this Mac (`driveIds`) that the API key may
 * read, named by their console names. Chosen folder names are saved at `namesPath`.
 */
export async function loadMountDrives(options: {
  client: DriveLister;
  driveIds(): Promise<string[]>;
  namesPath: string;
  /** An identity the caller just fetched; otherwise the key's drive scope is fetched again. */
  identity?: { driveIds: string[] | null };
}): Promise<MountDrive[]> {
  const [ids, identity] = await Promise.all([
    options.driveIds(),
    options.identity ?? options.client.whoami(),
  ]);
  const allowed = identity.driveIds?.map((id) => id.toLowerCase());
  const visible = ids.filter((id) => !allowed || allowed.includes(id));
  const names = new Map<string, string>();
  const createdAt = new Map<string, number>();
  try {
    // ponytail: at most 10 pages of 100 drives; page further if accounts outgrow it.
    const signal = AbortSignal.timeout(5_000);
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await options.client.listDrives(100, cursor, signal);
      for (const drive of result.items) {
        names.set(drive.id.toLowerCase(), drive.name);
        const created = drive.created_at ? Date.parse(drive.created_at) : NaN;
        if (Number.isFinite(created) && created > 0) createdAt.set(drive.id.toLowerCase(), created);
      }
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
  } catch {
    // A key that cannot list drives still mounts; folders keep their saved names.
  }
  const previous = await readDriveFolderNames(options.namesPath);
  const folders = assignDriveFolderNames(
    visible.map((id) => ({ id, name: names.get(id) ?? previous[id] ?? '' })),
    previous,
  );
  if (visible.some((id) => previous[id] !== folders[id]))
    await writeDriveFolderNames(options.namesPath, { ...previous, ...folders }).catch(
      () => undefined,
    );
  return visible
    .map((id) => ({
      id,
      name: folders[id]!,
      ...(createdAt.has(id) ? { mtimeMs: createdAt.get(id)! } : {}),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Which drives still have uploads waiting in a writeback journal. Journal folders are named by a
 * hash of the API origin, the drive and the API credential, so a folder made under another
 * credential (a rotated key, another account, a drive whose key was removed) cannot be tied to
 * a drive. Any such folder that holds a journal file, or any folder that cannot be read, sets
 * `keepAll`, and then no old location is removed. Fails closed.
 */
export async function pendingWriteback(
  journalRoot: string,
  scopeFor: (driveId: string) => string,
  driveIds: Iterable<string>,
): Promise<{ pendingDriveIds: string[]; keepAll: boolean }> {
  const known = new Map<string, string>();
  for (const id of driveIds) known.set(scopeFor(id), id);
  const pending = new Set<string>();
  let keepAll = false;
  let entries: Dirent[];
  try {
    entries = await readdir(journalRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { pendingDriveIds: [], keepAll: false };
    return { pendingDriveIds: [], keepAll: true };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      // A link or anything else where a journal folder belongs is not understood: keep all.
      if (entry.isSymbolicLink()) keepAll = true;
      continue;
    }
    const driveId = known.get(entry.name);
    let hasJournal: boolean;
    try {
      const files = await readdir(join(journalRoot, entry.name));
      hasJournal = files.some((name) => /^[0-9a-f-]{36}\.(json|data)$/iu.test(name));
    } catch {
      hasJournal = true;
    }
    if (!hasJournal) continue;
    if (driveId) pending.add(driveId);
    else keepAll = true;
  }
  return { pendingDriveIds: [...pending], keepAll };
}

export type TidyReport = {
  removed: number;
  failed: number;
  /** Locations an older mount was using at removal time; kept. */
  busy: number;
  preservedPaths: string[];
  keptForPendingUploads: string[];
  /** The helper stopped answering; what it reported so far is still here. */
  incomplete: boolean;
};

/**
 * Removes the older per-drive Finder locations (`Agent Drive <id>`) through the Finder helper's
 * `tidy` command. Locations of `pendingDriveIds` (or all of them with `keepAll`) are kept. The
 * helper reports each removal as it happens, so a preserved-data location is never lost even if
 * a later removal stalls. Returns undefined when the installed Agent Drive.app is too old to
 * tidy. `agent-drive doctor` can call this too.
 */
export async function tidyLegacyFinderLocations(options: {
  helper: string;
  pendingDriveIds: string[];
  keepAll?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Longest wait for the helper's next line (each removal is one line). */
  idleTimeoutMs?: number;
}): Promise<TidyReport | undefined> {
  const report: TidyReport = {
    removed: 0,
    failed: 0,
    busy: 0,
    preservedPaths: [],
    keptForPendingUploads: [],
    incomplete: false,
  };
  const child = spawn(options.helper, ['tidy'], {
    env: options.env ?? childEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });
  let pending = '';
  let stderr = '';
  let done = false;
  const idleMs = options.idleTimeoutMs ?? 120_000;
  let timer: NodeJS.Timeout | undefined;
  const result = new Promise<number | null>((resolveExit, reject) => {
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        report.incomplete = true;
        child.kill('SIGKILL');
      }, idleMs);
      timer.unref();
    };
    arm();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      arm();
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        let event: { event?: unknown; driveId?: unknown; preservedPath?: unknown };
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.event === 'removed') {
          report.removed += 1;
          if (typeof event.preservedPath === 'string')
            report.preservedPaths.push(event.preservedPath);
        } else if (event.event === 'failed') report.failed += 1;
        else if (event.event === 'busy') report.busy += 1;
        else if (event.event === 'kept' && typeof event.driveId === 'string')
          report.keptForPendingUploads.push(event.driveId);
        else if (event.event === 'done') done = true;
      }
      if (pending.length > 64 * 1024) pending = '';
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      resolveExit(exitCode);
    });
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(
    `${JSON.stringify({ pendingDriveIds: options.pendingDriveIds, keepAll: options.keepAll === true })}\n`,
  );
  const code = await result;
  if (code !== 0 && stderr.includes('unsupported-command [bootstrap:1]')) return undefined;
  if (!done) report.incomplete = true;
  return report;
}

/** One sentence per outcome, for the terminal. */
export function describeTidyReport(report: TidyReport, names: Map<string, string> = new Map()) {
  const lines: string[] = [];
  if (report.removed)
    lines.push(
      `Tidied up ${report.removed} old Agent Drive ${report.removed === 1 ? 'location' : 'locations'}.`,
    );
  for (const path of report.preservedPaths)
    lines.push(`macOS kept changes from an old location that had not synced yet in ${path}.`);
  if (report.keptForPendingUploads.length)
    lines.push(
      `Kept the old location for ${report.keptForPendingUploads
        .map((id) => names.get(id) ?? id)
        .join(', ')} until its pending uploads finish; run \`agent-drive mount\` again later.`,
    );
  if (report.incomplete)
    lines.push(
      'Tidying old Agent Drive locations stopped before it finished; run `agent-drive mount` again to finish.',
    );
  return lines;
}
