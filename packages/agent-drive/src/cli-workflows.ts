import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type { AgentDriveClient, Page } from './client.js';
import { assertConfinedRoot, getFile, snapshotConfinedRoot } from './node-transfer.js';

const DEFAULT_MAX_PAGES = 1000;
const RECURSIVE_DELETE_CONFIRM_THRESHOLD = 100;

/** The remote listing could not be proven complete (page bound or repeated cursor). */
export class IncompleteListingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncompleteListingError';
  }
}

export async function collectAllPages<T>(
  fetchPage: (cursor?: string) => Promise<Page<T>>,
  options: { maxPages?: number } = {},
): Promise<{ items: T[]; nextCursor: string | null; truncated?: boolean }> {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    pages += 1;
    if (!page.nextCursor) return { items, nextCursor: null };
    if (pages >= maxPages) return { items, nextCursor: page.nextCursor, truncated: true };
    if (seenCursors.has(page.nextCursor)) {
      throw new IncompleteListingError(
        'Remote listing repeated a cursor; the inventory cannot be proven complete.',
      );
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

function normalizeRemotePrefix(prefix: string): string {
  if (!prefix.startsWith('/')) throw new Error('Remote paths start with /, for example /notes.md.');
  if (prefix === '/') return '/';
  return prefix.replace(/\/+$/u, '') || '/';
}

function matchesPrefix(filePath: string, prefix: string): boolean {
  if (prefix === '/') return filePath.startsWith('/');
  return filePath === prefix || filePath.startsWith(`${prefix}/`);
}

type PathOps = {
  resolve: (...segments: string[]) => string;
  relative: (from: string, to: string) => string;
  isAbsolute: (path: string) => boolean;
  sep: string;
};

const hostPathOps: PathOps = { resolve, relative, isAbsolute, sep };

// Windows reserves these device names (with any extension) and silently strips
// trailing dots/spaces, so 'con .txt' and 'NUL' are the same file as 'con'/'nul'.
const WINDOWS_RESERVED_SEGMENT = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function forbiddenWindowsSegment(part: string): boolean {
  const trimmed = part.replace(/[. ]+$/u, '');
  if (!trimmed || trimmed.includes(':')) return true;
  // Windows reserves the device name with ANY extension: 'con.txt', 'lpt9.dat',
  // and 'con .txt' all name the same device as 'con'/'lpt9'.
  const base = (trimmed.split('.', 1)[0] ?? '').replace(/[. ]+$/u, '');
  return WINDOWS_RESERVED_SEGMENT.test(base);
}

export function safeRelativeDestination(
  localRoot: string,
  remotePath: string,
  prefix: string,
  ops: PathOps = hostPathOps,
): string {
  let rel: string;
  if (prefix === '/') {
    rel = remotePath.slice(1);
  } else if (remotePath === prefix) {
    rel = remotePath.slice(remotePath.lastIndexOf('/') + 1);
  } else {
    rel = remotePath.slice(prefix.length + 1);
  }
  const parts = rel.split('/');
  const windowsRules = ops.sep === '\\';
  if (
    !rel ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.includes('\\') ||
        part.includes('\u0000') ||
        (windowsRules && forbiddenWindowsSegment(part)),
    )
  ) {
    throw new Error(`Refusing unsafe remote path during pull: ${remotePath}`);
  }
  const resolvedRoot = ops.resolve(localRoot);
  const target = ops.resolve(resolvedRoot, ...parts);
  const relBack = ops.relative(resolvedRoot, target);
  if (
    !relBack ||
    ops.isAbsolute(relBack) ||
    relBack === '..' ||
    relBack.startsWith(`..${ops.sep}`) ||
    relBack.split(ops.sep).includes('..')
  ) {
    throw new Error(`Refusing path escaping destination directory: ${remotePath}`);
  }
  return target;
}

/**
 * Canonicalizes the pull destination before any remote listing or download.
 * An existing root must be a real directory (a symlinked root is rejected) and
 * is resolved through `realpath`, so symlinked ancestors are safe: every write
 * lands on the canonical path. A missing root is allowed only when every
 * existing component from the filesystem root down is a real directory — a
 * symlinked ancestor could be swapped between this check and `mkdir`.
 */
async function resolveDestinationRoot(localDir: string): Promise<string> {
  const requested = resolve(localDir);
  const existing = await lstat(requested).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? undefined : Promise.reject(error),
  );
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(
        `Refusing pull destination root that is a symlink or not a directory: ${requested}`,
      );
    }
    return await realpath(requested);
  }
  const { root } = parse(requested);
  const segments = requested.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  let missingFrom = segments.length;
  for (let index = 0; index < segments.length; index += 1) {
    const next = join(current, segments[index]!);
    const info = await lstat(next).catch((error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' ? undefined : Promise.reject(error),
    );
    if (!info) {
      missingFrom = index;
      break;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Refusing pull destination below a symlink or non-directory: ${next}`);
    }
    current = next;
  }
  const canonicalAncestor = await realpath(current);
  return join(canonicalAncestor, ...segments.slice(missingFrom));
}

async function ensureNoSymlinkAncestors(localRoot: string, targetFile: string) {
  const resolvedRoot = resolve(localRoot);
  const rootInfo = await lstat(resolvedRoot).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? null : Promise.reject(error),
  );
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Refusing to write under a replaced destination root: ${resolvedRoot}`);
  }
  const rel = relative(resolvedRoot, dirname(targetFile));
  if (!rel || rel === '.') return;
  let current = resolvedRoot;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' ? null : Promise.reject(error),
    );
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`Refusing to write through non-directory or symlink path: ${current}`);
      }
    }
  }
}

export async function pullDirectory(
  client: AgentDriveClient,
  driveId: string,
  remotePrefix: string,
  localDir: string,
  options: { overwrite?: boolean; dryRun?: boolean; signal?: AbortSignal } = {},
) {
  const prefix = normalizeRemotePrefix(remotePrefix);
  const destinationRoot = await resolveDestinationRoot(localDir);
  // Snapshot the canonical root and its stable identity once, before remote
  // pagination or any file streaming: every later check compares against this
  // snapshot and never recomputes-and-adopts a swapped-in replacement.
  const rootGuard = await snapshotConfinedRoot(destinationRoot);
  const all = await collectAllPages((cursor) =>
    client.list(
      driveId,
      prefix === '/' ? undefined : prefix,
      100,
      cursor,
      undefined,
      options.signal,
    ),
  );
  options.signal?.throwIfAborted();
  if (all.truncated || all.nextCursor) {
    throw new IncompleteListingError(
      'Remote listing is incomplete; refusing to report a partial backup.',
    );
  }
  const matched = all.items.filter((item) => matchesPrefix(item.path, prefix));
  const planned = matched.map((item) => ({
    remote: item.path,
    local: safeRelativeDestination(destinationRoot, item.path, prefix),
  }));
  if (options.dryRun) {
    return {
      prefix,
      localDir: destinationRoot,
      dryRun: true,
      wouldDownload: planned.map((p) => p.remote),
      count: planned.length,
    };
  }
  // Re-verify the snapshot immediately before creating the root: an ancestor
  // swapped during pagination must not let mkdir -p create directories through
  // a planted symlink at the original location.
  await assertConfinedRoot(rootGuard);
  await mkdir(destinationRoot, { recursive: true });
  // Once the destination root exists, anchor confinement to the newly created
  // root itself so replacing it with another directory mid-pull is detected,
  // then re-verify the original ancestor so no swap happened across mkdir.
  const transferRootGuard =
    rootGuard.anchorPath === destinationRoot
      ? rootGuard
      : await snapshotConfinedRoot(destinationRoot);
  await assertConfinedRoot(rootGuard);
  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  const errors: Array<{ path: string; message: string }> = [];
  // The files this pull wrote, by inode, so a second remote name that the local filesystem
  // treats as the same name (case, Unicode form) fails instead of replacing the first. Where
  // the filesystem reports no inode, the folded path stands in for it.
  const written = new Map<string, string>();
  const foldedPath = (path: string) => path.normalize('NFC').toUpperCase();
  const identityOf = async (path: string) => {
    const info = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' ? undefined : Promise.reject(error),
    );
    if (!info) return undefined;
    return info.ino !== 0n ? `${info.dev}:${info.ino}` : foldedPath(path);
  };
  for (const item of planned) {
    options.signal?.throwIfAborted();
    try {
      await ensureNoSymlinkAncestors(destinationRoot, item.local);
      // Verify root identity before any local mutation: a replaced root must
      // not gain even an empty directory through the planted path.
      await assertConfinedRoot(transferRootGuard);
      await mkdir(dirname(item.local), { recursive: true });
      const existing = await identityOf(item.local);
      const other =
        existing === undefined
          ? undefined
          : (written.get(existing) ?? written.get(foldedPath(item.local)));
      if (other !== undefined)
        throw new Error(
          `This filesystem cannot hold both ${other} and ${item.remote}: their names are the same here. Kept ${other}.`,
        );
      await getFile(client, driveId, item.remote, item.local, {
        overwrite: options.overwrite === true,
        confineRoot: transferRootGuard,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      downloaded += 1;
      const published = await identityOf(item.local).catch(() => undefined);
      written.set(published ?? foldedPath(item.local), item.remote);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!options.overwrite && code === 'EEXIST') {
        skipped += 1;
      } else {
        failed += 1;
        errors.push({
          path: item.remote,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return {
    prefix,
    localDir: destinationRoot,
    downloaded,
    skipped,
    failed,
    ...(errors.length ? { errors } : {}),
  };
}

export async function removeRecursive(
  client: AgentDriveClient,
  driveId: string,
  remotePrefix: string,
  options: { dryRun?: boolean; yes?: boolean; userId?: string; confirmLimit?: number } = {},
) {
  const prefix = normalizeRemotePrefix(remotePrefix);
  const all = await collectAllPages((cursor) =>
    client.list(driveId, prefix === '/' ? undefined : prefix, 100, cursor),
  );
  if (all.truncated || all.nextCursor) {
    throw new IncompleteListingError(
      'Remote listing is incomplete; refusing to delete against a partial inventory.',
    );
  }
  const matched = all.items.filter((item) => matchesPrefix(item.path, prefix));
  const paths = matched.map((item) => item.path);
  if (options.dryRun) {
    return {
      prefix,
      dryRun: true,
      wouldDelete: paths,
      count: paths.length,
    };
  }
  const threshold = options.confirmLimit ?? RECURSIVE_DELETE_CONFIRM_THRESHOLD;
  if (paths.length > threshold && !options.yes) {
    throw new Error(
      `Refusing to delete ${paths.length} files without --yes (or preview with --dry-run).`,
    );
  }
  let deleted = 0;
  let failed = 0;
  const deletedPaths: string[] = [];
  const errors: Array<{ path: string; message: string }> = [];
  for (const path of paths) {
    try {
      await client.delete(driveId, path, options.userId);
      deleted += 1;
      deletedPaths.push(path);
    } catch (error) {
      failed += 1;
      errors.push({
        path,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    prefix,
    deleted,
    failed,
    paths: deletedPaths,
    ...(errors.length ? { errors } : {}),
  };
}
