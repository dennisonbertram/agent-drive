import { constants } from 'node:fs';
import { lstat, open, link, realpath, rename, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AgentDriveApiError,
  type AgentDriveClient,
  type GetOptions,
  type PutOptions,
  type Version,
} from './client.js';

const TRANSFER_CHUNK_BYTES = 1024 * 1024;

type PutClient = Pick<AgentDriveClient, 'putStream'>;
type GetClient = Pick<AgentDriveClient, 'getStream'>;

/** Stream a regular local file into Agent Drive, checking its size and identity again at EOF. */
export async function putFile(
  client: PutClient,
  driveId: string,
  localPath: string,
  remotePath: string,
  options: PutOptions = {},
): Promise<Version> {
  const handle = await open(localPath, constants.O_RDONLY);
  try {
    const initial = await handle.stat();
    if (!initial.isFile()) throw new Error('put requires a regular file.');
    const plaintextBytes = initial.size;
    async function* plaintext(): AsyncGenerator<Uint8Array> {
      let position = 0;
      while (position < plaintextBytes) {
        const bytes = Buffer.allocUnsafe(Math.min(TRANSFER_CHUNK_BYTES, plaintextBytes - position));
        const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, position);
        if (bytesRead === 0) throw new Error('File changed during upload; refusing to upload it.');
        position += bytesRead;
        yield bytesRead === bytes.byteLength ? bytes : bytes.subarray(0, bytesRead);
      }
      const current = await handle.stat();
      if (
        !current.isFile() ||
        current.dev !== initial.dev ||
        current.ino !== initial.ino ||
        current.size !== initial.size ||
        current.mtimeMs !== initial.mtimeMs ||
        current.ctimeMs !== initial.ctimeMs
      ) {
        throw new Error('File changed during upload; refusing to upload it.');
      }
      const extra = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(extra, 0, 1, position);
      if (bytesRead !== 0) throw new Error('File grew during upload; refusing to upload it.');
    }
    return await client.putStream(driveId, remotePath, plaintext(), plaintextBytes, options);
  } finally {
    await handle.close();
  }
}

export type GetFileOptions = GetOptions & {
  /** Replace an existing regular file. Defaults to create-only. */
  overwrite?: boolean;
  /** Extra complete download attempts after the first failure. Defaults to one. */
  retries?: number;
  signal?: AbortSignal;
  /**
   * Canonical destination root the output must remain beneath, snapshotted once
   * by the caller (see `snapshotConfinedRoot`). When set, the root's stable
   * identity and the output directory's real path are re-verified before the
   * temporary file is created and again immediately before atomic publication,
   * so a root or directory swapped for a symlink/replacement mid-download
   * cannot publish outside the intended root.
   */
  confineRoot?: ConfinedRoot;
};

export function abortError(signal: AbortSignal) {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

export type DestinationSnapshot = { dev: number; ino: number; mode: number };

function destinationChangedError(message = 'Output path changed during download.') {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'OUTPUT_PATH_CHANGED';
  return error;
}

export async function destinationStat(outputPath: string) {
  try {
    return await lstat(outputPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export type ConfinedRoot = {
  /**
   * Canonical destination path captured once at validation time (it may not
   * exist yet). Checks compare against this snapshot — they never
   * recompute-and-adopt a replacement swapped in at the same path.
   */
  path: string;
  /** Deepest component that existed at snapshot time — the identity anchor. */
  anchorPath: string;
  anchorDev: number;
  /** `anchorIno` is 0 where the filesystem provides no stable file index. */
  anchorIno: number;
};

/**
 * Snapshot the canonical destination root once, before remote pagination or
 * file streaming begins. The destination itself may not exist yet, so the
 * stable identity is anchored to the deepest existing ancestor; components
 * below it are re-verified as real directories (or still missing) on every
 * check.
 */
export async function snapshotConfinedRoot(root: string): Promise<ConfinedRoot> {
  const requested = resolve(root);
  const { root: fsRoot } = parse(requested);
  const segments = requested.slice(fsRoot.length).split(sep).filter(Boolean);
  let anchorPath = fsRoot;
  let anchorInfo = await lstat(fsRoot);
  for (const segment of segments) {
    const next = join(anchorPath, segment);
    const info = await lstat(next).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) break;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw destinationChangedError(
        'Refusing to confine downloads below a symlink or non-directory.',
      );
    }
    anchorPath = next;
    anchorInfo = info;
  }
  return {
    path: requested,
    anchorPath,
    anchorDev: anchorInfo.dev,
    anchorIno: anchorInfo.ino,
  };
}

function destinationReplacedError() {
  return destinationChangedError('The destination root was replaced during download.');
}

/**
 * Verify the snapshotted destination is unchanged. The anchor must still be
 * the same directory — `lstat` does not follow a final-component symlink, and
 * dev/ino prove directory identity, so a renamed-away original with a symlink
 * or a different real directory planted at the same path is always rejected.
 * Where file indices are unavailable (`ino === 0`, some Windows volumes), the
 * strongest supported check is that the canonical anchor path still resolves
 * to itself; inconsistent index evidence fails closed. Every component between
 * anchor and target must remain a real directory or still be missing.
 */
export async function assertConfinedRoot(root: ConfinedRoot) {
  const anchor = await lstat(root.anchorPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw destinationReplacedError();
    throw error;
  });
  if (anchor.isSymbolicLink() || !anchor.isDirectory() || anchor.dev !== root.anchorDev) {
    throw destinationReplacedError();
  }
  if (root.anchorIno === 0 || anchor.ino === 0) {
    if (root.anchorIno !== anchor.ino || (await realpath(root.anchorPath)) !== root.anchorPath) {
      throw destinationReplacedError();
    }
  } else if (anchor.ino !== root.anchorIno) {
    throw destinationReplacedError();
  }
  const tail = relative(root.anchorPath, root.path);
  if (!tail || tail === '.') return;
  let current = root.anchorPath;
  for (const segment of tail.split(sep)) {
    current = join(current, segment);
    const info = await lstat(current).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink() || !info.isDirectory()) throw destinationReplacedError();
  }
}

/**
 * Confine check for downloads into a managed destination tree: the snapshotted
 * root must still be the same directory, and the output's parent directory must
 * still resolve inside the canonical root path captured at validation time.
 * Both sides go through `realpath`, so case normalization and prior symlink
 * resolution cannot produce a false mismatch; any swapped-in symlink does.
 */
export async function assertConfinedToRoot(root: ConfinedRoot, outputPath: string) {
  await assertConfinedRoot(root);
  const canonicalParent = await realpath(dirname(outputPath)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw destinationChangedError('Refusing to publish outside the destination root.');
    throw error;
  });
  const rel = relative(root.path, canonicalParent);
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return;
  throw destinationChangedError('Refusing to publish outside the destination root.');
}

export async function assertDestinationUnchanged(
  outputPath: string,
  expected: DestinationSnapshot | undefined,
) {
  const existing = await destinationStat(outputPath);
  if (!existing && !expected) return;
  if (!existing || !expected) throw destinationChangedError();
  if (existing.isSymbolicLink())
    throw destinationChangedError('Refusing to write through a symlink.');
  if (!existing.isFile()) throw destinationChangedError('Output path must be a regular file.');
  if (
    existing.dev !== expected.dev ||
    existing.ino !== expected.ino ||
    (existing.mode & 0o777) !== expected.mode
  ) {
    throw destinationChangedError();
  }
}

/**
 * Remove only the exact file this attempt created. The staged path is re-lstat'd
 * and compared against the identity captured at open time; when file indices are
 * unavailable the containing directory's canonical path must still match. Any
 * ambiguity — a swapped directory, a replaced file, a vanished path — refuses
 * the delete so cleanup can never remove an unrelated file.
 */
async function removeStagedFile(
  temporaryPath: string,
  staged: { dev: number; ino: number; dir: string } | undefined,
): Promise<boolean> {
  if (!staged) return false;
  try {
    const current = await lstat(temporaryPath);
    if (!current.isFile() || current.isSymbolicLink()) return false;
    if (staged.ino !== 0 && (current.dev !== staged.dev || current.ino !== staged.ino))
      return false;
    if (staged.ino === 0 && current.dev !== staged.dev) return false;
    if ((await realpath(dirname(temporaryPath))) !== staged.dir) return false;
    await rm(temporaryPath);
    return true;
  } catch {
    return false;
  }
}

// Identities are compared as bigint: numeric Stats round 64-bit inode/device numbers above
// 2^53 to doubles, so two distinct files could compare equal.
export type FileIdentity = { dev: bigint; ino: bigint };

export const sameIdentity = (entry: FileIdentity, id: FileIdentity) =>
  entry.dev === id.dev && entry.ino === id.ino;

// Unlinks `path` only while it still names the expected inode, so cleanup never deletes a
// stale path that now holds someone else's file. lstat → unlink is not atomic: a same-UID
// process can still relocate entries between the two calls (Node has no unlink-by-identity),
// so this narrows that window rather than closing it. Returns false when the path is absent
// (ENOENT) or names a different file — nothing is touched. Any other lstat or unlink error
// propagates: an unreadable path is not proof the file is gone.
export async function unlinkIfSameFile(path: string, id: FileIdentity) {
  const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!entry?.isFile() || !sameIdentity(entry, id)) return false;
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return true;
}

// Publishes without hard links: creates the destination exclusively (O_EXCL, so an existing
// path — including a symlink — is never replaced or followed) and copies the private staged
// plaintext into it. On failure the partial file is truncated and removed while its path still
// names the file this call created; a file that cannot be removed is named in the error.
// `beforeWrite` runs after the empty file exists and before any plaintext is written into it;
// an abort is honoured between chunks and after the final sync.
export async function publishByExclusiveCopy(
  source: Awaited<ReturnType<typeof open>>,
  destinationPath: string,
  beforeWrite: (id: FileIdentity) => Promise<void>,
  signal?: AbortSignal,
): Promise<FileIdentity> {
  const out = await open(
    destinationPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let id: FileIdentity | undefined;
  try {
    const info = await out.stat({ bigint: true });
    id = { dev: info.dev, ino: info.ino };
    await beforeWrite(id);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let position = 0; ; ) {
      if (signal?.aborted) throw abortError(signal);
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const res = await out.write(buffer, offset, bytesRead - offset);
        if (res.bytesWritten === 0) throw new Error('Short write while saving shared file.');
        offset += res.bytesWritten;
      }
      position += bytesRead;
    }
    await out.sync();
    if (signal?.aborted) throw abortError(signal);
    await out.close();
    return id;
  } catch (error) {
    await out.truncate(0).catch(() => undefined);
    await out.close().catch(() => undefined);
    let problem: string | undefined;
    if (!id) problem = 'its identity could not be verified';
    else
      await unlinkIfSameFile(destinationPath, id).catch((cleanupError: Error) => {
        problem = cleanupError.message;
      });
    if (problem === undefined) throw error;
    const report = new Error(
      `${(error as Error)?.message ?? String(error)} Additionally, the partial output file ${destinationPath} could not be removed (${problem}); remove it manually.`,
    );
    report.cause = error;
    throw report;
  }
}

/**
 * Publish the verified staged file as a new file where hard links are not available. An empty
 * placeholder claims the name without replacing anything, then the staged file is renamed over
 * it, so the final name never holds part of a file.
 */
async function renameOverPlaceholder(
  temporaryPath: string,
  staged: { dev: number; ino: number },
  outputPath: string,
  options: Pick<GetFileOptions, 'confineRoot' | 'signal'>,
) {
  const placeholder = await open(
    outputPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let id: FileIdentity | undefined;
  // Still the empty file created above: not replaced, and not written to by another program.
  const isOurs = async () => {
    const entry = await lstat(outputPath, { bigint: true });
    return id !== undefined && entry.isFile() && entry.size === 0n && sameIdentity(entry, id);
  };
  try {
    try {
      id = await placeholder.stat({ bigint: true });
    } finally {
      await placeholder.close();
    }
    if (options.confineRoot) await assertConfinedToRoot(options.confineRoot, outputPath);
    const source = await lstat(temporaryPath);
    if (!source.isFile() || source.dev !== staged.dev || source.ino !== staged.ino)
      throw destinationChangedError('The staged file changed during download.');
    if (options.signal?.aborted) throw abortError(options.signal);
    if (!(await isOurs())) throw destinationChangedError();
    await rename(temporaryPath, outputPath);
  } catch (error) {
    try {
      if (await isOurs()) await unlink(outputPath);
      else if (!id) throw new Error('its identity could not be verified');
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error(
          `${(error as Error).message} Additionally, the empty file ${outputPath} could not be removed (${(cleanupError as Error).message}); remove it manually.`,
          { cause: error },
        );
    }
    throw error;
  }
}

/** Download to a private temporary file, then atomically publish only a fully verified result. */
export async function getFile(
  client: GetClient,
  driveId: string,
  remotePath: string,
  outputPath: string,
  options: GetFileOptions = {},
): Promise<Version> {
  const retries = options.retries ?? 1;
  if (!Number.isSafeInteger(retries) || retries < 0)
    throw new TypeError('retries must be a non-negative integer.');
  const overwrite = options.overwrite ?? false;
  const outputDirectory = dirname(outputPath);
  const confineRoot = options.confineRoot;
  let versionId = options.versionId;
  const initialDestinationStat = await destinationStat(outputPath);
  if (initialDestinationStat?.isSymbolicLink())
    throw new Error('Refusing to write through a symlink.');
  if (initialDestinationStat && !initialDestinationStat.isFile())
    throw new Error('Output path must be a regular file.');
  if (initialDestinationStat && !overwrite) {
    const error = new Error(
      `Output already exists: ${outputPath} (use --output ${outputPath} to overwrite)`,
    ) as NodeJS.ErrnoException;
    error.code = 'EEXIST';
    throw error;
  }
  const existingDestination = initialDestinationStat
    ? {
        dev: initialDestinationStat.dev,
        ino: initialDestinationStat.ino,
        mode: initialDestinationStat.mode & 0o777,
      }
    : undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (options.signal?.aborted) throw abortError(options.signal);
    const temporaryPath = join(outputDirectory, `.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let created = false;
    let stagedIdentity: { dev: number; ino: number; dir: string } | undefined;
    let stream: Awaited<ReturnType<GetClient['getStream']>> | undefined;
    let abortListener: (() => void) | undefined;
    // Downloading again cannot help once the complete file is being moved into place.
    let publishing = false;
    try {
      await assertDestinationUnchanged(outputPath, existingDestination);

      stream = await client.getStream(driveId, remotePath, {
        ...(versionId ? { versionId } : {}),
        ...(options.maxPlaintextBytes !== undefined
          ? { maxPlaintextBytes: options.maxPlaintextBytes }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      versionId ??= stream.version.id;
      if (options.signal) {
        abortListener = () => void stream?.cancel(options.signal?.reason).catch(() => undefined);
        options.signal.addEventListener('abort', abortListener, { once: true });
        if (options.signal.aborted) {
          await stream.cancel(options.signal.reason);
          throw abortError(options.signal);
        }
      }
      if (confineRoot) await assertConfinedToRoot(confineRoot, outputPath);
      handle = await open(
        temporaryPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      created = true;
      const stagedStat = await handle.stat();
      stagedIdentity = {
        dev: stagedStat.dev,
        ino: stagedStat.ino,
        dir: await realpath(outputDirectory),
      };
      let written = 0;
      for await (const chunk of stream.plaintext) {
        if (options.signal?.aborted) throw abortError(options.signal);
        if (written + chunk.byteLength > stream.plaintextBytes)
          throw new Error('Downloaded file exceeded its declared plaintext size.');
        let offset = 0;
        while (offset < chunk.byteLength) {
          const result = await handle.write(chunk, offset, chunk.byteLength - offset);
          if (!result.bytesWritten) throw new Error('Could not write the downloaded file.');
          offset += result.bytesWritten;
        }
        written += chunk.byteLength;
      }
      if (written !== stream.plaintextBytes) throw new Error('Downloaded file was truncated.');
      await handle.sync();
      if (options.signal?.aborted) throw abortError(options.signal);

      if (overwrite && existingDestination) {
        // Keep the temporary plaintext owner-only through the stream, and don't restore stale
        // permissions if the destination was replaced or chmodded while downloading.
        await assertDestinationUnchanged(outputPath, existingDestination);
        await handle.chmod(existingDestination.mode);
        await handle.sync();
      }

      await handle.close();
      handle = undefined;
      if (options.signal?.aborted) throw abortError(options.signal);

      // Re-verify confinement immediately before the atomic publication: a
      // directory swapped for a symlink during the stream must not publish
      // (or leave its temporary file) outside the intended root.
      if (confineRoot) await assertConfinedToRoot(confineRoot, outputPath);
      if (overwrite && existingDestination) {
        // Recheck immediately before the atomic replacement.
        await assertDestinationUnchanged(outputPath, existingDestination);
        await rename(temporaryPath, outputPath);
      } else {
        // A hard link publishes a new file without replacing a path created during the download.
        try {
          await link(temporaryPath, outputPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
          // FAT/exFAT and some SMB, NFS and FUSE mounts have no hard links.
          publishing = true;
          await renameOverPlaceholder(temporaryPath, stagedIdentity, outputPath, options);
        }
        if (!publishing) await rm(temporaryPath);
      }
      created = false;
      return stream.version;
    } catch (error) {
      if (stream) await stream.cancel(error).catch(() => undefined);
      if (handle) await handle.close().catch(() => undefined);
      // Cleanup targets only the file this attempt opened: identity must verify
      // before the staged path is removed, and unverifiable cleanup is terminal —
      // ambiguous filesystem state must not be retried into.
      if (created && !(await removeStagedFile(temporaryPath, stagedIdentity))) {
        const note = `Could not verify cleanup of staged file ${temporaryPath}; it may remain on disk.`;
        // A DOMException, such as an interrupt's abort reason, has a read-only message.
        if (error instanceof Error && !(error instanceof DOMException)) {
          error.message = `${error.message} ${note}`;
          throw error;
        }
        throw new Error(`${error instanceof Error ? error.message : String(error)} ${note}`, {
          cause: error,
        });
      }
      const code = (error as NodeJS.ErrnoException)?.code;
      const terminalApiFailure =
        error instanceof AgentDriveApiError && error.status >= 400 && error.status < 500;
      const terminalDestinationChange = code === 'OUTPUT_PATH_CHANGED';
      // getStream has not exposed a selected version yet; retrying "latest" could switch versions.
      const unpinnedLatestFailedBeforeSelection = !versionId && !stream;
      if (
        attempt === retries ||
        publishing ||
        code === 'EEXIST' ||
        terminalApiFailure ||
        terminalDestinationChange ||
        unpinnedLatestFailedBeforeSelection ||
        options.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw error;
      }
    } finally {
      if (abortListener) options.signal?.removeEventListener('abort', abortListener);
    }
  }
  throw new Error('Download failed.');
}
