// Client for cloud sandboxes: the /api/v1/sandboxes routes, the drive-key handoff, and the WebSocket
// session protocol of ad-sandboxd (infra/sandbox-image/daemon/ad-sandboxd.mjs). Like mcp-server.ts,
// it reads no config, credentials or environment: callers pass in the client and the drive key.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import type { ReadStream, WriteStream } from 'node:tty';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentDriveApiError, validateUrl, type AgentDriveClient } from './client.js';
import { sealDriveKey, type SealedDriveKey } from './seal.js';

export const MIN_TTL_SEC = 60;
export const MAX_TTL_SEC = 86_400;
export const DEFAULT_EXEC_SEC = 300;
export const MAX_EXEC_SEC = 900;
/** Same rule as sandboxName() in apps/web/src/sandboxes/policy.ts; keep in sync. */
export const SANDBOX_NAME = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/u;

export type SandboxStatus =
  | 'creating'
  | 'starting'
  | 'awaiting_seal'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'error'
  | 'revoked'
  | 'deleting';

export type Sandbox = {
  id: string;
  name: string;
  status: SandboxStatus;
  errorCode: string | null;
  errorMessage: string | null;
  agentId: string;
  drive: { id: string; name: string } | null;
  mountPath: string | null;
  readOnly: boolean | null;
  writePaths: string[] | null;
  dedicatedDrive: boolean | null;
  keyMode: string;
  size: string;
  bootPublicKey?: string | null;
  mountHealth: string;
  mountHealthUpdatedAt: string | null;
  pendingUploads: number;
  conflicts: string[];
  idleTimeoutSec: number;
  expiresAt: string | null;
  runningSince: string | null;
  lastActiveAt: string | null;
  createdAt: string;
};

export type SandboxUsage = {
  periodMonth: string;
  hoursUsed: number;
  hoursLimit: number;
  concurrent: number;
  maxConcurrent: number;
};

export type CreateSandboxInput = {
  name: string;
  driveId?: string;
  newDrive?: {
    driveId: string;
    name: string;
    accountKeyId: string;
    sealedAccountSlot: SealedDriveKey;
  };
  readOnly?: boolean;
  writePath?: string;
  ttlSec?: number;
  idleTimeoutSec?: number;
  /** Sends the drive key itself, which the service stores encrypted by KMS. */
  keyMode?: 'unattended_bundle';
  unattendedDriveKey?: string;
};

export type DeleteSandboxResult = { id: string; deleted: boolean; status?: string };
export type SandboxTicket = { url: string; token: string };
export type ExecResult = { exitCode: number; signal: string | null; timedOut: boolean };

/** A failure of the sandbox itself or of its connection. Messages are safe to show. */
export class SandboxError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'sandbox_not_ready'
      | 'sandbox_failed'
      | 'sandbox_disconnected'
      | 'sandbox_exec_failed',
    message: string,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

// ------------------------------------------------------------------ input and output helpers

/** `30m`, `2h` or whole seconds, from 60 seconds to 24 hours. */
export function parseTtl(value: string): number {
  const match = /^(\d{1,6})([mh]?)$/u.exec(value.trim());
  const unit = match?.[2] === 'h' ? 3600 : match?.[2] === 'm' ? 60 : 1;
  const seconds = match ? Number(match[1]) * unit : NaN;
  if (!(seconds >= MIN_TTL_SEC && seconds <= MAX_TTL_SEC))
    throw new Error('--ttl must be 30m, 2h or a number of seconds, from 60 seconds to 24 hours.');
  return seconds;
}

/**
 * The shell command line for `exec -- ARGS...`. One argument is already a command line
 * (`-- 'npm ci && npm test'`); several are quoted, so each reaches the program unchanged.
 */
export function commandLine(args: string[]): string {
  if (args.length === 1) return args[0]!;
  return args
    .map((arg) => (/^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`))
    .join(' ');
}

const isUnattended = (sandbox: Sandbox) => sandbox.keyMode === 'unattended_bundle';

/** What an agent or user is shown: everything but the key of the current boot. */
export function sandboxView(sandbox: Sandbox): Omit<Sandbox, 'bootPublicKey'> {
  const view = { ...sandbox };
  delete view.bootPublicKey;
  return view;
}

/**
 * URLs, then Agent Drive keys and bundles of any length, then anything long enough to be a token or
 * UUID, then Fly machine IDs. No pattern needs a word boundary: a secret can follow `_`, a digit or
 * the `m` of a terminal color code. The scheme length is capped so long input stays linear.
 */
export function redactText(value: string): string {
  return value
    .replace(/[a-z][a-z0-9+.-]{0,31}:\/\/\S+/giu, '[redacted]')
    .replace(/adk_[\w-]+|adcred1\.\S+/gu, '[redacted]')
    .replace(/[\w.-]{32,}/gu, '[redacted]')
    .replace(/[0-9a-f]{14,}/giu, '[redacted]');
}

/**
 * Diagnostics that are safe to paste into a support ticket. The fields are chosen one by one, so a
 * field added to the API later stays out until it is listed here.
 */
export function redactSandbox(sandbox: Sandbox, usage?: SandboxUsage): Record<string, unknown> {
  // The service may leave out a field or send another type than declared.
  const text = (value: string | null | undefined) =>
    value == null ? null : redactText(String(value));
  return {
    name: text(sandbox.name),
    status: text(sandbox.status),
    errorCode: text(sandbox.errorCode),
    errorMessage: text(sandbox.errorMessage),
    readOnly: sandbox.readOnly,
    dedicatedDrive: sandbox.dedicatedDrive,
    keyMode: text(sandbox.keyMode),
    size: text(sandbox.size),
    mountHealth: text(sandbox.mountHealth),
    mountHealthUpdatedAt: text(sandbox.mountHealthUpdatedAt),
    pendingUploads: sandbox.pendingUploads,
    conflictCount: sandbox.conflicts.length,
    idleTimeoutSec: sandbox.idleTimeoutSec,
    expiresAt: text(sandbox.expiresAt),
    runningSince: text(sandbox.runningSince),
    lastActiveAt: text(sandbox.lastActiveAt),
    createdAt: text(sandbox.createdAt),
    ...(usage
      ? { hoursUsed: usage.hoursUsed, hoursLimit: usage.hoursLimit, concurrent: usage.concurrent }
      : {}),
  };
}

/** Drive names and paths come from other agents, so control characters never reach a terminal. */
const printable = (value: unknown) => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, '?');

function columns(rows: string[][]): string {
  const widths = rows[0]!.map((_, index) => Math.max(...rows.map((row) => row[index]!.length)));
  return rows
    .map(
      (row) =>
        `${row
          .map((cell, index) => cell.padEnd(widths[index]!))
          .join('  ')
          .trimEnd()}\n`,
    )
    .join('');
}

/** One `label  value` line per field; empty fields are left out. */
export function formatFields(fields: Record<string, unknown>): string {
  return columns(
    Object.entries(fields)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([label, value]) => [label, printable(value)]),
  );
}

const usageLine = (usage: SandboxUsage) =>
  `${usage.hoursUsed} of ${usage.hoursLimit} hours used in ${usage.periodMonth}, ${usage.concurrent} of ${usage.maxConcurrent} running`;

export function formatSandbox(sandbox: Sandbox, usage?: SandboxUsage): string {
  const { drive, conflicts, writePaths } = sandbox;
  return formatFields({
    name: sandbox.name,
    status: sandbox.status,
    error:
      sandbox.errorCode && [sandbox.errorCode, sandbox.errorMessage].filter(Boolean).join(': '),
    id: sandbox.id,
    drive: drive && `${drive.name} (${drive.id})`,
    'drive mount': `${sandbox.mountPath ?? '/drive'} (${sandbox.mountHealth})`,
    'writable paths': sandbox.readOnly ? 'none (read-only)' : writePaths?.join(', '),
    'pending uploads': sandbox.pendingUploads,
    conflicts: conflicts.length ? conflicts.join(', ') : null,
    'idle timeout': `${sandbox.idleTimeoutSec} seconds`,
    'unattended wake': isUnattended(sandbox) ? 'on' : 'off',
    'running since': sandbox.runningSince,
    'deleted at': sandbox.expiresAt,
    created: sandbox.createdAt,
    usage: usage && usageLine(usage),
  });
}

export function formatSandboxList(items: Sandbox[], usage: SandboxUsage): string {
  if (!items.length)
    return `No sandboxes. Create one with \`agent-drive sandbox create NAME\`.\n${printable(usageLine(usage))}\n`;
  return `${columns([
    ['NAME', 'STATUS', 'DRIVE', 'MOUNT', 'PENDING', 'EXPIRES'],
    ...items.map((item) =>
      [
        item.name,
        item.status,
        item.drive?.name ?? '-',
        item.mountHealth,
        item.pendingUploads,
        item.expiresAt ?? 'never',
      ].map(printable),
    ),
  ])}${printable(usageLine(usage))}\n`;
}

/** The next step for an API refusal, or undefined when the server's message already says it. */
export function sandboxErrorHint(error: AgentDriveApiError): string | undefined {
  if (error.code === 'permission_denied')
    return /creating a drive/iu.test(error.message)
      ? 'Create the sandbox with its own drive in the console, or use an API key with the manage scope.'
      : 'The API key needs the delegate scope and all the access the sandbox gets, or the manage scope. Run `agent-drive login --name <name>` again and tick "Let this agent add other agents to its drives" on the approval page.';
  if (error.detail === 'unsaved_uploads') {
    const { pendingUploads = 0, conflicts = [] } = error;
    if (!pendingUploads && !conflicts.length)
      return 'The sandbox stopped before it confirmed that every file was uploaded. Wake it to save them, or delete with --force (MCP: force) to discard them.';
    return `Pending uploads: ${pendingUploads}. Conflicts: ${conflicts.length ? conflicts.map(printable).join(', ') : 'none'}. Keep the sandbox running until they are saved, or delete with --force (MCP: force) to discard them.`;
  }
  if (error.detail === 'concurrency_limit_exceeded')
    return 'See what is running with `agent-drive sandbox ls`, then stop one with `agent-drive sandbox stop NAME`.';
  if (error.detail === 'client_seal_required')
    return 'Run `agent-drive sandbox wake NAME` on a machine that has the drive key, or turn on unattended wake there with `agent-drive sandbox unattended NAME on`.';
  if (error.code === 'conflict' && /wake it/iu.test(error.message))
    return 'Run `agent-drive sandbox wake NAME`.';
  if (error.code === 'validation_error' && /ttlSec/u.test(error.message))
    return 'An API key without the manage scope must set a lifetime, for example --ttl 2h (MCP: ttlSec).';
  return undefined;
}

// ------------------------------------------------------------------ WebSocket sessions

type SessionOptions = {
  /** Read when the connection opens, so a terminal's size is current. */
  start: () => Record<string, unknown>;
  onOpen?: (socket: WebSocket) => void;
  onOutput: (bytes: Uint8Array) => void;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
};

/** Runs one command or shell and resolves with how it ended. The ticket is never in an error. */
function runSession(ticket: SandboxTicket, options: SessionOptions) {
  const { signal } = options;
  signal?.throwIfAborted();
  // wss, or ws to this machine only; the same rule as for the API itself.
  validateUrl(ticket.url.replace(/^ws/u, 'http'), true);
  if (!/^[\w.-]{1,2048}$/u.test(ticket.token))
    throw new SandboxError('sandbox_disconnected', 'The sandbox connection ticket is invalid.');
  return new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    // The ticket travels as a subprotocol because URLs end up in proxy logs.
    const socket = new WebSocket(ticket.url, `ad-ticket.${ticket.token}`);
    socket.binaryType = 'arraybuffer';
    let opened = false;
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.close();
      action();
    };
    const fail = (code: SandboxError['code'], message: string) =>
      settle(() => reject(new SandboxError(code, message)));
    const onAbort = () => settle(() => reject(signal!.reason));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = options.timeoutMs
      ? setTimeout(
          () => fail('sandbox_disconnected', 'The sandbox did not answer in time.'),
          options.timeoutMs,
        )
      : undefined;

    socket.addEventListener('open', () => {
      if (settled) return;
      opened = true;
      try {
        socket.send(JSON.stringify(options.start()));
        options.onOpen?.(socket);
      } catch (error) {
        settle(() => reject(error));
      }
    });
    // ponytail: the built-in WebSocket cannot be paused, so output that the caller writes slower
    // than it arrives waits in memory; a client with flow control would fix that.
    socket.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
      if (settled) return;
      if (data instanceof ArrayBuffer) return options.onOutput(new Uint8Array(data));
      let frame: { type?: unknown; code?: unknown; signal?: unknown } | null;
      try {
        frame = JSON.parse(String(data)) as typeof frame;
      } catch {
        return fail('sandbox_disconnected', 'The sandbox sent an invalid reply.');
      }
      if (frame?.type === 'exit') {
        const code = typeof frame.code === 'number' ? frame.code : null;
        const ended = typeof frame.signal === 'string' ? frame.signal : null;
        settle(() => resolve({ code, signal: ended }));
      } else if (frame?.type === 'error')
        fail('sandbox_exec_failed', 'The sandbox could not start the command.');
    });
    // An `error` event is always followed by `close`, and says nothing more.
    socket.addEventListener('close', ({ code }) =>
      fail(
        'sandbox_disconnected',
        !opened
          ? 'Could not connect to the sandbox. Check `agent-drive sandbox status NAME` and try again.'
          : code === 1001 || code === 1011
            ? 'The sandbox stopped before the command finished.'
            : 'The connection to the sandbox closed before the command finished.',
      ),
    );
  });
}

/** Keeps the end of the output, where errors are, within `maxBytes`. */
export function outputTail(maxBytes: number) {
  let kept = Buffer.alloc(0);
  let truncated = false;
  return {
    write(bytes: Uint8Array) {
      kept = Buffer.concat([kept, bytes]);
      if (kept.length <= maxBytes) return;
      truncated = true;
      kept = kept.subarray(kept.length - maxBytes);
    },
    result: () => ({ output: kept.toString('utf8'), truncated }),
  };
}

// ------------------------------------------------------------------ client

export type SandboxClientOptions = {
  pollMs?: number;
  /** How long create and wake wait for the sandbox to run. */
  waitMs?: number;
  signal?: AbortSignal;
};

/** A network failure, a busy server or a server fault: the next poll may succeed. */
const transient = (error: unknown) =>
  error instanceof AgentDriveApiError
    ? error.status === 429 || error.status >= 500
    : error instanceof TypeError;

export class SandboxClient {
  private readonly pollMs: number;
  private readonly waitMs: number;
  private readonly signal: AbortSignal | undefined;

  constructor(
    private readonly client: AgentDriveClient,
    options: SandboxClientOptions = {},
  ) {
    this.pollMs = options.pollMs ?? 1000;
    this.waitMs = options.waitMs ?? 180_000;
    this.signal = options.signal;
  }

  private request<T>(path: string, method = 'GET', body?: unknown, headers?: HeadersInit) {
    return this.client.request<T>(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(headers ? { headers } : {}),
      ...(this.signal ? { signal: this.signal } : {}),
    });
  }

  private async post(id: string, action: string, body?: unknown) {
    const path = `sandboxes/${encodeURIComponent(id)}/${action}`;
    return (await this.request<{ sandbox: Sandbox }>(path, 'POST', body)).sandbox;
  }

  /** Safe to repeat after a lost reply: every attempt carries the same Idempotency-Key. */
  async create(input: CreateSandboxInput): Promise<Sandbox> {
    const headers = { 'idempotency-key': randomUUID() };
    for (let attempt = 1; ; attempt += 1) {
      try {
        return (await this.request<{ sandbox: Sandbox }>('sandboxes', 'POST', input, headers))
          .sandbox;
      } catch (error) {
        if (!(error instanceof TypeError) || attempt >= 3) throw error;
        await sleep(this.pollMs * attempt, undefined, { signal: this.signal });
      }
    }
  }

  /** All sandboxes this key can see. */
  async list(): Promise<{ items: Sandbox[]; usage: SandboxUsage }> {
    const items: Sandbox[] = [];
    const seen = new Set<string>();
    for (let cursor: string | null = null; ; ) {
      const query = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
      const page: { items: Sandbox[]; nextCursor: string | null; usage: SandboxUsage } =
        await this.request(`sandboxes?${query}`);
      items.push(...page.items);
      // A cursor that comes back would repeat its pages forever.
      if (!page.nextCursor || seen.has(page.nextCursor)) return { items, usage: page.usage };
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  async get(id: string) {
    return this.request<{ sandbox: Sandbox; usage: SandboxUsage }>(
      `sandboxes/${encodeURIComponent(id)}`,
    );
  }

  async byName(name: string): Promise<Sandbox> {
    const found = (await this.list()).items.find((item) => item.name === name);
    if (found) return found;
    throw new SandboxError(
      'not_found',
      `There is no sandbox named "${printable(name)}". Run \`agent-drive sandbox ls\` to list them.`,
    );
  }

  async seal(id: string, sealed: SealedDriveKey) {
    return this.post(id, 'seal', sealed);
  }

  async connect(id: string, mode: 'shell' | 'exec') {
    const path = `sandboxes/${encodeURIComponent(id)}/connect`;
    return this.request<SandboxTicket>(path, 'POST', { mode });
  }

  async stop(id: string) {
    return this.post(id, 'stop');
  }

  /** Only starts the machine; `ensureRunning` also hands it the drive key. */
  async wake(id: string, unattended = false) {
    return this.post(id, 'wake', unattended ? { unattended } : undefined);
  }

  /** Stores the drive key with the service so the sandbox can wake alone; null deletes it. */
  async setUnattended(id: string, driveKey: string | null) {
    if (driveKey !== null) return this.post(id, 'unattended', { driveKey });
    const path = `sandboxes/${encodeURIComponent(id)}/unattended`;
    return (await this.request<{ sandbox: Sandbox }>(path, 'DELETE')).sandbox;
  }

  async revoke(id: string) {
    return this.post(id, 'revoke');
  }

  async delete(id: string, force = false) {
    return this.request<DeleteSandboxResult>(
      `sandboxes/${encodeURIComponent(id)}?force=${force}`,
      'DELETE',
    );
  }

  /**
   * Hands the drive key to a booting sandbox, sealed to the key pair of that boot, and waits until
   * /drive is mounted. Without a key it only waits, for a sandbox that unlocks itself.
   *
   * It seals to the first boot key only: a second one is a boot nobody here asked for, or a key
   * that was swapped on the way. Same rule as sealWhenReady() in apps/web/src/console/sandboxes.ts.
   */
  async unlock(sandbox: Sandbox, driveKey: string | null): Promise<Sandbox> {
    const { id, name } = sandbox;
    const deadline = Date.now() + this.waitMs;
    let pinned: string | undefined;
    let delivered = false;
    for (let current = sandbox; ; ) {
      const { status, bootPublicKey } = current;
      if (status === 'running') return current;
      if (!['creating', 'starting', 'awaiting_seal'].includes(status))
        throw new SandboxError(
          'sandbox_failed',
          status === 'error'
            ? `Sandbox "${name}" failed to start (${printable(current.errorCode ?? 'unknown error')}). Try \`agent-drive sandbox wake ${name}\`, or remove it with \`agent-drive sandbox rm ${name}\`.`
            : `Sandbox "${name}" is ${status}.`,
        );
      if (!current.drive)
        throw new SandboxError('sandbox_failed', `The drive of sandbox "${name}" was deleted.`);
      if (driveKey !== null && status === 'awaiting_seal' && bootPublicKey) {
        // Pinned before the first try, because a seal whose reply was lost may have arrived.
        pinned ??= bootPublicKey;
        if (bootPublicKey !== pinned)
          throw new SandboxError(
            'sandbox_failed',
            `Sandbox "${name}" restarted while it was starting, so its drive key was not sent again. Run \`agent-drive sandbox wake ${name}\` to try again.`,
          );
      }
      if (driveKey !== null && pinned && status === 'awaiting_seal' && !delivered) {
        const sealed = await sealDriveKey(pinned, current.drive.id, driveKey);
        try {
          await this.seal(id, sealed);
          delivered = true;
        } catch (error) {
          // A conflict means it booted again or another client was faster; the next poll tells.
          if (!transient(error) && !(error instanceof AgentDriveApiError && error.status === 409))
            throw error;
        }
      }
      if (Date.now() >= deadline)
        throw new SandboxError(
          'sandbox_not_ready',
          `Sandbox "${name}" is still starting. Run \`agent-drive sandbox wake ${name}\` to keep waiting, or \`agent-drive sandbox rm ${name}\` to remove it.`,
        );
      await sleep(this.pollMs, undefined, { signal: this.signal });
      try {
        current = (await this.get(id)).sandbox;
      } catch (error) {
        if (!transient(error)) throw error;
      }
    }
  }

  /**
   * Wakes a stopped sandbox, or finishes a start that was interrupted. The key is looked up first,
   * so nothing starts that could not be unlocked. An unattended sandbox needs no key from here.
   */
  async ensureRunning(
    sandbox: Sandbox,
    driveKeyFor: (driveId: string) => Promise<string>,
  ): Promise<Sandbox> {
    if (sandbox.status === 'running') return sandbox;
    if (!sandbox.drive)
      throw new SandboxError(
        'sandbox_failed',
        `The drive of sandbox "${sandbox.name}" was deleted.`,
      );
    // One that already waits for a key may have booted before unattended wake was turned on.
    const alone = isUnattended(sandbox) && sandbox.status !== 'awaiting_seal';
    const driveKey = alone ? null : await driveKeyFor(sandbox.drive.id);
    const booting = ['creating', 'starting', 'awaiting_seal'].includes(sandbox.status);
    return this.unlock(booting ? sandbox : await this.wake(sandbox.id, alone), driveKey);
  }

  /** Runs one command as the `agent` user in /workspace. Its stdin is empty. */
  async exec(
    id: string,
    command: string,
    options: { timeoutSec?: number; onOutput: (bytes: Uint8Array) => void },
  ): Promise<ExecResult> {
    const { timeoutSec = DEFAULT_EXEC_SEC, onOutput } = options;
    if (!command.trim()) throw new Error('The command must not be empty.');
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_EXEC_SEC)
      throw new Error(`The timeout must be from 1 to ${MAX_EXEC_SEC} seconds.`);
    const ticket = await this.connect(id, 'exec');
    const started = Date.now();
    const { code, signal } = await runSession(ticket, {
      start: () => ({ type: 'exec', command, timeoutSec }),
      // An empty frame is end of input, so a command that reads stdin does not wait for it.
      onOpen: (socket) => socket.send(new Uint8Array(0)),
      onOutput,
      signal: this.signal,
      timeoutMs: (timeoutSec + 30) * 1000,
    });
    // The daemon ends a command that ran too long with SIGKILL and does not say why.
    const timedOut = signal === 'SIGKILL' && Date.now() - started >= timeoutSec * 1000;
    const signalNumber = constants.signals[signal as NodeJS.Signals] ?? 0;
    // 124 for a timeout and 128 + N for a signal, as timeout(1) and shells report them.
    return { exitCode: timedOut ? 124 : (code ?? 128 + signalNumber), signal, timedOut };
  }

  /** An interactive terminal. The sandbox keeps the session when the connection drops. */
  async shell(id: string, terminal: { stdin: ReadStream; stdout: WriteStream }): Promise<number> {
    const { stdin, stdout } = terminal;
    if (!stdin.isTTY || !stdout.isTTY)
      throw new Error('`sandbox shell` needs a terminal. Use `sandbox exec` in scripts.');
    const ticket = await this.connect(id, 'shell');
    const size = () => ({ cols: stdout.columns, rows: stdout.rows });
    const wasRaw = stdin.isRaw;
    let onData: ((bytes: Uint8Array<ArrayBuffer>) => void) | undefined;
    let onResize: (() => void) | undefined;
    const restore = () => {
      if (onData) stdin.off('data', onData);
      if (onResize) stdout.off('resize', onResize);
      process.off('exit', restore);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };
    try {
      const { code } = await runSession(ticket, {
        start: () => ({ type: 'exec', ...size() }),
        onOpen: (socket) => {
          onData = (bytes) => socket.send(bytes);
          // Node raises `resize` for SIGWINCH.
          onResize = () => socket.send(JSON.stringify({ type: 'resize', ...size() }));
          process.on('exit', restore);
          stdin.setRawMode(true);
          stdin.on('data', onData);
          stdout.on('resize', onResize);
          stdin.resume();
        },
        onOutput: (bytes) => stdout.write(bytes),
        signal: this.signal,
      });
      return code ?? 1;
    } catch (error) {
      // The remote side did not end the session, so undo the modes it may have left on: alternate
      // screen, hidden cursor, mouse reporting, bracketed paste and colors.
      if (onData) stdout.write('\x1b[?1049l\x1b[?25h\x1b[?1000;1002;1003;1006;2004l\x1b[0m\r\n');
      throw error;
    } finally {
      restore();
    }
  }
}
