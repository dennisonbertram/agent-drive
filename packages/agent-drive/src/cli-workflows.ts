import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { AgentDriveClient, Page } from './client.js';
import { getFile } from './node-transfer.js';

const DEFAULT_MAX_PAGES = 1000;
const RECURSIVE_DELETE_CONFIRM_THRESHOLD = 100;

export async function collectAllPages<T>(
  fetchPage: (cursor?: string) => Promise<Page<T>>,
  options: { maxPages?: number } = {},
): Promise<{ items: T[]; nextCursor: string | null; truncated?: boolean }> {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const items: T[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    pages += 1;
    if (!page.nextCursor) return { items, nextCursor: null };
    if (pages >= maxPages) return { items, nextCursor: page.nextCursor, truncated: true };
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

function safeRelativeDestination(localRoot: string, remotePath: string, prefix: string): string {
  let rel: string;
  if (prefix === '/') {
    rel = remotePath.slice(1);
  } else if (remotePath === prefix) {
    rel = remotePath.slice(remotePath.lastIndexOf('/') + 1);
  } else {
    rel = remotePath.slice(prefix.length + 1);
  }
  const parts = rel.split('/');
  if (
    !rel ||
    parts.some(
      (part) =>
        !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\u0000'),
    )
  ) {
    throw new Error(`Refusing unsafe remote path during pull: ${remotePath}`);
  }
  const resolvedRoot = resolve(localRoot);
  const target = resolve(resolvedRoot, ...parts);
  const relBack = relative(resolvedRoot, target);
  if (!relBack || relBack.startsWith('..') || relBack.split(sep).includes('..')) {
    throw new Error(`Refusing path escaping destination directory: ${remotePath}`);
  }
  return target;
}

async function ensureNoSymlinkAncestors(localRoot: string, targetFile: string) {
  const resolvedRoot = resolve(localRoot);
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
  options: { overwrite?: boolean; dryRun?: boolean } = {},
) {
  const prefix = normalizeRemotePrefix(remotePrefix);
  const all = await collectAllPages((cursor) =>
    client.list(driveId, prefix === '/' ? undefined : prefix, 200, cursor),
  );
  const matched = all.items.filter((item) => matchesPrefix(item.path, prefix));
  const planned = matched.map((item) => ({
    remote: item.path,
    local: safeRelativeDestination(localDir, item.path, prefix),
  }));
  if (options.dryRun) {
    return {
      prefix,
      localDir: resolve(localDir),
      dryRun: true,
      wouldDownload: planned.map((p) => p.remote),
      count: planned.length,
    };
  }
  await mkdir(localDir, { recursive: true });
  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  const errors: Array<{ path: string; message: string }> = [];
  for (const item of planned) {
    try {
      await ensureNoSymlinkAncestors(localDir, item.local);
      await mkdir(dirname(item.local), { recursive: true });
      await getFile(client, driveId, item.remote, item.local, {
        overwrite: options.overwrite === true,
      });
      downloaded += 1;
    } catch (error) {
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
    localDir: resolve(localDir),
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
    client.list(driveId, prefix === '/' ? undefined : prefix, 200, cursor),
  );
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
