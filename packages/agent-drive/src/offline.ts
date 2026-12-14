import { createHash } from 'node:crypto';
import {
  canonicalDriveId,
  MAX_OFFLINE_LIST_BYTES,
  MAX_OFFLINE_PATHS,
  normalizeOfflinePath,
  originOf,
  readConfig,
  writeConfig,
  type AgentDriveConfig,
} from './config.js';

export { MAX_OFFLINE_PATHS, normalizeOfflinePath };

function originKey(apiUrl: string) {
  const origin = originOf(apiUrl);
  if (!origin) throw new Error(`Invalid API URL: ${apiUrl}`);
  return origin;
}

export function offlinePathsFor(config: AgentDriveConfig, apiUrl: string, driveId: string) {
  return config.offlinePaths?.[originKey(apiUrl)]?.[canonicalDriveId(driveId)] ?? [];
}

/** Adds (keep) or removes one path under the config write lock; the list stays sorted. */
export async function changeOfflinePath(
  apiUrl: string,
  driveId: string,
  path: string,
  keep: boolean,
) {
  const origin = originKey(apiUrl);
  const id = canonicalDriveId(driveId);
  const normalized = normalizeOfflinePath(path);
  let result = { changed: false, paths: [] as string[] };
  const update: AgentDriveConfig = {};
  // The guard runs on the freshly read config while the lock is held, before writeConfig reads
  // `update`, so the new list is computed from the current file and no concurrent change is lost.
  await writeConfig(update, {
    guard: (current) => {
      const all = structuredClone(current.offlinePaths ?? {});
      const before = all[origin]?.[id] ?? [];
      const present = before.includes(normalized);
      const paths = keep
        ? [...new Set([...before, normalized])].sort()
        : before.filter((entry) => entry !== normalized);
      if (keep && !present) {
        if (paths.length > MAX_OFFLINE_PATHS)
          throw new Error(`A drive can have at most ${MAX_OFFLINE_PATHS} offline folders.`);
        if (Buffer.byteLength(JSON.stringify(paths)) > MAX_OFFLINE_LIST_BYTES)
          throw new Error(
            'The offline folders of a drive are limited to 32 KiB of paths; remove one first.',
          );
        // One Finder location serves every drive of this API: the merged list has a budget too.
        const merged = Object.entries({ ...all[origin], [id]: paths }).flatMap(([drive, list]) =>
          list.map((entry) => prefixedPath(drive, entry)),
        );
        if (
          merged.length > MAX_MERGED_OFFLINE_PATHS ||
          Buffer.byteLength(JSON.stringify(merged)) > MAX_MERGED_OFFLINE_BYTES
        )
          throw new Error(
            `The offline folders of all drives are limited to ${MAX_MERGED_OFFLINE_PATHS} paths and 48 KiB; remove one first.`,
          );
      }
      result = { changed: keep !== present, paths };
      if (paths.length) (all[origin] ??= {})[id] = paths;
      else if (all[origin]) {
        delete all[origin][id];
        if (!Object.keys(all[origin]).length) delete all[origin];
      }
      update.offlinePaths = all;
    },
  });
  return result;
}

/** All drives in one Finder location: the extension's limit on the merged `offline` reply. */
export const MAX_MERGED_OFFLINE_PATHS = 256;
export const MAX_MERGED_OFFLINE_BYTES = 48 * 1024;

/** A drive path as the one-location Finder domain sees it: `/<driveId><path>`. */
export function prefixedPath(driveId: string, path: string) {
  return `/${canonicalDriveId(driveId)}${path === '/' ? '' : path}`;
}

/**
 * The mounted drives' lists merged and prefixed, in drive order. A hand-edited config can exceed
 * the merged budget (each drive is checked on its own when read), so the rest is left out.
 */
export function mergeOfflinePaths(lists: ReadonlyArray<readonly [string, readonly string[]]>) {
  const merged: string[] = [];
  let bytes = 2;
  for (const [driveId, paths] of lists)
    for (const path of paths) {
      const entry = prefixedPath(driveId, path);
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (merged.length >= MAX_MERGED_OFFLINE_PATHS || bytes + size > MAX_MERGED_OFFLINE_BYTES)
        return merged;
      merged.push(entry);
      bytes += size;
    }
  return merged;
}

/** A short digest of the list: the extension fetches the list only when this changes. */
export function offlineRevision(paths: readonly string[]) {
  return createHash('sha256').update(JSON.stringify(paths)).digest('hex').slice(0, 16);
}

type Dispatch = (request: unknown, signal?: AbortSignal) => Promise<unknown>;

/**
 * Serves offline folders to the Finder extension. Capabilities carry only `offlineRevision`;
 * the optional `offline` call returns the list. Both re-read the config, so `agent-drive
 * offline` applies without restarting the mount; if the config cannot be read the last list
 * is kept.
 */
export function withOfflinePaths(dispatch: Dispatch, read: () => Promise<string[]>): Dispatch {
  let last: string[] = [];
  const current = async () => (last = await read().catch(() => last));
  return async (request, signal) => {
    const rpc = request as { id?: unknown; op?: unknown } | null;
    if (rpc?.op === 'offline') return { id: rpc.id, ok: true, offlinePaths: await current() };
    const response = await dispatch(request, signal);
    if (
      rpc?.op !== 'capabilities' ||
      typeof response !== 'object' ||
      response === null ||
      (response as { ok?: unknown }).ok !== true
    )
      return response;
    const revision = offlineRevision(await current());
    const { capabilities } = response as { capabilities?: object };
    return { ...response, capabilities: { ...capabilities, offlineRevision: revision } };
  };
}

/**
 * After a change on macOS: 'update-app' when no verified Agent Drive.app new enough to apply
 * offline folders is installed; 'signalled' when the running background mount serves this
 * drive, API origin and config file and its Finder app accepted the signal; else 'next-mount'.
 */
export async function applyOfflineChange(options: {
  driveId: string;
  apiUrl: string;
  configPath: string;
}): Promise<'update-app' | 'signalled' | 'next-mount'> {
  const install = await import('./mount-mac-install.js');
  const deps = install.defaultFinderSetupDeps();
  // The verified app `mount` uses, found without installing, registering or the helper override.
  const found = await install.findFinderApp(deps).catch(() => undefined);
  if (
    !found ||
    !('helper' in found) ||
    install.compareAppVersions(found.version, install.MIN_OFFLINE_APP_VERSION) < 0
  )
    return 'update-app';
  const service = await import('./mount-mac-service.js');
  const status = await service.mountJobStatus(service.defaultMountJobDeps()).catch(() => undefined);
  const driveId = canonicalDriveId(options.driveId);
  const servesDrive =
    (status?.driveId !== undefined && canonicalDriveId(status.driveId) === driveId) ||
    (status?.drives ?? []).some((drive) => canonicalDriveId(drive.id) === driveId);
  const sameMount =
    status?.mounted === true &&
    servesDrive &&
    status.apiOrigin === originOf(options.apiUrl) &&
    status.configPath === options.configPath;
  if (!sameMount) return 'next-mount';
  const result = await deps.exec(found.helper, ['signal', driveId]).catch(() => undefined);
  return result?.code === 0 ? 'signalled' : 'next-mount';
}

export async function readOfflinePaths(apiUrl: string, driveId: string) {
  return offlinePathsFor(await readConfig(), apiUrl, driveId);
}
