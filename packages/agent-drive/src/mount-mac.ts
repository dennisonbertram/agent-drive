import { randomBytes, timingSafeEqual } from 'node:crypto';
import { access, lstat, readlink, stat, symlink, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  childEnvironment,
  defaultFinderSetupDeps,
  ENABLE_PROMPT,
  ensureFinderHelper,
  throwIfAborted,
  type FinderSetupDeps,
} from './mount-mac-install.js';

const MAX_METADATA_BODY_BYTES = 64 * 1024;
const MAX_REQUEST_BODY_BYTES = 1536 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS = 8;
const REQUEST_TIMEOUT_MS = 20_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PENDING_FINALIZATIONS = 4;
const MAX_FLUSH_OPERATIONS = 64;
const FLUSH_OPERATION_TTL_MS = 20 * 60_000;
const HELPER_START_TIMEOUT_MS = 15_000;
const HELPER_STOP_TIMEOUT_MS = 5_000;
const HELPER_PROTOCOL_VERSION = 2;
const MAX_HELPER_STARTUP_STDERR_CHARS = 1024;

const SAFE_HELPER_STARTUP_DIAGNOSTICS = new Map<string, string>([
  [
    'shared-container-unavailable [bootstrap:4]',
    'Agent Drive Finder cannot access its shared container. Reinstall Agent Drive.app from the official download, then retry.',
  ],
  [
    'file-provider-domain-disabled-in-system-settings [bootstrap:5]',
    'The Agent Drive File Provider extension is disabled. Enable it in System Settings, then retry.',
  ],
  [
    'file-provider-registration-failed [bootstrap:6]',
    'macOS could not register the Agent Drive File Provider. Run `agent-drive mount` again.',
  ],
  [
    'invalid-startup-connection [bridge:invalid-connection]',
    'The Finder app and CLI could not establish their local connection. Update or reinstall Agent Drive.app, then retry.',
  ],
  [
    'file-provider-service-unavailable [bridge:unavailable]',
    'The macOS File Provider service is unavailable. Check the Agent Drive extension in System Settings and retry.',
  ],
  [
    'file-provider-not-authenticated [FileProviderErrorDomain:-1000]',
    'macOS has not authenticated the Agent Drive File Provider. Open Agent Drive.app and retry.',
  ],
  [
    'file-provider-server-unreachable [FileProviderErrorDomain:-1004]',
    'macOS cannot reach the Agent Drive File Provider. Check the extension in System Settings and retry.',
  ],
  ...([-2001, -2014] as const).map(
    (code) =>
      [
        `file-provider-extension-unavailable [FileProviderErrorDomain:${code}]`,
        'macOS could not start the Agent Drive File Provider extension. Enable it in System Settings, then retry.',
      ] as [string, string],
  ),
  [
    'file-provider-registration-failed [FileProviderErrorDomain:-2011]',
    'The Agent Drive File Provider extension is disabled. Enable it in System Settings, then retry.',
  ],
  [
    'file-provider-extension-unavailable [FileProviderErrorDomain:-2002]',
    'macOS is running Agent Drive.app from a temporary location; move it to /Applications or ~/Applications and run `agent-drive mount` again.',
  ],
  ...([-2003, -2004] as const).map(
    (code) =>
      [
        `file-provider-extension-unavailable [FileProviderErrorDomain:${code}]`,
        'Finder is running a different version of the Agent Drive extension than Agent Drive.app; run `agent-drive doctor` to switch Finder to the installed app, then run `agent-drive mount` again.',
      ] as [string, string],
  ),
]);

/**
 * Startup states that clear by themselves or once the user clicks Enable: a disabled domain
 * (the helper's own check, or FileProvider -2011) and an extension macOS has not yet
 * discovered after install (-2001, -2014). The mount retries meanwhile.
 */
const WAIT_FOR_ENABLE_DIAGNOSTICS = new Set([
  'file-provider-domain-disabled-in-system-settings [bootstrap:5]',
  'file-provider-registration-failed [FileProviderErrorDomain:-2011]',
  'file-provider-extension-unavailable [FileProviderErrorDomain:-2001]',
  'file-provider-extension-unavailable [FileProviderErrorDomain:-2014]',
]);
/** The states that mean the user turned the extension off; only these ask for Enable at once. */
const DISABLED_DIAGNOSTICS = new Set([
  'file-provider-domain-disabled-in-system-settings [bootstrap:5]',
  'file-provider-registration-failed [FileProviderErrorDomain:-2011]',
]);
const ENABLE_WAIT_MS = 120_000;
const ENABLE_RETRY_DELAY_MS = 2_000;
/** An unavailable extension (-2001, -2014) usually clears within seconds; ask only after this. */
const ENABLE_PROMPT_GRACE_MS = 5_000;

export type MacMountExit = { code: number | null; signal: NodeJS.Signals | null };

export type MacMountHandle = {
  actualPath: string;
  requestedPath: string;
  /** The alias symlink this start created at requestedPath, if any. */
  createdAlias?: { dev: number; ino: number };
  waitForExit(): Promise<MacMountExit>;
  /** Tells a `connect-drives` helper the drive list changed so Finder looks again. */
  refreshFinder(): void;
  close(): Promise<void>;
};

export type StartMacMountOptions = {
  /** The drive for the older one-drive-per-location helper protocol (`connect`). */
  driveId?: string;
  /**
   * Mount every drive in one Finder location (`connect-drives`); requests then carry
   * `/<driveId>/...` paths. Rejects with code `EFINDERAPPOLD` when the installed app predates it.
   */
  allDrives?: boolean;
  requestedMountpoint: string;
  dispatch(request: unknown, signal?: AbortSignal): Promise<unknown>;
  /** Cancels setup, the Enable wait and helper launch; rejects with an AbortError. */
  signal?: AbortSignal;
  setup?: FinderSetupDeps;
  enableWaitMs?: number;
  enableRetryDelayMs?: number;
  enablePromptGraceMs?: number;
};

type FlushOperation = {
  handleId: string;
  operationId: string;
  startedAt: number;
  completedAt?: number;
  result?: unknown;
};

type AliasOwnership = { path: string; target: string; dev: number; ino: number };

function jsonResponse(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function safeEqual(expected: string, received: string | undefined): boolean {
  if (!received) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}

type HelperStartupDiagnostic = {
  message: string;
  waitForEnable: boolean;
  disabled?: boolean;
  unsupported?: boolean;
};

/** The released 0.3.1 helper's answer to any command but `connect`. */
const UNSUPPORTED_COMMAND = 'unsupported-command [bootstrap:1]';

type HelperStartupDiagnosticCapture = {
  read(): HelperStartupDiagnostic | undefined;
  stop(): void;
};

function collectSafeHelperStartupDiagnostic(child: ChildProcess): HelperStartupDiagnosticCapture {
  let output = '';
  child.stderr?.setEncoding('utf8');
  const onData = (chunk: string | Buffer) => {
    if (output.length >= MAX_HELPER_STARTUP_STDERR_CHARS) return;
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    output += text.slice(0, MAX_HELPER_STARTUP_STDERR_CHARS - output.length);
  };
  child.stderr?.on('data', onData);
  return {
    read() {
      const line = output.replace(/\r?\n$/u, '');
      output = '';
      const match = /^Agent Drive Finder could not connect \(([^()\r\n]{1,192})\)\.$/u.exec(line);
      const key = match?.[1] ?? '';
      if (key === UNSUPPORTED_COMMAND)
        return { message: 'Agent Drive.app is too old.', waitForEnable: false, unsupported: true };
      const message = SAFE_HELPER_STARTUP_DIAGNOSTICS.get(key);
      return message
        ? {
            message,
            waitForEnable: WAIT_FOR_ENABLE_DIAGNOSTICS.has(key),
            disabled: DISABLED_DIAGNOSTICS.has(key),
          }
        : undefined;
    },
    stop() {
      output = '';
      child.stderr?.removeListener('data', onData);
      child.stderr?.resume();
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readLimited(request: IncomingMessage): Promise<Buffer> {
  const declaredLength = request.headers['content-length'];
  if (declaredLength !== undefined) {
    if (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_REQUEST_BODY_BYTES) {
      throw Object.assign(new Error('Request too large'), { status: 413 });
    }
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.byteLength;
    if (size > MAX_REQUEST_BODY_BYTES)
      throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function validRpcRequest(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (
    !(typeof value.id === 'string' && value.id.length >= 1 && value.id.length <= 128) &&
    !(typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id >= 0)
  )
    return false;
  if (
    typeof value.op !== 'string' ||
    ![
      'capabilities',
      'offline',
      'stat',
      'list',
      'read',
      'openWrite',
      'write',
      'truncate',
      'readStaged',
      'finalizeWrite',
      'flushStatus',
      'release',
      'closeWrite',
      'completeWrite',
      'mkdir',
      'rmdir',
      'unlink',
      'rename',
      'trash',
      'restore',
    ].includes(value.op)
  )
    return false;
  if (value.op === 'capabilities' || value.op === 'offline') return true;
  if (
    [
      'write',
      'truncate',
      'readStaged',
      'finalizeWrite',
      'flushStatus',
      'release',
      'closeWrite',
      'completeWrite',
    ].includes(value.op)
  ) {
    if (
      typeof value.handleId !== 'string' ||
      value.handleId.length < 1 ||
      value.handleId.length > 128
    )
      return false;
  }
  if (
    value.op === 'flushStatus' &&
    (typeof value.operationId !== 'string' || !UUID_PATTERN.test(value.operationId))
  )
    return false;
  if (
    value.op === 'finalizeWrite' &&
    (typeof value.operationId !== 'string' || !UUID_PATTERN.test(value.operationId))
  )
    return false;
  if (
    ['stat', 'list', 'read', 'openWrite', 'mkdir', 'rmdir', 'unlink', 'rename', 'restore'].includes(
      value.op,
    )
  ) {
    if (
      typeof value.path !== 'string' ||
      value.path.length < 1 ||
      value.path.length > 4096 ||
      !value.path.startsWith('/')
    )
      return false;
  }
  if (value.op === 'read' || value.op === 'readStaged') {
    if (
      value.op === 'read' &&
      (typeof value.versionId !== 'string' || !value.versionId || value.versionId.length > 256)
    )
      return false;
    if (!Number.isSafeInteger(value.offset) || (value.offset as number) < 0) return false;
    if (
      !Number.isSafeInteger(value.size) ||
      (value.size as number) < 0 ||
      (value.size as number) > MAX_READ_BYTES
    )
      return false;
  }
  if (value.op === 'write') {
    if (
      !Number.isSafeInteger(value.offset) ||
      (value.offset as number) < 0 ||
      typeof value.data !== 'string'
    )
      return false;
    const decoded = Buffer.from(value.data, 'base64');
    if (
      decoded.byteLength > MAX_WRITE_BYTES ||
      decoded.toString('base64') !== value.data ||
      (value.offset as number) + decoded.byteLength > Number.MAX_SAFE_INTEGER
    ) {
      decoded.fill(0);
      return false;
    }
    decoded.fill(0);
  }
  if (value.op === 'truncate' && (!Number.isSafeInteger(value.size) || (value.size as number) < 0))
    return false;
  if (value.op === 'openWrite') {
    if (
      !(
        value.baseVersionId === null ||
        (typeof value.baseVersionId === 'string' &&
          value.baseVersionId.length > 0 &&
          value.baseVersionId.length <= 128)
      )
    )
      return false;
    if (
      value.size !== undefined &&
      (!Number.isSafeInteger(value.size) || (value.size as number) < 0)
    )
      return false;
    if (value.truncateOnOpen !== undefined && typeof value.truncateOnOpen !== 'boolean')
      return false;
    if (value.incomplete !== undefined && typeof value.incomplete !== 'boolean') return false;
  }
  if (value.op === 'rename') {
    if (
      typeof value.destinationPath !== 'string' ||
      value.destinationPath.length < 1 ||
      value.destinationPath.length > 4096 ||
      !value.destinationPath.startsWith('/')
    )
      return false;
    if (
      typeof value.ifSourceVersionId !== 'string' ||
      !value.ifSourceVersionId ||
      value.ifSourceVersionId.length > 128
    )
      return false;
    if (
      !(
        value.ifDestinationVersionId === null ||
        (typeof value.ifDestinationVersionId === 'string' &&
          value.ifDestinationVersionId.length > 0 &&
          value.ifDestinationVersionId.length <= 128)
      )
    )
      return false;
    if (
      typeof value.operationId !== 'string' ||
      !value.operationId ||
      value.operationId.length > 128
    )
      return false;
  }
  if (
    value.op === 'unlink' &&
    (typeof value.ifVersionId !== 'string' || !value.ifVersionId || value.ifVersionId.length > 128)
  )
    return false;
  if (
    value.op === 'restore' &&
    (typeof value.versionId !== 'string' || !UUID_PATTERN.test(value.versionId))
  )
    return false;
  if (
    (value.op === 'list' || value.op === 'trash') &&
    value.cursor !== undefined &&
    (typeof value.cursor !== 'string' || value.cursor.length > 4096)
  )
    return false;
  return true;
}

async function waitForChild(child: ChildProcess, timeoutMs: number): Promise<MacMountExit> {
  const stdioClosed = child.stdio.every((stream) => stream == null || stream.closed);
  if ((child.exitCode !== null || child.signalCode !== null) && stdioClosed) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return await new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error('Finder helper did not stop')), timeoutMs);
    timer.unref();
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

async function removeOwnedAlias(ownership: AliasOwnership | undefined): Promise<void> {
  if (!ownership) return;
  try {
    const current = await lstat(ownership.path);
    if (!current.isSymbolicLink() || current.dev !== ownership.dev || current.ino !== ownership.ino)
      return;
    if (resolve(dirname(ownership.path), await readlink(ownership.path)) !== ownership.target)
      return;
    const confirmed = await lstat(ownership.path);
    if (
      !confirmed.isSymbolicLink() ||
      confirmed.dev !== ownership.dev ||
      confirmed.ino !== ownership.ino
    )
      return;
    await unlink(ownership.path);
  } catch {
    // Cleanup is best effort; never remove a path that no longer matches our symlink.
  }
}

async function prepareAlias(
  requestedPath: string,
  actualPath: string,
): Promise<AliasOwnership | undefined> {
  if (requestedPath === actualPath) return undefined;
  try {
    await symlink(actualPath, requestedPath, 'dir');
    const created = await lstat(requestedPath);
    return { path: requestedPath, target: actualPath, dev: created.dev, ino: created.ino };
  } catch (error) {
    if (!isRecord(error) || error.code !== 'EEXIST') throw error;
    const current = await lstat(requestedPath);
    if (
      !current.isSymbolicLink() ||
      resolve(dirname(requestedPath), await readlink(requestedPath)) !== actualPath
    ) {
      // permanent: the background job stops retrying until the user frees the path.
      throw Object.assign(new Error('Requested mountpoint is already occupied'), {
        permanent: true,
      });
    }
    return undefined;
  }
}

async function readHelperPath(setup: FinderSetupDeps, signal?: AbortSignal): Promise<string> {
  const configured = process.env.AGENT_DRIVE_FINDER_HELPER;
  // The terminal `mount` already tried any update before starting the background job; the job
  // never repeats that download (it could outlast the job's startup wait).
  if (configured === undefined)
    return await ensureFinderHelper(setup, signal, {
      upgrade: process.env.AGENT_DRIVE_MOUNT_JOB !== '1',
    });
  const helper = configured;
  if (!isAbsolute(helper)) throw new Error('Finder helper override must be an absolute path');
  const normalized = resolve(helper);
  const metadata = await stat(normalized).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(
      `The Finder helper set in AGENT_DRIVE_FINDER_HELPER was not found: ${normalized}.`,
    );
  });
  if (!metadata.isFile()) throw new Error('Finder helper is not a regular file');
  await access(normalized, constants.X_OK);
  return normalized;
}

/**
 * Owner-controlled helper teardown. stdin EOF is the helper's graceful
 * shutdown, so the pipe is ended first and given a bounded window before
 * signals escalate; stdin is never closed anywhere else.
 */
async function stopHelper(child: ChildProcess): Promise<void> {
  const stdin = child.stdin;
  if (stdin && !stdin.destroyed) {
    try {
      stdin.end();
    } catch {
      // The pipe is already closing; signal teardown below still applies.
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    await waitForChild(child, HELPER_STOP_TIMEOUT_MS);
    return;
  } catch {
    // EOF did not stop the helper in time; escalate to signals.
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    try {
      await waitForChild(child, HELPER_STOP_TIMEOUT_MS);
      return;
    } catch {
      child.kill('SIGKILL');
      await waitForChild(child, HELPER_STOP_TIMEOUT_MS).catch(() => undefined);
    }
  }
}

async function receiveHelperPath(
  child: ChildProcess,
  startupDiagnostic: HelperStartupDiagnosticCapture,
  stdinError: () => Error | undefined,
): Promise<string> {
  const stdout = child.stdout;
  if (!stdout) {
    startupDiagnostic.stop();
    throw new Error('Finder helper stdout is unavailable');
  }
  return await new Promise((resolvePath, reject) => {
    let data = '';
    let settled = false;
    const finish = (error?: Error, path?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      startupDiagnostic.stop();
      stdout.removeAllListeners('data');
      stdout.removeAllListeners('end');
      child.removeListener('error', onError);
      child.removeListener('close', onClose);
      if (error) reject(error);
      else resolvePath(path!);
    };
    const onError = (error: Error) => finish(error);
    const pipeNote = () => {
      const failure = stdinError();
      return failure ? ` (helper stdin failed: ${failure.message})` : '';
    };
    const exitedBeforeReady = (code: number | null) => {
      const message = `Finder helper exited before reporting its mount path (code ${code ?? 'unknown'})${pipeNote()}`;
      const diagnostic = startupDiagnostic.read();
      if (!diagnostic) return new Error(message);
      return Object.assign(new Error(`${message}: ${diagnostic.message}`), {
        waitForEnable: diagnostic.waitForEnable,
        extensionDisabled: diagnostic.disabled === true,
        ...(diagnostic.unsupported ? { code: 'EFINDERAPPOLD' } : {}),
      });
    };
    const onClose = (code: number | null) => finish(exitedBeforeReady(code));
    const timer = setTimeout(
      () => finish(new Error(`Finder helper startup timed out${pipeNote()}`)),
      HELPER_START_TIMEOUT_MS,
    );
    timer.unref();
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > 4096)
        return finish(new Error('Finder helper output exceeded its limit'));
      const newline = data.indexOf('\n');
      if (newline < 0) return;
      if (newline !== data.length - 1)
        return finish(new Error('Finder helper returned unexpected output'));
      try {
        const result: unknown = JSON.parse(data.slice(0, newline));
        if (
          !isRecord(result) ||
          typeof result.path !== 'string' ||
          !isAbsolute(result.path) ||
          result.path.includes('\0')
        ) {
          return finish(new Error('Finder helper returned an invalid mount path'));
        }
        if (result.protocolVersion !== HELPER_PROTOCOL_VERSION) {
          const received = Number.isSafeInteger(result.protocolVersion)
            ? String(result.protocolVersion)
            : 'missing or invalid';
          return finish(
            new Error(
              `Finder helper protocol is incompatible (received ${received}, expected ${HELPER_PROTOCOL_VERSION}); update or reinstall Agent Drive.app.`,
            ),
          );
        }
        finish(undefined, resolve(result.path));
      } catch {
        finish(new Error('Finder helper returned invalid JSON'));
      }
    });
    stdout.once('end', () => {
      void new Promise<MacMountExit>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveExit({ code: child.exitCode, signal: child.signalCode });
        } else {
          child.once('close', (code, signal) => resolveExit({ code, signal }));
        }
      }).then((exit) => finish(exitedBeforeReady(exit.code)));
    });
    child.once('error', onError);
    child.once('close', onClose);
  });
}

export async function startMacMount(options: StartMacMountOptions): Promise<MacMountHandle> {
  if (!options.allDrives && (!options.driveId || options.driveId.length > 256))
    throw new Error('Invalid drive id');
  if (!isAbsolute(options.requestedMountpoint))
    throw new Error('Requested mountpoint must be absolute');
  const requestedPath = resolve(options.requestedMountpoint);
  const setup = options.setup ?? defaultFinderSetupDeps();
  const helper = await readHelperPath(setup, options.signal);
  // A fresh install starts with the extension off; keep retrying (bounded) while the user turns it on.
  const deadline = Date.now() + (options.enableWaitMs ?? ENABLE_WAIT_MS);
  let prompted = false;
  let firstFailure: number | undefined;
  for (;;) {
    throwIfAborted(options.signal);
    try {
      return await startHelper(options, requestedPath, helper);
    } catch (error) {
      throwIfAborted(options.signal);
      if (!isRecord(error) || error.waitForEnable !== true || Date.now() >= deadline) throw error;
      firstFailure ??= Date.now();
      // A just-registered extension is briefly unavailable; ask for Enable only when it is
      // turned off or stays unavailable past the grace period.
      if (
        !prompted &&
        (error.extensionDisabled === true ||
          Date.now() - firstFailure >= (options.enablePromptGraceMs ?? ENABLE_PROMPT_GRACE_MS))
      ) {
        prompted = true;
        setup.progress(ENABLE_PROMPT);
      }
      await delay(options.enableRetryDelayMs ?? ENABLE_RETRY_DELAY_MS, undefined, {
        signal: options.signal,
      }).catch(() => throwIfAborted(options.signal));
    }
  }
}

async function startHelper(
  options: StartMacMountOptions,
  requestedPath: string,
  helper: string,
): Promise<MacMountHandle> {
  const token = randomBytes(32).toString('base64url');
  const server = createServer({ maxHeaderSize: 8 * 1024 }, (request, response) => {
    void handleRequest(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed)
        jsonResponse(response, 500, { error: 'Internal error' });
      else response.destroy();
    });
  });
  let activeRequests = 0;
  const flushOperations = new Map<string, FlushOperation>();
  const latestFlushByHandle = new Map<string, string>();
  const pruneFlushOperations = () => {
    const now = Date.now();
    for (const [operationId, operation] of flushOperations) {
      if (
        operation.result !== undefined &&
        now - (operation.completedAt ?? operation.startedAt) > FLUSH_OPERATION_TTL_MS
      ) {
        flushOperations.delete(operationId);
        if (latestFlushByHandle.get(operation.handleId) === operationId)
          latestFlushByHandle.delete(operation.handleId);
      }
    }
    while (flushOperations.size >= MAX_FLUSH_OPERATIONS) {
      const completed = [...flushOperations].find(
        ([, operation]) => operation.result !== undefined,
      );
      if (!completed) break;
      const [operationId, operation] = completed;
      flushOperations.delete(operationId);
      if (latestFlushByHandle.get(operation.handleId) === operationId)
        latestFlushByHandle.delete(operation.handleId);
    }
  };
  const responseForFlushOperation = (id: string | number, operation: FlushOperation) => {
    if (operation.result === undefined)
      return { id, ok: true, pending: true, operationId: operation.operationId };
    return { ...(operation.result as Record<string, unknown>), id };
  };
  const startFinalizeWriteOperation = (rpc: Record<string, unknown>) => {
    const handleId = rpc.handleId as string;
    const requestedOperationId = rpc.operationId as string;
    pruneFlushOperations();
    const requested = flushOperations.get(requestedOperationId);
    if (requested) {
      if (requested.handleId !== handleId) return { id: rpc.id, ok: false, errno: 'EINVAL' };
      return responseForFlushOperation(rpc.id as string | number, requested);
    }
    const currentId = latestFlushByHandle.get(handleId);
    const current = currentId ? flushOperations.get(currentId) : undefined;
    if (
      current &&
      (current.result === undefined || (current.result as { ok?: unknown }).ok === true)
    )
      return responseForFlushOperation(rpc.id as string | number, current);
    if (current) latestFlushByHandle.delete(handleId);
    if (
      [...flushOperations.values()].filter((operation) => operation.result === undefined).length >=
      MAX_PENDING_FINALIZATIONS
    )
      return { id: rpc.id, ok: false, errno: 'EBUSY', mutationOutcome: 'notSubmitted' };
    pruneFlushOperations();
    if (flushOperations.size >= MAX_FLUSH_OPERATIONS)
      return { id: rpc.id, ok: false, errno: 'EBUSY', mutationOutcome: 'notSubmitted' };

    const operation: FlushOperation = {
      handleId,
      operationId: requestedOperationId,
      startedAt: Date.now(),
    };
    flushOperations.set(operation.operationId, operation);
    latestFlushByHandle.set(handleId, operation.operationId);
    void Promise.resolve()
      .then(() => options.dispatch(rpc))
      .then(
        (result) => {
          const validResult =
            isRecord(result) && result.id === rpc.id && typeof result.ok === 'boolean';
          const encodedResult = validResult ? JSON.stringify(result) : '';
          const settledResult =
            validResult && Buffer.byteLength(encodedResult) <= MAX_RESPONSE_BYTES
              ? result
              : { id: rpc.id, ok: false, errno: validResult ? 'EOVERFLOW' : 'EIO' };
          operation.result = settledResult;
          operation.completedAt = Date.now();
        },
        () => {
          operation.result = { id: rpc.id, ok: false, errno: 'EIO' };
          operation.completedAt = Date.now();
        },
      );
    return responseForFlushOperation(rpc.id as string | number, operation);
  };
  const flushStatus = (id: string | number, handleId: string, operationId: string) => {
    pruneFlushOperations();
    const operation = flushOperations.get(operationId);
    if (!operation || operation.handleId !== handleId)
      return { id, ok: false, errno: 'ESTALE', mutationOutcome: 'unknown', operationId };
    return responseForFlushOperation(id, operation);
  };
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const port = (server.address() as { port: number } | null)?.port;
    const expectedHost = port === undefined ? '' : `127.0.0.1:${port}`;
    if (request.headers.host !== expectedHost)
      return jsonResponse(response, 403, { error: 'Forbidden' });
    if (request.url !== '/rpc') return jsonResponse(response, 404, { error: 'Not found' });
    if (request.method !== 'POST')
      return jsonResponse(response, 405, { error: 'Method not allowed' });
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${expectedHost}`)
      return jsonResponse(response, 403, { error: 'Forbidden' });
    if (!safeEqual(`Bearer ${token}`, request.headers.authorization))
      return jsonResponse(response, 401, { error: 'Unauthorized' });
    if (
      request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
    ) {
      return jsonResponse(response, 415, { error: 'Unsupported media type' });
    }
    if (activeRequests >= MAX_CONCURRENT_REQUESTS)
      return jsonResponse(response, 429, { error: 'Too many requests' });
    activeRequests += 1;
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('Request timed out')));
    let rpcId: string | number | undefined;
    try {
      const body = await readLimited(request);
      let rpc: unknown;
      try {
        rpc = JSON.parse(body.toString('utf8'));
      } catch {
        return jsonResponse(response, 400, { error: 'Invalid JSON' });
      }
      if (!validRpcRequest(rpc)) return jsonResponse(response, 400, { error: 'Invalid request' });
      if (rpc.op !== 'write' && body.byteLength > MAX_METADATA_BODY_BYTES) {
        return jsonResponse(response, 413, { error: 'Request too large' });
      }
      rpcId = rpc.id as string | number;
      if (rpc.op === 'flushStatus') {
        return jsonResponse(
          response,
          200,
          flushStatus(rpc.id as string | number, rpc.handleId as string, rpc.operationId as string),
        );
      }
      if (rpc.op === 'finalizeWrite')
        return jsonResponse(response, 200, startFinalizeWriteOperation(rpc));
      if (
        ['write', 'truncate', 'completeWrite', 'release', 'closeWrite'].includes(rpc.op as string)
      ) {
        const currentId = latestFlushByHandle.get(rpc.handleId as string);
        const current = currentId ? flushOperations.get(currentId) : undefined;
        if (current) latestFlushByHandle.delete(rpc.handleId as string);
      }
      const controller = new AbortController();
      const cancel = () =>
        controller.abort(
          Object.assign(new Error('RPC client disconnected'), { code: 'ECANCELED' }),
        );
      request.once('aborted', cancel);
      response.once('close', () => {
        if (!response.writableEnded) cancel();
      });
      let timeout: NodeJS.Timeout | undefined;
      let dispatchResult: unknown;
      try {
        dispatchResult = await Promise.race([
          options.dispatch(rpc, controller.signal),
          new Promise((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
              once: true,
            });
          }),
          new Promise((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort(Object.assign(new Error('RPC timed out'), { code: 'ETIMEDOUT' }));
            }, REQUEST_TIMEOUT_MS);
            timeout.unref();
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
        request.removeListener('aborted', cancel);
      }
      const result = dispatchResult;
      if (!isRecord(result) || result.id !== rpc.id || typeof result.ok !== 'boolean') {
        return jsonResponse(response, 502, { error: 'Invalid dispatcher response' });
      }
      const encoded = JSON.stringify(result);
      if (Buffer.byteLength(encoded) > MAX_RESPONSE_BYTES)
        return jsonResponse(response, 502, { error: 'Response too large' });
      jsonResponse(response, 200, result);
    } catch (error) {
      const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
      if (response.destroyed) return;
      if (status === 413) {
        response.shouldKeepAlive = false;
        response.setHeader('connection', 'close');
        response.once('finish', () => request.destroy());
        jsonResponse(response, status, { error: 'Request too large' });
      } else if (status !== undefined) jsonResponse(response, status, { error: 'Request failed' });
      else {
        if (rpcId !== undefined) {
          const errno = isRecord(error) && typeof error.code === 'string' ? error.code : 'EIO';
          jsonResponse(response, 200, {
            id: rpcId,
            ok: false,
            errno: /^[A-Z0-9_]{1,32}$/.test(errno) ? errno : 'EIO',
          });
        } else {
          jsonResponse(response, 500, { error: 'RPC failed' });
        }
      }
    } finally {
      activeRequests -= 1;
    }
  };
  server.headersTimeout = 10_000;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      server.removeListener('error', reject);
      resolveListen();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw new Error('Could not bind Finder RPC server');
  }
  const child = spawn(helper, [options.allDrives ? 'connect-drives' : 'connect'], {
    env: childEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });
  const safeStartupDiagnostic = collectSafeHelperStartupDiagnostic(child);
  let childExit: MacMountExit | undefined;
  const exitPromise = new Promise<MacMountExit>((resolveExit) => {
    child.once('error', () => {
      childExit = { code: null, signal: null };
      resolveExit(childExit);
    });
    child.once('close', (code, signal) => {
      childExit = { code, signal };
      resolveExit(childExit);
    });
  });
  // The helper treats stdin EOF as its shutdown signal, so an early EPIPE or a
  // closed pipe must land in startup diagnostics — never as an unhandled error.
  let helperStdinError: Error | undefined;
  child.stdin?.on('error', (error) => {
    helperStdinError = error;
  });
  const startup =
    JSON.stringify(
      options.allDrives
        ? { port: address.port, token }
        : { driveId: options.driveId, port: address.port, token },
    ) + '\n';
  child.stdin?.write(startup);

  let actualPath: string;
  let alias: AliasOwnership | undefined;
  try {
    actualPath = await receiveHelperPath(child, safeStartupDiagnostic, () => helperStdinError);
    const actualMetadata = await stat(actualPath);
    if (!actualMetadata.isDirectory()) throw new Error('Finder helper path is not a directory');
    alias = await prepareAlias(requestedPath, actualPath);
  } catch (error) {
    await stopHelper(child);
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  return {
    actualPath,
    requestedPath,
    ...(alias ? { createdAlias: { dev: alias.dev, ino: alias.ino } } : {}),
    waitForExit: async () => childExit ?? (await exitPromise),
    refreshFinder: () => {
      // Only the new helper reads commands; the 0.3.1 helper stops on any input.
      if (options.allDrives && child.stdin?.writable) child.stdin.write('refresh\n');
    },
    close: async () => {
      closePromise ??= (async () => {
        await stopHelper(child);
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          server.closeAllConnections();
        });
        await removeOwnedAlias(alias);
      })();
      await closePromise;
    },
  };
}
