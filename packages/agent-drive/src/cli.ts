#!/usr/bin/env node
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AgentDriveClient, AgentDriveApiError, isValidApiToken, publicOutput } from './client.js';
import { decodeDriveKey, generateDriveKey } from './crypto.js';
import {
  apiErrorLines,
  backupState,
  createdDriveNote,
  keySourceLabel,
  localKeyMap,
  notBackedUpMessage,
  pickCheckDrive,
  runCheck,
} from './check.js';
import {
  BACKUP_HINT,
  confirmCredentials,
  exportCredentials,
  copyDriveKey,
  exportRecoveryFile,
  importCredentials,
  issueCredentials,
  loadConfig,
  reportEnvBackupsInBackground,
  reportKeyBackup,
} from './credentials.js';
import { installSkill, packagedSkillPath } from './skill.js';
import {
  canonicalDriveId,
  configPath,
  DEFAULT_API_URL,
  driveKeyEnvironmentName,
  driveRecordEntry,
  isValidDriveKey,
  isValidKeyBackup,
  keysForOrigin,
  machineName,
  originOf,
  readConfig,
  resolveLoginApiUrl,
  resolveDriveId,
  resolveConnection,
  resolveDriveKey,
  writeConfig,
  type AgentDriveConfig,
} from './config.js';
import {
  autoSealHeldKeys,
  clearAgentOnlyIntent,
  expectedAccountFingerprint,
  heldSealTargets,
  pendingAgentOnlyNames,
  PIN_REQUIRED_HINT,
  recordAgentOnlyDrive,
  recordAgentOnlyIntent,
  sealClientWithDeadline,
  sealDrivesToAccount,
  sealNewDriveToAccount,
  UNKNOWN_TYPE_HINT,
  UNVERIFIED_HINT,
} from './account-seal.js';
import {
  commandLine,
  formatFields,
  formatSandbox,
  formatSandboxList,
  MAX_EXEC_SEC,
  outputTail,
  parseTtl,
  redactSandbox,
  redactText,
  SANDBOX_NAME,
  SandboxClient,
  sandboxErrorHint,
  sandboxView,
} from './sandbox.js';
import { SyncInterruptedError, syncDirectory } from './sync.js';
import { backupDirectory } from './backup.js';
import { CLIPBOARD_CLEAR_SECONDS, parseTarget } from './backup-targets.js';
import { defaultAgentName, deviceLogin, grantLogin, shouldOpenBrowser } from './device.js';
import { getFile, putFile } from './node-transfer.js';
import { parseRate, RateLimiter } from './rate-limit.js';
import { getPipe, parsePipeSize, putPipe } from './cli-pipes.js';
import { consoleFolderUrl } from './console-link.js';
import { collectAllPages, pullDirectory, removeRecursive } from './cli-workflows.js';
import {
  downloadShareToFile,
  downloadShareToStream,
  downloadShareToText,
} from './share-download.js';
import {
  getCommandHelp,
  hasCommandHelp,
  KNOWN_TOP_LEVEL_COMMANDS,
  TOP_LEVEL_HELP,
  unknownCommandMessage,
} from './cli-help.js';

// Resolves to the package root from both src/ and dist/.
const { version: cliVersion } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

function parse(raw: string[]) {
  return parseArgs({
    args: raw,
    options: {
      api: { type: 'string' },
      'token-stdin': { type: 'boolean' },
      name: { type: 'string' },
      wait: { type: 'string' },
      drive: { type: 'string', multiple: true },
      agent: { type: 'string' },
      scope: { type: 'string', multiple: true },
      'write-path': { type: 'string', multiple: true },
      label: { type: 'string' },
      quota: { type: 'string' },
      'key-file': { type: 'string' },
      output: { type: 'string' },
      size: { type: 'string' },
      'if-version': { type: 'string' },
      overwrite: { type: 'boolean' },
      'overwrite-existing': { type: 'boolean' },
      prefix: { type: 'string' },
      folder: { type: 'string' },
      sort: { type: 'string' },
      description: { type: 'string' },
      user: { type: 'string' },
      machine: { type: 'string' },
      tag: { type: 'string', multiple: true },
      query: { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string' },
      cursor: { type: 'string' },
      version: { type: 'string' },
      'expires-in': { type: 'string' },
      'no-browser': { type: 'boolean' },
      'no-open': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      exclude: { type: 'string', multiple: true },
      gitignore: { type: 'boolean' },
      yes: { type: 'boolean' },
      to: { type: 'string' },
      'recovery-file': { type: 'string' },
      from: { type: 'string' },
      force: { type: 'boolean' },
      vault: { type: 'string' },
      'keep-clipboard': { type: 'boolean' },
      stdout: { type: 'boolean' },
      'read-only': { type: 'boolean' },
      check: { type: 'boolean' },
      method: { type: 'string' },
      target: { type: 'string' },
      'agent-only': { type: 'boolean' },
      repin: { type: 'boolean' },
      verify: { type: 'string' },
      fingerprint: { type: 'string' },
      once: { type: 'boolean' },
      sandbox: { type: 'string' },
      root: { type: 'string' },
      'wake-on-access': { type: 'boolean' },
      'no-wake-on-access': { type: 'boolean' },
      persist: { type: 'boolean' },
      all: { type: 'boolean' },
      recursive: { type: 'boolean', short: 'r' },
      path: { type: 'string' },
      'if-source-version': { type: 'string' },
      'if-dest-version': { type: 'string' },
      foreground: { type: 'boolean' },
      'allow-other': { type: 'boolean' },
      uid: { type: 'string' },
      gid: { type: 'string' },
      'status-socket': { type: 'string' },
      'limit-rate': { type: 'string' },
      json: { type: 'boolean' },
      'new-drive': { type: 'boolean' },
      ttl: { type: 'string' },
      'idle-timeout': { type: 'string' },
      timeout: { type: 'string' },
      redact: { type: 'boolean' },
      unattended: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
    strict: true,
  });
}

function output(value: unknown) {
  process.stdout.write(`${JSON.stringify(publicOutput(value))}\n`);
}

const STALE_BACKUP_NOTE =
  'Your saved credentials backup has the old API key; run `agent-drive credentials export` again when convenient.\n';

/** Tells the user why the command keeps running after a clipboard copy. */
function clipboardWait(keep: boolean, what: string) {
  return keep
    ? ' The clipboard is not cleared (--keep-clipboard).'
    : ` The clipboard is cleared in ${CLIPBOARD_CLEAR_SECONDS} seconds; press Ctrl-C to stop waiting (the clipboard then keeps ${what}).`;
}

/** Resolves once stdout has accepted the text; rejects on EPIPE or any write error. */
function writeStdout(text: string) {
  return new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => reject(error);
    process.stdout.once('error', fail);
    process.stdout.write(text, (error) => {
      process.stdout.off('error', fail);
      if (error) reject(error);
      else resolve();
    });
  });
}

/** The Linux-only `mount` flags for a mount made by root for another user, such as in a sandbox. */
function linuxMountAccess(args: ReturnType<typeof parse>) {
  const { uid, gid, name, 'allow-other': allowOther, 'status-socket': statusSocket } = args.values;
  if ([uid, gid, allowOther, statusSocket].every((value) => value === undefined)) return {};
  const flags = '--allow-other, --uid, --gid and --status-socket';
  if (process.platform !== 'linux') throw new Error(`${flags} are supported only on Linux.`);
  if (name !== undefined) throw new Error(`${flags} cannot be combined with --name.`);
  const id = (flag: string, value: string) => {
    // 4294967295 is the kernel's "no id" value.
    if (!/^\d{1,10}$/u.test(value) || Number(value) >= 0xffff_ffff)
      throw new Error(`${flag} must be a numeric user or group ID.`);
    return Number(value);
  };
  if (statusSocket !== undefined && !isAbsolute(statusSocket))
    throw new Error('--status-socket must be an absolute path.');
  return {
    ...(allowOther ? { allowOther } : {}),
    ...(uid === undefined ? {} : { uid: id('--uid', uid) }),
    ...(gid === undefined ? {} : { gid: id('--gid', gid) }),
    ...(statusSocket === undefined ? {} : { statusSocket }),
  };
}

async function stdinText() {
  return await new Promise<string>((resolve, reject) => {
    let value = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (value += chunk));
    process.stdin.on('end', () => resolve(value.trim()));
    process.stdin.on('error', reject);
  });
}

// Automatic sealing runs in the background with its own deadline-bounded client so it can never
// delay or fail the command it piggybacks on. Commands only SCHEDULE seal work here; `done`
// starts it after the command's output has been written and then waits on it so tests can
// observe it.
const pendingSeals = new Set<Promise<void>>();
const scheduledSeals: Array<() => Promise<void>> = [];

function sealInBackground(work: () => Promise<void>) {
  const task = Promise.resolve()
    .then(work)
    .catch(() => {})
    .finally(() => pendingSeals.delete(task));
  pendingSeals.add(task);
}

/** Deadline-bounded sealing hook shared by connect/backup/create/key-change paths. */
function sealHook(
  connection: { apiUrl: string; apiKey: string; config: AgentDriveConfig },
  opts: {
    driveIds?: string[];
    force?: boolean;
    selectedDriveId?: string;
    keyFile?: string;
    keys?: Record<string, string>;
  },
) {
  scheduledSeals.push(async () => {
    const seal = sealClientWithDeadline(connection.apiUrl, connection.apiKey, machineName());
    await autoSealHeldKeys({
      client: seal.client,
      config: connection.config,
      ...opts,
      deadline: seal.deadline,
      deadlineAt: seal.deadlineAt,
      warn: (line) => process.stderr.write(`${line}\n`),
    });
  });
}

/** `--limit-rate` wins over AGENT_DRIVE_LIMIT_RATE; only upload commands call this. */
function uploadRateLimiter(args: ReturnType<typeof parse>) {
  const flag = args.values['limit-rate'];
  if (flag !== undefined) return new RateLimiter(parseRate(flag));
  const environment = process.env.AGENT_DRIVE_LIMIT_RATE;
  return environment
    ? new RateLimiter(parseRate(environment, 'AGENT_DRIVE_LIMIT_RATE'))
    : undefined;
}

async function connect(
  args: ReturnType<typeof parse>,
  options: {
    requireDriveKey?: boolean;
    /** False: load and seal no drive key, for a command that finds out its drive later. */
    loadDriveKey?: boolean;
    uploadRateLimiter?: RateLimiter | undefined;
  } = {},
) {
  const connection = await resolveConnection(args.values.api);
  reportEnvBackupsInBackground(connection.apiUrl, connection.apiKey);
  // Kept apart from args.values.drive: `check` has its own selection when --drive is omitted.
  try {
    defaultDrive = resolveDriveId(undefined, connection.config, connection.apiUrl);
  } catch (error) {
    missingDrive = error instanceof Error ? error.message : undefined;
  }
  const driveFlag = args.values.drive?.[0];
  const drive = driveFlag ? canonicalDriveId(driveFlag) : defaultDrive;
  const driveKey =
    drive && options.loadDriveKey !== false
      ? await resolveDriveKey(drive, connection.apiUrl, args.values['key-file'], connection.config)
      : undefined;
  if (options.requireDriveKey && drive) decodeDriveKey(driveKey);
  const client = new AgentDriveClient({
    apiUrl: connection.apiUrl,
    apiKey: connection.apiKey,
    machine: machineName(),
    ...(driveKey ? { driveKey } : {}),
    ...(options.uploadRateLimiter ? { uploadRateLimiter: options.uploadRateLimiter } : {}),
  });
  // Throttled (24h/drive) account-key sealing on any command that loads a drive key. The exact
  // key the command resolved goes with it, so sealing never falls back to a different stored key.
  if (driveKey && drive)
    sealHook(connection, {
      selectedDriveId: drive,
      keys: { [drive]: driveKey },
      ...(args.values['key-file'] ? { keyFile: args.values['key-file'] } : {}),
    });
  // Callers that seal later work (drive create) must reuse this exact connection: resolving
  // again could seal through an account or origin that changed since the command connected.
  return { client, connection };
}

// Set by connect() when no --drive was given and no single default exists.
let missingDrive: string | undefined;
let defaultDrive: string | undefined;
/** Set once `mount` has passed its key and permission checks; see the background-job exit code. */
let mountPreflightDone = false;

/** Forced account-key seal after login/grant/import put drive keys on this machine. */
function sealAfterKeyChange(connection: Awaited<ReturnType<typeof resolveConnection>>) {
  scheduledSeals.push(async () => {
    const seal = sealClientWithDeadline(connection.apiUrl, connection.apiKey, machineName());
    await autoSealHeldKeys({
      client: seal.client,
      config: connection.config,
      force: true,
      deadline: seal.deadline,
      deadlineAt: seal.deadlineAt,
      warn: (line) => process.stderr.write(`${line}\n`),
    });
  });
}

async function sealSavedConnectionAfterKeyChange() {
  const saved = await readConfig();
  if (!saved.apiUrl || !saved.apiKey) return;
  let config = saved;
  try {
    // Keep the imported/saved connection as the seal client, but include valid in-scope
    // environment-bundle keys using the same origin-aware merge as ordinary config loads.
    config = await loadConfig(saved.apiUrl, saved.apiKey);
  } catch {
    // A malformed or unrelated environment bundle must not turn a successful import into a
    // command failure. The saved keys remain safe to seal with their saved connection.
  }
  sealAfterKeyChange({ apiUrl: saved.apiUrl, apiKey: saved.apiKey, config });
}

/** Drive names by canonical id for messages; empty when the key cannot list drives. */
async function driveNames(
  client: AgentDriveClient,
  signal: AbortSignal = AbortSignal.timeout(2_000),
): Promise<Map<string, string>> {
  try {
    const page = await client.listDrives(100, undefined, signal);
    return new Map(page.items.map((drive) => [canonicalDriveId(drive.id), drive.name]));
  } catch {
    return new Map();
  }
}

function requiredDrive(args: ReturnType<typeof parse>) {
  const id = args.values.drive?.[0] ?? defaultDrive;
  if (!id) throw new Error(missingDrive ?? 'A --drive ID is required.');
  return canonicalDriveId(id);
}

function parsePositiveInt(flag: string, value: string | undefined) {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/u.test(value)) throw new Error(`${flag} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error(`${flag} must be a positive integer.`);
  return parsed;
}

function limit(value: string | undefined) {
  return parsePositiveInt('--limit', value);
}

function validateRemotePath(path: string, label = 'Remote paths') {
  if (!path || !path.startsWith('/'))
    throw new Error(`${label} start with /, for example /notes.md.`);
  if (path.includes('\u0000')) throw new Error(`${label} must not contain NUL bytes.`);
}

function validateNonEmptyOption(flag: string, value: string | undefined) {
  if (value !== undefined && !value.trim()) throw new Error(`${flag} must not be empty.`);
}

function validateCommandOptions(
  commandLabel: string,
  args: ReturnType<typeof parse>,
  allowed: readonly string[],
  options: { singleDrive?: boolean; singleTag?: boolean; helpTopic?: string } = {},
) {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(args.values).filter((name) => !allowedSet.has(name));
  if (unknown.length) {
    const suffix = options.helpTopic
      ? ` Run 'agent-drive ${options.helpTopic} --help' for usage.`
      : '';
    throw new Error(
      `Unsupported ${commandLabel} option${unknown.length === 1 ? '' : 's'}: ${unknown.map((name) => `--${name}`).join(', ')}.${suffix}`,
    );
  }
  if (options.singleDrive && (args.values.drive?.length ?? 0) > 1)
    throw new Error('Pass only one --drive ID.');
  if (options.singleTag && (args.values.tag?.length ?? 0) > 1)
    throw new Error(`Pass only one --tag for ${commandLabel}.`);
}

function validateJobOptions(args: ReturnType<typeof parse>, allowed: readonly string[]) {
  validateCommandOptions('jobs', args, allowed, { singleDrive: true });
}

function validateMountsOptions(args: ReturnType<typeof parse>, allowed: readonly string[]) {
  validateCommandOptions('mounts', args, allowed, { singleDrive: true });
}

function validateConnectOptions(args: ReturnType<typeof parse>) {
  validateCommandOptions('connect', args, [
    'sandbox',
    'root',
    'read-only',
    'wake-on-access',
    'no-wake-on-access',
    'persist',
  ]);
}

type LiveWorkspaceProviderHandle = {
  dispatch(request: unknown, signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
};

type LiveWorkspaceMountHandle = {
  waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  close(): Promise<void>;
};

async function runLiveWorkspaceMount(
  entry: import('./mount-registry.js').LiveWorkspaceRegistryEntry,
  readOnly: boolean,
) {
  const controller = new AbortController();
  let interruptedBy: 'SIGINT' | 'SIGTERM' | undefined;
  let closeMount: (() => Promise<void>) | undefined;
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    if (interruptedBy) {
      process.exit(signal === 'SIGINT' ? 130 : 143);
      return;
    }
    interruptedBy = signal;
    controller.abort(signal);
    void closeMount?.();
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  let provider: LiveWorkspaceProviderHandle | undefined;
  let mount: LiveWorkspaceMountHandle | undefined;
  try {
    const { createLiveWorkspaceProvider } = await import('./live-workspace.js');
    const { startWorkspaceMount } = await import('./workspace-mount.js');
    const waker = (await import('./workspace-wake.js')).createInstaboxWorkspaceWaker({
      registeredMachineIds: [entry.sandboxId],
      ...(process.env.AGENT_DRIVE_INSTABOX_CLI
        ? { cliPath: process.env.AGENT_DRIVE_INSTABOX_CLI }
        : {}),
    });
    const beforeIO = async (machineId: string, signal?: AbortSignal) => {
      await waker.ensureAvailable(machineId, {
        wakeOnAccess: entry.wakeOnAccess,
        ...(signal ? { signal } : {}),
      });
    };
    provider = await createLiveWorkspaceProvider({
      sandboxId: entry.sandboxId,
      root: entry.root,
      readOnly,
      beforeIO,
    });
    if (!controller.signal.aborted) {
      mount = await startWorkspaceMount({
        workspaceId: JSON.stringify([entry.sandboxId, entry.root]),
        mountPoint: entry.mountpoint,
        readOnly,
        signal: controller.signal,
        dispatch: (request, signal) => provider!.dispatch(request, signal),
      });
      closeMount = () => mount!.close();
      if (controller.signal.aborted) await closeMount();
      const exit = await mount.waitForExit();
      if (!interruptedBy && (exit.code !== 0 || exit.signal !== null))
        throw new Error(
          `Workspace mount helper exited (${exit.signal ?? exit.code ?? 'unknown'}).`,
        );
    }
  } finally {
    try {
      await closeMount?.();
    } finally {
      try {
        await provider?.close();
      } finally {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        if (interruptedBy) process.exitCode = interruptedBy === 'SIGINT' ? 130 : 143;
      }
    }
  }
}

async function installAndWaitForWorkspaceService(
  name: string,
  entry: import('./mount-registry.js').MountRegistryEntry,
) {
  const service = await import('./workspace-service.js');
  const options = {
    name,
    cliPath: fileURLToPath(import.meta.url),
    configPath: configPath(),
    ...(entry.kind === 'live-workspace'
      ? { instaboxPath: await service.resolveInstaboxExecutable() }
      : {}),
  };
  const installed = await service.installWorkspaceService(options);
  let runtime = await service.getWorkspaceServiceRuntimeStatus(options);
  if (runtime.state !== 'installed')
    throw new Error(`Workspace service '${name}' was not installed successfully.`);
  if (installed.updated && runtime.active) await service.restartWorkspaceService(options);
  runtime = await service.getWorkspaceServiceRuntimeStatus(options);
  if (runtime.state === 'installed' && !runtime.active)
    await service.activateWorkspaceService(options);
  runtime = await service.getWorkspaceServiceRuntimeStatus(options);
  if (runtime.state !== 'installed' || !runtime.active)
    throw new Error(`Workspace service '${name}' did not become active.`);

  const { waitForWorkspaceMountReadiness } = await import('./workspace-service-readiness.js');
  const readinessOptions = {
    mountpoint: entry.mountpoint,
    expectedDomainId:
      entry.kind === 'live-workspace'
        ? (await import('./workspace-mount.js')).workspaceMountDomainId(
            JSON.stringify([entry.sandboxId, entry.root]),
          )
        : entry.driveId,
  };
  await waitForWorkspaceMountReadiness(readinessOptions);
  return runtime;
}

export function parseShareExpiry(value: string, now?: number): string;
export function parseShareExpiry(value: undefined, now?: number): undefined;
export function parseShareExpiry(value: string | undefined, now = Date.now()) {
  if (value === undefined) return undefined;
  const match = /^([0-9]+)(m|h|d)$/u.exec(value);
  if (!match) throw new Error('--expires-in must use a duration such as 30m, 24h, or 7d.');
  const amount = Number(match[1]);
  const multiplier = match[2] === 'm' ? 60_000 : match[2] === 'h' ? 3_600_000 : 86_400_000;
  const milliseconds = amount * multiplier;
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 2 * 60_000 ||
    milliseconds > 30 * 86_400_000
  )
    throw new Error(
      '--expires-in must be between 2m and 30d to allow for API request transit (API minimum: 60 seconds).',
    );
  return new Date(now + milliseconds).toISOString();
}

const SANDBOX_OPTIONS: Record<string, readonly string[]> = {
  create: [
    'drive',
    'new-drive',
    'write-path',
    'read-only',
    'ttl',
    'idle-timeout',
    'unattended',
    'json',
    'key-file',
  ],
  ls: ['json'],
  status: ['redact', 'json'],
  exec: ['timeout', 'json'],
  shell: [],
  wake: ['json', 'key-file'],
  unattended: ['json', 'key-file'],
  stop: ['json'],
  revoke: ['json'],
  rm: ['force', 'json'],
};
const SANDBOX_USAGE = 'Usage: sandbox create|ls|status|exec|shell|wake|unattended|stop|revoke|rm';
/** `sandbox exec --json` keeps this much of the end of the output. */
const SANDBOX_JSON_OUTPUT_BYTES = 1024 * 1024;

function boundedSeconds(flag: string, value: string | undefined, min: number, max: number) {
  const seconds = parsePositiveInt(flag, value);
  if (seconds !== undefined && (seconds < min || seconds > max))
    throw new Error(`${flag} must be from ${min} to ${max} seconds.`);
  return seconds;
}

/** Checks everything that needs no network, so a wrong command never reaches the API. */
function parseSandboxCommand(raw: string[]) {
  const split = raw.indexOf('--');
  const args = parse(split < 0 ? raw : raw.slice(0, split));
  const [mode = '', name, ...rest] = args.positionals;
  const [setting, ...extra] = mode === 'unattended' ? rest : [undefined, ...rest];
  const allowed = Object.hasOwn(SANDBOX_OPTIONS, mode) ? SANDBOX_OPTIONS[mode] : undefined;
  if (!allowed) throw new Error(SANDBOX_USAGE);
  const helpTopic = `sandbox ${mode}`;
  validateCommandOptions(helpTopic, args, [...allowed, 'api'], { singleDrive: true, helpTopic });
  const see = `Run 'agent-drive ${helpTopic} --help' for usage.`;
  if (extra.length || (mode === 'ls') !== (name === undefined))
    throw new Error(
      mode === 'ls' ? 'Usage: sandbox ls [--json]' : `Pass exactly one sandbox NAME. ${see}`,
    );
  if (name !== undefined && !SANDBOX_NAME.test(name))
    throw new Error(
      'A sandbox name has 3 to 48 lowercase letters, digits or hyphens, and starts and ends with a letter or digit.',
    );
  if (mode === 'unattended' && setting !== 'on' && setting !== 'off')
    throw new Error('Usage: sandbox unattended NAME on|off [--json]');
  const command = split < 0 ? [] : raw.slice(split + 1);
  if (mode === 'exec' ? !command.join('').trim() : split >= 0)
    throw new Error(
      mode === 'exec'
        ? 'Usage: sandbox exec NAME [--timeout SECONDS] [--json] -- COMMAND [ARGS...]'
        : `\`sandbox ${mode}\` takes no command. ${see}`,
    );
  const { values } = args;
  if (mode === 'create') {
    if (values.json && values.ttl === undefined)
      throw new Error(
        '--json needs --ttl, for example --ttl 2h, so a sandbox made by a script is always deleted.',
      );
    if (values['new-drive'] && values.drive)
      throw new Error('--new-drive and --drive are mutually exclusive.');
    if (values['new-drive'] && values['key-file'])
      throw new Error('--new-drive makes its own key; --key-file cannot be used with it.');
    if (values['read-only'] && values['write-path'])
      throw new Error('--read-only and --write-path are mutually exclusive.');
    if ((values['write-path']?.length ?? 0) > 1) throw new Error('Pass only one --write-path.');
    if (values['write-path']) validateRemotePath(values['write-path'][0]!, '--write-path must');
  }
  return {
    args,
    mode,
    name: name ?? '',
    unattended: setting === 'on',
    command: commandLine(command),
    ttlSec: values.ttl === undefined ? undefined : parseTtl(values.ttl),
    idleTimeoutSec: boundedSeconds('--idle-timeout', values['idle-timeout'], 300, 3600),
    timeoutSec: boundedSeconds('--timeout', values.timeout, 1, MAX_EXEC_SEC),
  };
}

type SandboxCommand = ReturnType<typeof parseSandboxCommand>;
type Connected = Awaited<ReturnType<typeof connect>>;

async function createSandbox(
  parsed: SandboxCommand,
  { client, connection }: Connected,
  sandboxes: SandboxClient,
  driveKeyFor: (driveId: string) => Promise<string>,
) {
  const { args, name, ttlSec, idleTimeoutSec } = parsed;
  const common = {
    name,
    ...(args.values['read-only'] ? { readOnly: true } : {}),
    ...(args.values['write-path'] ? { writePath: args.values['write-path'][0]! } : {}),
    ...(ttlSec === undefined ? {} : { ttlSec }),
    ...(idleTimeoutSec === undefined ? {} : { idleTimeoutSec }),
  };
  const unattended = (driveKey: string) =>
    args.values.unattended
      ? { keyMode: 'unattended_bundle' as const, unattendedDriveKey: driveKey }
      : {};
  if (!args.values['new-drive']) {
    const driveId = requiredDrive(args);
    // Before the create: a sandbox that cannot be unlocked must not start.
    const driveKey = await driveKeyFor(driveId);
    const created = await sandboxes.create({ ...common, ...unattended(driveKey), driveId });
    process.stderr.write(`Created sandbox ${name}. Waiting for it to start...\n`);
    return sandboxes.unlock(created, driveKey);
  }
  const rawFingerprint = process.env.AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT;
  const expectedFingerprint = expectedAccountFingerprint(rawFingerprint);
  if (rawFingerprint && !expectedFingerprint)
    throw new Error('AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT must look like "a1b2 c3d4 e5f6 7890".');
  const driveId = randomUUID();
  const driveKey = generateDriveKey();
  const { accountKeyId, sealed } = await sealNewDriveToAccount({
    client,
    config: connection.config,
    driveId,
    driveKey,
    expectedFingerprint,
  });
  const created = await sandboxes.create({
    ...common,
    ...unattended(driveKey),
    newDrive: { driveId, name: `sandbox-${name}`, accountKeyId, sealedAccountSlot: sealed },
  });
  // Saved before the sandbox gets the key, so nothing is written that this machine cannot open.
  await writeConfig({
    driveKeys: { [driveId]: driveKey },
    driveKeyOrigins: { [driveId]: client.apiOrigin },
    driveKeySources: { [driveId]: 'generated' },
  });
  process.stderr.write(
    `${createdDriveNote(configPath())}\n${BACKUP_HINT}\nCreated sandbox ${name}. Waiting for it to start...\n`,
  );
  return sandboxes.unlock(created, driveKey);
}

async function runSandbox(raw: string[]) {
  const parsed = parseSandboxCommand(raw);
  const { args, mode, name } = parsed;
  const json = args.values.json === true;
  // A sandbox's drive is known only once it is found, so its key is resolved then, per drive. The
  // default drive may be another one, and its key has no part in this command.
  const connected = await connect(args, { loadDriveKey: false });
  const { client, connection } = connected;
  const driveKeyFor = async (driveId: string) => {
    const driveKey = await resolveDriveKey(
      driveId,
      connection.apiUrl,
      args.values['key-file'],
      connection.config,
    );
    return new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      machine: machineName(),
      ...(driveKey ? { driveKey } : {}),
    }).requireDriveKey(driveId);
  };
  const controller = new AbortController();
  let interruptedBy: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | undefined;
  const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  const onSignal = (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => {
    if (interruptedBy) process.exit(exitCodes[signal]);
    interruptedBy = signal;
    controller.abort(new Error(`Interrupted by ${signal}.`));
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, onSignal);
  // The reader of a pipe left (`sandbox exec ... | head`): end the session without an error.
  let pipeClosed = false;
  const onStdoutError = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    pipeClosed = true;
    process.exitCode = 141;
    controller.abort(error);
  };
  // Never removed: the error of the last write can arrive after the command has finished.
  if (mode === 'exec') process.stdout.on('error', onStdoutError);
  const sandboxes = new SandboxClient(client, { signal: controller.signal });
  const find = () => sandboxes.byName(name);
  try {
    if (mode === 'ls') {
      const { items, usage } = await sandboxes.list();
      if (json) output({ items: items.map(sandboxView), usage });
      else process.stdout.write(formatSandboxList(items, usage));
    } else if (mode === 'status') {
      const { sandbox, usage } = await sandboxes.get((await find()).id);
      if (args.values.redact) {
        const safe = redactSandbox(sandbox, usage);
        if (json) output(safe);
        else process.stdout.write(formatFields(safe));
      } else if (json) output({ sandbox: sandboxView(sandbox), usage });
      else process.stdout.write(formatSandbox(sandbox, usage));
    } else if (mode === 'create' || mode === 'wake') {
      const sandbox =
        mode === 'create'
          ? await createSandbox(parsed, connected, sandboxes, driveKeyFor)
          : await sandboxes.ensureRunning(await find(), driveKeyFor);
      if (json) output({ sandbox: sandboxView(sandbox) });
      else
        process.stdout.write(
          `${formatSandbox(sandbox)}\n/drive is your encrypted drive and persists. /workspace is fast local disk for clones and builds; it is never saved to the drive.\nOpen a shell: agent-drive sandbox shell ${name}\n`,
        );
    } else if (mode === 'unattended') {
      const found = await find();
      if (parsed.unattended && !found.drive) throw new Error(`The drive of ${name} was deleted.`);
      const sandbox = await sandboxes.setUnattended(
        found.id,
        parsed.unattended ? await driveKeyFor(found.drive!.id) : null,
      );
      if (json) output({ sandbox: sandboxView(sandbox) });
      else
        process.stdout.write(
          parsed.unattended
            ? `Unattended wake is on for ${name}. The service stores its drive key encrypted with AWS KMS and can wake it with no client online.\n`
            : `Unattended wake is off for ${name}. The stored drive key was deleted; a client with the drive key must wake it.\n`,
        );
    } else if (mode === 'exec') {
      const tail = outputTail(SANDBOX_JSON_OUTPUT_BYTES);
      const result = await sandboxes.exec((await find()).id, parsed.command, {
        ...(parsed.timeoutSec === undefined ? {} : { timeoutSec: parsed.timeoutSec }),
        onOutput: json ? tail.write : (bytes) => void process.stdout.write(bytes),
      });
      if (json) output({ ...result, ...tail.result() });
      else if (result.timedOut) process.stderr.write('The command reached its --timeout.\n');
      if (!pipeClosed) process.exitCode = result.exitCode;
    } else if (mode === 'shell') {
      process.exitCode = await sandboxes.shell((await find()).id, {
        stdin: process.stdin,
        stdout: process.stdout,
      });
    } else if (mode === 'stop') {
      const sandbox = await sandboxes.stop((await find()).id);
      if (json) output({ sandbox: sandboxView(sandbox) });
      else
        process.stdout.write(
          `${name} is ${sandbox.status}. Files in /drive finish uploading first; /workspace is never saved to the drive.\n`,
        );
    } else if (mode === 'revoke') {
      const sandbox = await sandboxes.revoke((await find()).id);
      if (json) output({ sandbox: sandboxView(sandbox) });
      else
        process.stdout.write(
          `Revoked ${name}: its API key no longer works and the machine is being stopped.\nThe sandbox held this drive's key while it ran. If someone else controlled it, move the files to a new drive (\`agent-drive drive create\`).\n`,
        );
    } else {
      const result = await sandboxes.delete((await find()).id, args.values.force === true);
      if (json) output(result);
      else
        process.stdout.write(
          result.deleted
            ? `Deleted ${name}. Its drive is kept.\n`
            : `${name} is ${result.status ?? 'stopping'}. It is deleted once it has stopped; its drive is kept.\n`,
        );
    }
  } catch (error) {
    if (interruptedBy) {
      process.stderr.write(`Interrupted by ${interruptedBy}.\n`);
      process.exitCode = exitCodes[interruptedBy];
      return;
    }
    // 128 + SIGPIPE, as a shell reports a local command that lost its reader.
    if (pipeClosed) return;
    // Any error can quote the service's reply: a JSON parse error does too.
    const safe = (text: string) => (args.values.redact ? redactText(text) : text);
    if (!(error instanceof AgentDriveApiError)) {
      if (args.values.redact && error instanceof Error) throw new Error(safe(error.message));
      throw error;
    }
    const lines = [
      error.message,
      sandboxErrorHint(error),
      error.upgradeUrl && `Upgrade: ${error.upgradeUrl}`,
      error.retryAfter !== undefined && `Retry after: ${error.retryAfter} seconds`,
    ];
    throw new Error(safe(lines.filter(Boolean).join('\n')));
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}

/**
 * Runs a download so that an interrupt aborts it and its own cleanup (removing staged plaintext)
 * finishes before exit; a second signal exits at once. `toStdout` marks a download whose output
 * is stdout itself.
 */
async function interruptible(run: (signal: AbortSignal) => Promise<void>, toStdout = false) {
  const controller = new AbortController();
  let interruptedBy: 'SIGINT' | 'SIGTERM' | undefined;
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    if (interruptedBy) {
      process.exit(signal === 'SIGINT' ? 130 : 143);
      return;
    }
    interruptedBy = signal;
    controller.abort(new DOMException(`Interrupted by ${signal}.`, 'AbortError'));
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  const signal = controller.signal;
  let diagnostic: string | undefined;
  try {
    await run(signal);
  } catch (error) {
    if (!interruptedBy) throw error;
    // The interrupt itself needs no message; anything else — a cleanup report naming
    // leftover plaintext or a marker — is still shown. The exit status stays conventional.
    if (error !== signal.reason)
      diagnostic = `${error instanceof Error ? error.message : String(error)}\n`;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
  if (!interruptedBy) return;
  const status = interruptedBy === 'SIGINT' ? 130 : 143;
  process.exitCode = status;
  // Interrupted `--output -` whose reader stopped draining: the download has already
  // cleaned up, but its last stdout write stays queued and would keep Node alive forever.
  // Nothing else of this command is pending, so exit now — after the diagnostic (if any)
  // has been handed to the OS, so exiting cannot truncate it.
  if (toStdout && process.stdout.writableLength > 0) {
    const pending = diagnostic;
    if (pending !== undefined)
      await new Promise<void>((resolve) => process.stderr.write(pending, () => resolve()));
    process.exit(status);
  }
  if (diagnostic !== undefined) process.stderr.write(diagnostic);
}

async function run(command: string, raw: string[]) {
  // `sandbox exec` has a command of its own after `--`, like capture below.
  if (command === 'sandbox') return runSandbox(raw);
  if (command === 'capture') {
    // The wrapped command has its own flags, so only the part before `--` is parsed here.
    const split = raw.indexOf('--');
    const flags = parse(split < 0 ? raw : raw.slice(0, split));
    const wrapped = split < 0 ? [] : raw.slice(split + 1);
    if (flags.values['token-stdin']) throw new Error('--token-stdin is only supported by `login`.');
    if (flags.values.size !== undefined) throw new Error('--size is only supported by `put -`.');
    validateCommandOptions('capture', flags, ['drive', 'agent', 'api'], {
      singleDrive: true,
      helpTopic: 'capture',
    });
    if (flags.positionals.length || !wrapped.length)
      throw new Error(
        'Usage: capture [--drive ID] [--agent NAME] [--api URL] -- COMMAND [ARGS...]',
      );
    const { runCapture } = await import('./capture.js');
    process.exitCode = await runCapture({
      command: wrapped,
      ...(flags.values.agent ? { agent: flags.values.agent } : {}),
      ...(flags.values.drive?.[0] ? { drive: flags.values.drive[0] } : {}),
      ...(flags.values.api ? { apiUrl: flags.values.api } : {}),
    });
    return;
  }
  const args = parse(raw);
  // The macOS background mount (a LaunchAgent): `unmount` and `mount status` manage it.
  if (command === 'unmount') {
    validateCommandOptions('unmount', args, [], { helpTopic: 'unmount' });
    if (args.positionals.length > 1) throw new Error('Usage: unmount [MOUNTPOINT]');
    if (process.platform !== 'darwin')
      throw new Error(
        '`agent-drive unmount` stops the background mount, which runs only on macOS; on Linux, stop `agent-drive mount` with Ctrl-C.',
      );
    const target = args.positionals[0];
    const service = await import('./mount-mac-service.js');
    process.stdout.write(
      `${await service.unmountJob(target === undefined ? undefined : resolve(target), service.defaultMountJobDeps())}\n`,
    );
    return;
  }
  if (command === 'doctor') {
    validateCommandOptions('doctor', args, ['check', 'json', 'api'], { helpTopic: 'doctor' });
    if (args.positionals.length) throw new Error('Usage: doctor [--check] [--json] [--api URL]');
    const doctor = await import('./doctor.js');
    // Unref'd, so it never keeps doctor alive, but it fires if a hung filesystem call does.
    const watchdog = setTimeout(() => {
      process.stderr.write('agent-drive doctor gave up: a check did not finish in 60 seconds.\n');
      process.exit(1);
    }, 60_000);
    watchdog.unref();
    let report;
    try {
      report = await doctor.runDoctor(await doctor.defaultDoctorDeps(args.values.api), {
        fix: !args.values.check,
      });
    } finally {
      clearTimeout(watchdog);
    }
    process.stdout.write(
      args.values.json
        ? `${JSON.stringify({ ok: report.ok, checks: report.checks })}\n`
        : doctor.formatDoctorReport(report),
    );
    process.exitCode = report.ok ? 0 : 1;
    // A probe left in a hung File Provider can hold the process open; leave once output drains.
    if (report.stalled) setTimeout(() => process.exit(), 100).unref();
    return;
  }
  if (command === 'mount' && args.positionals[0] === 'status') {
    validateCommandOptions('mount status', args, ['json'], { helpTopic: 'mount' });
    if (args.positionals.length !== 1) throw new Error('Usage: mount status [--json]');
    if (process.platform !== 'darwin')
      throw new Error(
        '`agent-drive mount status` reports the background mount, which runs only on macOS; on Linux, `agent-drive mount` runs in the foreground.',
      );
    const service = await import('./mount-mac-service.js');
    const status = await service.mountJobStatus(service.defaultMountJobDeps());
    process.stdout.write(
      args.values.json
        ? `${JSON.stringify(status)}\n`
        : `${service.describeMountJobStatus(status, homedir())}\n`,
    );
    process.exitCode = status.mounted ? 0 : 1;
    return;
  }
  if (command === 'offline') {
    // Local only: the list lives in the config and the running mount re-reads it.
    validateCommandOptions('offline', args, ['drive', 'api', 'json'], {
      singleDrive: true,
      helpTopic: 'offline',
    });
    const [mode, path] = args.positionals;
    const usage =
      'Usage: offline add PATH | offline remove PATH | offline list [--drive ID] [--json]';
    if (
      !(
        ((mode === 'add' || mode === 'remove') && args.positionals.length === 2) ||
        (mode === 'list' && args.positionals.length === 1)
      )
    )
      throw new Error(usage);
    const offline = await import('./offline.js');
    if (path !== undefined) offline.normalizeOfflinePath(path);
    const apiUrl = await resolveLoginApiUrl(args.values.api);
    const driveId = resolveDriveId(args.values.drive?.[0], await readConfig(), apiUrl);
    if (mode === 'list') {
      const paths = await offline.readOfflinePaths(apiUrl, driveId);
      process.stdout.write(
        args.values.json
          ? `${JSON.stringify({ driveId, paths })}\n`
          : paths.map((entry) => `${entry}\n`).join(''),
      );
      return;
    }
    const shown = offline.normalizeOfflinePath(path!);
    const result = await offline.changeOfflinePath(apiUrl, driveId, shown, mode === 'add');
    const finder = !result.changed
      ? ('unchanged' as const)
      : process.platform !== 'darwin'
        ? ('not-mac' as const)
        : await offline.applyOfflineChange({
            driveId,
            apiUrl,
            configPath: resolve(configPath()),
          });
    const minimum =
      finder === 'update-app'
        ? (await import('./mount-mac-install.js')).MIN_OFFLINE_APP_VERSION
        : undefined;
    const line =
      mode === 'add'
        ? !result.changed
          ? `${shown} is already saved to be kept downloaded.`
          : finder === 'signalled'
            ? `Saved: Finder will keep ${shown} downloaded and starts downloading it in the background within a few seconds.`
            : finder === 'next-mount'
              ? `Saved: Finder will keep ${shown} downloaded once this drive is next mounted with \`agent-drive mount\`.`
              : finder === 'update-app'
                ? `Saved: ${shown} will be kept downloaded once Agent Drive for Finder is updated to ${minimum} or later (\`agent-drive mount\` installs updates).`
                : `Saved: ${shown} will be kept downloaded when this drive is mounted in Finder on a Mac.`
        : !result.changed
          ? `${shown} was not an offline folder.`
          : finder === 'signalled'
            ? `Removed: Finder can free the space used by ${shown} again.`
            : `Removed ${shown} from the offline folders.`;
    process.stdout.write(
      args.values.json ? `${JSON.stringify({ driveId, ...result, finder })}\n` : `${line}\n`,
    );
    return;
  }
  if (command === 'mount' && process.env.AGENT_DRIVE_MOUNT_JOB === '1')
    await (await import('./mount-mac-service.js')).beginMountJobRun(homedir());
  if (command === 'jobs') {
    const mode = args.positionals[0];
    if (mode === 'work') {
      const separator = raw.indexOf('--');
      if (separator < 0)
        throw new Error('Usage: jobs work [--drive ID] [--once] -- COMMAND [ARGS...]');
      const flags = parse(raw.slice(0, separator));
      const child = raw.slice(separator + 1);
      validateJobOptions(flags, ['drive', 'api', 'key-file', 'once']);
      if (
        flags.positionals.length !== 1 ||
        flags.positionals[0] !== 'work' ||
        !child.length ||
        !child[0]?.trim()
      )
        throw new Error('Usage: jobs work [--drive ID] [--once] -- COMMAND [ARGS...]');
      const { client } = await connect(flags, { requireDriveKey: true });
      const driveId = requiredDrive(flags);
      const [{ runJobs }, { makeJobHandler }] = await Promise.all([
        import('./jobs.js'),
        import('./job-command.js'),
      ]);
      const controller = new AbortController();
      let interruptedBy: 'SIGINT' | 'SIGTERM' | undefined;
      const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
        if (interruptedBy) {
          process.exit(signal === 'SIGINT' ? 130 : 143);
          return;
        }
        interruptedBy = signal;
        controller.abort(signal);
      };
      const onSigint = () => onSignal('SIGINT');
      const onSigterm = () => onSignal('SIGTERM');
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      try {
        await runJobs(client, driveId, makeJobHandler(child), {
          once: flags.values.once ?? false,
          signal: controller.signal,
        });
        if (interruptedBy) process.exitCode = interruptedBy === 'SIGINT' ? 130 : 143;
      } finally {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
      }
      return;
    }
    if (mode === 'init') {
      validateJobOptions(args, ['drive', 'api', 'key-file']);
      if (args.positionals.length !== 1 || args.values.once)
        throw new Error('Usage: jobs init [--drive ID]');
      const { client } = await connect(args, { requireDriveKey: true });
      const driveId = requiredDrive(args);
      const { initJobs } = await import('./jobs.js');
      output(await initJobs(client, driveId));
      return;
    }
    if (mode === 'submit') {
      validateJobOptions(args, ['drive', 'api', 'key-file']);
      const id = args.positionals[1];
      if (
        args.positionals.length !== 2 ||
        !id ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(id) ||
        args.values.once
      )
        throw new Error('Usage: jobs submit ID [--drive ID]');
      const { client } = await connect(args);
      const driveId = requiredDrive(args);
      const { submitJob } = await import('./jobs.js');
      output(await submitJob(client, driveId, id));
      return;
    }
    throw new Error(
      'Usage: jobs init [--drive ID] | jobs submit ID [--drive ID] | jobs work [--drive ID] [--once] -- COMMAND [ARGS...]',
    );
  }
  if (args.values.once) throw new Error('--once is only supported by `jobs work`.');
  if (args.values['token-stdin'] && command !== 'login')
    throw new Error('--token-stdin is only supported by `login`.');
  if (
    args.values['read-only'] &&
    command !== 'mount' &&
    command !== 'grant' &&
    command !== 'mounts' &&
    command !== 'connect'
  )
    throw new Error(
      '--read-only is only supported by `mount`, `grant`, `mounts add` and `connect`.',
    );
  if (args.values.verify !== undefined && command !== 'grant')
    throw new Error('--verify is only supported by `grant`.');
  if (
    args.values.fingerprint !== undefined &&
    !(command === 'account' && args.positionals[0] === 'seal')
  )
    throw new Error('--fingerprint is only supported by `account seal`.');
  if (args.values.sandbox !== undefined && command !== 'mounts' && command !== 'connect')
    throw new Error('--sandbox is only supported by `mounts add` and `connect`.');
  if (args.values.root !== undefined && command !== 'connect')
    throw new Error('--root is only supported by `connect`.');
  if (args.values['wake-on-access'] && command !== 'connect')
    throw new Error('--wake-on-access is only supported by `connect`.');
  if (args.values.persist && command !== 'connect')
    throw new Error('--persist is only supported by `connect`.');
  if (args.values['no-wake-on-access'] && command !== 'connect')
    throw new Error('--no-wake-on-access is only supported by `connect`.');
  if (command === 'put') {
    if (args.values.overwrite && args.values['if-version'] !== undefined)
      throw new Error('--overwrite and --if-version are mutually exclusive.');
    if (args.values['if-version'] !== undefined && !args.values['if-version'].trim())
      throw new Error('--if-version must not be empty.');
  }
  // Remote paths are absolute; say so before any request (the server's message is cryptic).
  const remoteArgument = command === 'put' ? args.positionals[1] : args.positionals[0];
  if ((command === 'put' || command === 'get') && remoteArgument && !remoteArgument.startsWith('/'))
    throw new Error('Remote paths start with /, for example /notes.md.');
  if (command === 'get') {
    if (args.positionals.length > 2) throw new Error('Usage: get REMOTE [LOCAL] [--output PATH|-]');
    if (args.positionals[1] && args.values.output)
      throw new Error('Give the local file either as LOCAL or with --output, not both.');
  }
  if (command === 'get' && args.values.version !== undefined && !args.values.version.trim())
    throw new Error('--version must not be empty.');
  // Checked here because a live workspace mount returns before the per-command validation.
  if (command === 'mount') linuxMountAccess(args);
  // `mount --name NAME` mounts a registry entry: its recorded drive, API context,
  // mountpoint and read-only flag apply; conflicting flags are errors, never overrides.
  let registryMount: import('./mount-registry.js').MountRegistryEntry | undefined;
  if (command === 'mount' && args.values.name !== undefined) {
    const name = args.values.name.trim();
    if (!name || args.positionals.length !== 0)
      throw new Error('Usage: mount --name NAME | mount MOUNTPOINT [--drive ID] [--read-only]');
    const { findMountEntry } = await import('./mount-registry.js');
    registryMount = await findMountEntry(name);
    if (registryMount.kind === 'live-workspace') {
      if (
        args.values.drive !== undefined ||
        args.values.api !== undefined ||
        args.values['key-file']
      )
        throw new Error(
          `Live workspace '${name}' does not use Agent Drive credentials or --drive/--api flags.`,
        );
    } else {
      if (
        args.values.drive !== undefined &&
        (args.values.drive.length !== 1 ||
          canonicalDriveId(args.values.drive[0]!) !== canonicalDriveId(registryMount.driveId))
      )
        throw new Error(`--drive does not match the drive registered for '${name}'.`);
      if (args.values.api !== undefined && args.values.api !== registryMount.apiUrl)
        throw new Error(`--api does not match the API recorded for '${name}'.`);
      const environmentApiKey = process.env.AGENT_DRIVE_API_KEY;
      if (environmentApiKey) {
        const environmentApiUrl = process.env.AGENT_DRIVE_API_URL;
        if (!environmentApiUrl || originOf(environmentApiUrl) !== originOf(registryMount.apiUrl))
          throw new Error(
            `The environment API key has no matching origin for the API registered as '${name}'. Unset AGENT_DRIVE_API_KEY or set AGENT_DRIVE_API_URL to the registered origin.`,
          );
      }
      args.values.drive = [registryMount.driveId];
      args.values.api = registryMount.apiUrl;
    }
    args.values['read-only'] = (args.values['read-only'] ?? false) || registryMount.readOnly;
  }
  // On macOS the mountpoint defaults to ~/AgentDrive; Linux still requires one.
  const macDefaultMountpoint =
    command === 'mount' &&
    registryMount === undefined &&
    process.platform === 'darwin' &&
    args.positionals.length === 0;
  if (
    command === 'mount' &&
    registryMount === undefined &&
    !macDefaultMountpoint &&
    (args.positionals.length !== 1 || !args.positionals[0]?.trim())
  )
    throw new Error('Usage: mount MOUNTPOINT [--drive ID] [--read-only] | mount --name NAME');
  let stdinSize: number | undefined;
  if (args.values.size !== undefined) {
    if (command !== 'put' || args.positionals[0] !== '-')
      throw new Error('--size is only supported by `put -`.');
    stdinSize = parsePipeSize(args.values.size);
  }
  // One flag set is parsed for every command, so backup-only flags parse for sync
  // too — and would be silently ignored, turning `sync --dry-run` into a real
  // upload. Reject them before connect() performs any key or network lookup.
  if (command === 'sync') {
    const backupOnly = (['dry-run', 'exclude', 'gitignore'] as const)
      .filter((name) => args.values[name] !== undefined)
      .map((name) => `--${name}`);
    if (backupOnly.length)
      throw new Error(`sync does not support ${backupOnly.join(' ')}; use backup instead.`);
  }
  if (command === 'login') {
    validateCommandOptions('login', args, ['api', 'token-stdin', 'name', 'no-browser'], {
      helpTopic: 'login',
    });
    if (args.positionals.length)
      throw new Error(
        'Usage: login [--name AGENT] [--api URL] [--no-browser] | login --token-stdin [--api URL]',
      );
    const apiUrl = await resolveLoginApiUrl(args.values.api);
    const apiKey =
      // An explicit --token-stdin key wins; the environment key must never be sent in its place.
      (args.values['token-stdin'] ? await stdinText() : process.env.AGENT_DRIVE_API_KEY) ?? '';
    if (args.values['token-stdin'] && !apiKey)
      throw new Error(
        'No API key received on stdin. Pipe the key into `agent-drive login --token-stdin`.',
      );
    if (!apiKey) {
      await deviceLogin({
        apiUrl,
        name: args.values.name ?? defaultAgentName(),
        machine: machineName(),
        log: (line) => process.stdout.write(`${line}\n`),
        openBrowser: shouldOpenBrowser(args.values['no-browser']),
      });
      await sealSavedConnectionAfterKeyChange();
      return;
    }
    // Reject tokens that cannot travel in an Authorization header BEFORE they overwrite the
    // saved credentials: whitespace-only or control-character values are never valid.
    if (!isValidApiToken(apiKey))
      throw new Error(
        'The API key contains characters that cannot be sent in an Authorization header.',
      );
    const client = new AgentDriveClient({ apiUrl, apiKey, machine: machineName() });
    const who = await client.whoami();
    const { backupsCleared } = await writeConfig({ apiUrl, apiKey });
    if (backupsCleared) process.stderr.write(STALE_BACKUP_NOTE);
    output(who);
    return;
  }
  if (command === 'backup') {
    validateCommandOptions(
      'backup',
      args,
      [
        'drive',
        'api',
        'key-file',
        'prefix',
        'exclude',
        'gitignore',
        'dry-run',
        'yes',
        'limit-rate',
      ],
      { singleDrive: true, helpTopic: 'backup' },
    );
    if (args.positionals.length !== 1 || !args.positionals[0])
      throw new Error('backup requires LOCAL_DIRECTORY.');
    if (args.values.prefix !== undefined) validateRemotePath(args.values.prefix, '--prefix must');
    const backupLimiter = uploadRateLimiter(args);
    const connection = await resolveConnection(args.values.api);
    reportEnvBackupsInBackground(connection.apiUrl, connection.apiKey);
    const driveId = resolveDriveId(args.values.drive?.[0], connection.config, connection.apiUrl);
    const key = await resolveDriveKey(
      driveId,
      connection.apiUrl,
      args.values['key-file'],
      connection.config,
    );
    const dryRun = args.values['dry-run'] ?? false;
    // Throttled account-key sealing, same as the generic connect() path (backup bypasses it).
    // A dry run previews the upload and must not seal — it neither creates nor holds anything.
    if (key && !dryRun)
      sealHook(connection, {
        selectedDriveId: driveId,
        keys: { [driveId]: key },
        ...(args.values['key-file'] ? { keyFile: args.values['key-file'] } : {}),
      });
    const backupClient = new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      machine: machineName(),
      ...(key ? { driveKey: key } : {}),
      ...(backupLimiter ? { uploadRateLimiter: backupLimiter } : {}),
    });
    const result = await backupDirectory(
      backupClient,
      driveId,
      args.positionals[0],
      args.values.prefix ?? `/backups/${machineName()}`,
      {
        dryRun,
        ...(args.values['key-file'] ? { keyFile: args.values['key-file'] } : {}),
        ...(args.values.exclude ? { exclude: args.values.exclude } : {}),
        gitignore: args.values.gitignore ?? false,
        yes: args.values.yes ?? false,
        log: (line) => process.stderr.write(`${line}\n`),
      },
    );
    for (const path of result.wouldUpload) process.stdout.write(`would upload ${path}\n`);
    process.stdout.write(
      `backup uploaded=${result.uploaded} unchanged=${result.unchanged} failed=${result.failed}\n`,
    );
    if (result.failed) process.exitCode = 1;
    return;
  }
  if (command === 'skill') {
    if (args.positionals[0] !== 'install' || args.positionals.length !== 1)
      throw new Error('Usage: agent-drive skill install [--target claude|codex|DIR]');
    validateCommandOptions('skill install', args, ['target'], { helpTopic: 'skill install' });
    const replaced: string[] = [];
    const written = await installSkill(args.values.target, undefined, replaced);
    if (!written.length) {
      process.stderr.write(
        `Nothing installed: no ~/.claude or ~/.codex directory found. The skill is at ${packagedSkillPath()}; copy it to <skills dir>/agent-drive/SKILL.md, or use --target claude|codex|DIR.\n`,
      );
      process.exitCode = 1;
    }
    for (const path of written)
      process.stdout.write(`${replaced.includes(path) ? 'replaced' : 'wrote'} ${path}\n`);
    return;
  }
  if (command === 'credentials') {
    const sub = args.positionals[0];
    const hasRecoveryFile = args.values['recovery-file'] !== undefined;
    if (sub === 'export') {
      validateCommandOptions(
        'credentials export',
        args,
        ['drive', 'api', 'to', 'recovery-file', 'force', 'vault', 'keep-clipboard', 'stdout'],
        { singleDrive: true, helpTopic: 'credentials export' },
      );
      if (args.positionals.length !== 1)
        throw new Error(
          'Usage: credentials export (--to 1password [--vault NAME] | --to clipboard [--keep-clipboard] | --to PATH [--force] | --stdout | --drive ID --recovery-file PATH [--force] [--api URL] | --drive ID --to clipboard [--keep-clipboard] [--api URL])',
        );
      if (hasRecoveryFile && !args.values['recovery-file']?.trim())
        throw new Error('--recovery-file must not be empty.');
      const exportTarget = parseTarget(args.values.to);
      if (args.values.vault !== undefined && exportTarget !== '1password')
        throw new Error('--vault is only supported with --to 1password.');
      if (args.values['keep-clipboard'] && exportTarget !== 'clipboard')
        throw new Error('--keep-clipboard is only supported with --to clipboard.');
      if (args.values.force && !hasRecoveryFile && (!args.values.to || exportTarget !== undefined))
        throw new Error('--force is only supported with --to PATH or --recovery-file PATH.');
      if (args.values.api !== undefined && !hasRecoveryFile && !args.values.drive?.length)
        throw new Error(
          '--api is only supported with --drive ID (--recovery-file or --to clipboard).',
        );
    }
    if (
      sub === 'export' &&
      args.values.drive?.length &&
      !hasRecoveryFile &&
      (parseTarget(args.values.to) !== 'clipboard' || args.values.stdout)
    )
      throw new Error(
        '--drive only works with --recovery-file or --to clipboard. To back up all credentials, run the command without --drive.',
      );
    if (sub === 'export' && args.values.drive?.length && !hasRecoveryFile) {
      const drive = args.values.drive[0]!;
      const keep = Boolean(args.values['keep-clipboard']);
      const { clearing } = await copyDriveKey({
        drive,
        ...(keep ? { keepClipboard: true } : {}),
        ...(args.values.api ? { apiUrl: args.values.api } : {}),
      });
      process.stderr.write(
        `Copied the recovery key for drive ${drive}. Paste it into the unlock dialog in the console.${clipboardWait(keep, 'the key')}\n`,
      );
      if ((await clearing) === 'failed')
        process.stderr.write('Could not clear the clipboard; clear it yourself.\n');
      return;
    }
    if (sub === 'export' && hasRecoveryFile) {
      const drive = args.values.drive?.[0];
      if (!drive || args.values.to || args.values.stdout)
        throw new Error(
          '--recovery-file needs --drive <id> and cannot be combined with --to or --stdout.',
        );
      const path = args.values['recovery-file']!;
      await exportRecoveryFile({
        drive,
        to: path,
        ...(args.values.force ? { force: true } : {}),
        ...(args.values.api ? { apiUrl: args.values.api } : {}),
      });
      process.stdout.write(
        `Wrote the recovery file for drive ${drive} to ${path}. Give it to the person who needs it; they choose it in the console's Load key dialog.\n`,
      );
      return;
    }
    if (sub === 'export') {
      const result = await exportCredentials(
        {
          ...(args.values.to ? { to: args.values.to } : {}),
          ...(args.values.force ? { force: true } : {}),
          ...(args.values.stdout ? { stdout: true } : {}),
          ...(args.values.vault ? { vault: args.values.vault } : {}),
          ...(args.values['keep-clipboard'] ? { keepClipboard: true } : {}),
        },
        { isTTY: Boolean(process.stdout.isTTY), write: writeStdout },
      );
      if (result.target === '1password') {
        await reportKeyBackup(result.apiUrl, result.apiKey, result.driveIds, result.method);
        process.stderr.write(
          `Saved the credentials for ${result.driveIds.length} drive(s) to 1Password.\n`,
        );
        return;
      }
      if (result.target === 'clipboard') {
        process.stderr.write(
          `Copied the credentials to the clipboard. Paste them into Apple Passwords or your password manager now, then run \`agent-drive credentials confirm\`.${clipboardWait(
            Boolean(args.values['keep-clipboard']),
            'the credentials',
          )}\n`,
        );
        if ((await result.clearing) === 'failed')
          process.stderr.write('Could not clear the clipboard; clear it yourself.\n');
        return;
      }
      if (result.method === 'stdout') {
        // The bundle owns stdout, so notes go to stderr. Nothing is recorded until `confirm`.
        process.stderr.write(
          'Exported. After the secret store has saved it, run `agent-drive credentials confirm`.\n',
        );
        return;
      }
      process.stderr.write(
        `Backed up credentials for ${result.driveIds.length} drive(s) to ${args.values.to} (${result.method}). Keep that file outside any repository or synced folder.\n`,
      );
      await reportKeyBackup(result.apiUrl, result.apiKey, result.driveIds, result.method);
      return;
    }
    if (sub === 'issue') {
      validateCommandOptions(
        'credentials issue',
        args,
        [
          'name',
          'drive',
          'scope',
          'write-path',
          'label',
          'to',
          'force',
          'stdout',
          'api',
          'key-file',
        ],
        { singleDrive: true, helpTopic: 'credentials issue' },
      );
      if (args.positionals.length !== 1)
        throw new Error(
          'Usage: credentials issue --name NAME [--drive ID] [--scope S]... [--write-path P]... [--label L] (--to PATH [--force] | --stdout)',
        );
      if (!args.values.name) throw new Error('--name is required.');
      const { client, connection } = await connect(args);
      const result = await issueCredentials(
        {
          name: args.values.name,
          apiUrl: connection.apiUrl,
          ...(args.values.drive?.[0] ? { drive: args.values.drive[0] } : {}),
          ...(args.values.scope ? { scopes: args.values.scope } : {}),
          ...(args.values['write-path'] ? { writePaths: args.values['write-path'] } : {}),
          ...(args.values.label ? { label: args.values.label } : {}),
          machine: machineName(),
          ...(args.values.to ? { to: args.values.to } : {}),
          ...(args.values.force ? { force: true } : {}),
          ...(args.values.stdout ? { stdout: true } : {}),
        },
        { isTTY: Boolean(process.stdout.isTTY), write: writeStdout },
        client.createKey.bind(client),
      );
      process.stderr.write(
        `Created agent "${result.agentName}" with key ${result.keyId}: scopes ${result.scopes.join(' ')}${
          result.writePaths.length ? `, writes only under ${result.writePaths.join(', ')}` : ''
        }.\nStore this line as a secret in the sandbox. Revoke it from the console under Agents.\n`,
      );
      return;
    }
    if (sub === 'confirm') {
      validateCommandOptions('credentials confirm', args, ['method'], {
        helpTopic: 'credentials confirm',
      });
      if (args.positionals.length !== 1)
        throw new Error('Usage: credentials confirm [--method stdout|file]');
      const method = args.values.method ?? 'stdout';
      if (method !== 'stdout' && method !== 'file')
        throw new Error('--method must be "stdout" or "file".');
      const result = await confirmCredentials(method);
      process.stderr.write(
        `Recorded the credential backup for ${result.driveIds.length} drive(s) (${result.method}).\n`,
      );
      await reportKeyBackup(result.apiUrl, result.apiKey, result.driveIds, result.method);
      return;
    }
    if (sub === 'import') {
      validateCommandOptions('credentials import', args, ['from', 'api'], {
        helpTopic: 'credentials import',
      });
      if (args.positionals.length !== 1)
        throw new Error('Usage: credentials import [--from PATH] [--api URL]');
      const text = args.values.from ? await readFile(args.values.from, 'utf8') : await stdinText();
      const result = await importCredentials(
        text,
        args.values.from ? 'file' : 'stdout',
        await resolveLoginApiUrl(args.values.api),
      );
      if (result.kind === 'bundle') {
        process.stdout.write(
          `imported ${result.driveIds.length} drive key(s) into ${configPath()}\n`,
        );
        await sealSavedConnectionAfterKeyChange();
        return;
      }
      const id = result.driveIds[0]!;
      // loadConfig covers env keys and a usable env bundle; fall back to the file alone so a
      // malformed AGENT_DRIVE_CREDENTIALS cannot fail an import that already saved the key.
      const saved = await loadConfig().catch(() => readConfig());
      if (!saved.apiKey && !process.env.AGENT_DRIVE_API_KEY) {
        process.stdout.write(
          `Saved the drive key for drive ${id}. Next: run \`agent-drive login\` to connect this machine to your account.\n`,
        );
        return;
      }
      process.stdout.write(`Saved the drive key for drive ${id} into ${configPath()}.\n`);
      // Say plainly when the account on this machine cannot see the imported drive.
      const who = await resolveConnection(result.apiUrl)
        .then((connection) =>
          new AgentDriveClient({
            apiUrl: connection.apiUrl,
            apiKey: connection.apiKey,
            machine: machineName(),
          }).whoami(),
        )
        .catch(() => undefined);
      if (who?.driveIds && !who.driveIds.includes(id))
        process.stderr.write(
          `Warning: the API key on this machine has no access to drive ${id}. The key is saved, but this account cannot use it.\n`,
        );
      await sealSavedConnectionAfterKeyChange();
      return;
    }
    if (sub === 'status') {
      validateCommandOptions('credentials status', args, [], { helpTopic: 'credentials status' });
      if (args.positionals.length !== 1) throw new Error('Usage: credentials status');
      const config = await loadConfig();
      return output({
        drives: Object.fromEntries(
          Object.keys(config.driveKeys ?? {}).map((id) => {
            const keyFrom = keySourceLabel(id, { config, checkedDriveId: id });
            const entry = driveRecordEntry(config.keyBackup, id);
            const backup = isValidKeyBackup(entry) ? entry : undefined;
            return [
              id,
              backup
                ? { backedUp: true, ...backup, ...(keyFrom ? { keyFrom } : {}) }
                : keyFrom
                  ? { backedUp: true, keyFrom }
                  : { backedUp: false },
            ];
          }),
        ),
      });
    }
    throw new Error(
      'Usage: credentials export (--to 1password [--vault NAME] | --to clipboard [--keep-clipboard] | --to PATH [--force] | --stdout | --drive ID --recovery-file PATH [--force] | --drive ID --to clipboard [--keep-clipboard]) | issue --name NAME (--to PATH [--force] | --stdout) | confirm [--method stdout] | import [--from PATH] | status',
    );
  }
  if (command === 'connect') {
    validateConnectOptions(args);
    const [name, mountpoint] = args.positionals;
    const sandboxId = args.values.sandbox;
    const root = args.values.root;
    if (args.positionals.length !== 2 || !name || !mountpoint || !sandboxId || !root)
      throw new Error(
        'Usage: connect NAME MOUNTPOINT --sandbox ID --root /WORKSPACE/PATH [--read-only] [--wake-on-access | --no-wake-on-access] [--persist]',
      );
    if (args.values['wake-on-access'] && args.values['no-wake-on-access'])
      throw new Error('Use only one of --wake-on-access or --no-wake-on-access.');
    const {
      registerLiveWorkspace,
      unregisterLiveWorkspaceIfUnchanged,
      validateLiveWorkspaceMountpoint,
    } = await import('./mount-registry.js');
    await validateLiveWorkspaceMountpoint(mountpoint);
    const entry = await registerLiveWorkspace(
      {
        name,
        mountpoint,
        sandboxId,
        root,
        ...(args.values['read-only'] !== undefined ? { readOnly: args.values['read-only'] } : {}),
        wakeOnAccess: args.values['no-wake-on-access'] !== true,
      },
      { preventFinderAliases: process.platform === 'darwin' },
    );
    if (args.values.persist) {
      const runtime = await installAndWaitForWorkspaceService(name, entry);
      output(entry);
      output(runtime);
      return;
    }
    output(entry);
    try {
      await runLiveWorkspaceMount(entry, entry.readOnly);
    } catch (error) {
      await unregisterLiveWorkspaceIfUnchanged(entry);
      throw error;
    }
    return;
  }
  if (command === 'mounts') {
    const mode = args.positionals[0];
    const usage =
      'Usage: mounts add NAME MOUNTPOINT [--drive ID] [--api URL] [--read-only] [--sandbox ID] | mounts list | mounts status [NAME] | mounts forget NAME | mounts wake NAME on|off | mounts service install|status|remove NAME';
    const registry = await import('./mount-registry.js');
    if (mode === 'service') {
      validateMountsOptions(args, []);
      const [action, name] = args.positionals.slice(1);
      if (args.positionals.length !== 3 || !name) throw new Error(usage);
      const entry = await registry.findMountEntry(name);
      const service = await import('./workspace-service.js');
      const options = {
        name,
        cliPath: fileURLToPath(import.meta.url),
        configPath: configPath(),
        ...(entry.kind === 'live-workspace'
          ? { instaboxPath: await service.resolveInstaboxExecutable() }
          : {}),
      };
      if (action === 'install') {
        const installed = await service.installWorkspaceService(options);
        let current = await service.getWorkspaceServiceRuntimeStatus(options);
        if (installed.updated && current.state === 'installed' && current.active)
          await service.restartWorkspaceService(options);
        current = await service.getWorkspaceServiceRuntimeStatus(options);
        if (current.state === 'installed' && !current.active)
          await service.activateWorkspaceService(options);
        current = await service.getWorkspaceServiceRuntimeStatus(options);
        if (current.state !== 'installed' || !current.active)
          throw new Error(`Workspace service '${name}' did not become active.`);
        const { waitForWorkspaceMountReadiness } = await import('./workspace-service-readiness.js');
        await waitForWorkspaceMountReadiness({
          mountpoint: entry.mountpoint,
          expectedDomainId:
            entry.kind === 'live-workspace'
              ? (await import('./workspace-mount.js')).workspaceMountDomainId(
                  JSON.stringify([entry.sandboxId, entry.root]),
                )
              : entry.driveId,
        });
        output(current);
        return;
      }
      if (action === 'status') {
        output(await service.getWorkspaceServiceRuntimeStatus(options));
        return;
      }
      if (action === 'remove') {
        output(await service.removeWorkspaceService(options));
        return;
      }
      throw new Error(usage);
    }
    if (mode === 'add') {
      validateMountsOptions(args, ['drive', 'api', 'read-only', 'sandbox']);
      const [name, mountpoint] = [args.positionals[1], args.positionals[2]];
      if (args.positionals.length !== 3 || !name || !mountpoint) throw new Error(usage);
      const config = await readConfig();
      const apiUrl =
        args.values.api || process.env.AGENT_DRIVE_API_URL || config.apiUrl || DEFAULT_API_URL;
      const driveId = resolveDriveId(args.values.drive?.[0], config, apiUrl);
      output(
        await registry.registerMount({
          name,
          mountpoint,
          driveId,
          apiUrl,
          ...(args.values['read-only'] !== undefined ? { readOnly: args.values['read-only'] } : {}),
          ...(args.values.sandbox !== undefined ? { sandboxId: args.values.sandbox } : {}),
        }),
      );
      return;
    }
    if (mode === 'list') {
      validateMountsOptions(args, []);
      if (args.positionals.length !== 1) throw new Error(usage);
      output(await registry.readMountRegistry());
      return;
    }
    if (mode === 'status') {
      validateMountsOptions(args, []);
      if (args.positionals.length > 2) throw new Error(usage);
      output(await registry.mountStatus(args.positionals[1]));
      return;
    }
    if (mode === 'forget') {
      validateMountsOptions(args, []);
      const name = args.positionals[1];
      if (args.positionals.length !== 2 || !name) throw new Error('Usage: mounts forget NAME');
      const entry = await registry.findMountEntry(name);
      const service = await import('./workspace-service.js');
      const serviceStatus = await service.getWorkspaceServiceRuntimeStatus({
        name,
        cliPath: fileURLToPath(import.meta.url),
        configPath: configPath(),
      });
      if (serviceStatus.state !== 'missing')
        throw new Error(
          `Cannot forget '${name}' while its login service is ${serviceStatus.state}. Remove or repair it with \`agent-drive mounts service remove ${name}\` first.`,
        );
      const filesystem = await registry.describeMountpoint(entry.mountpoint);
      if (process.platform === 'darwin' && filesystem.state !== 'free')
        throw new Error(
          `Cannot forget '${name}' while its Finder mountpoint is present. Stop the mount and try again.`,
        );
      if (process.platform === 'linux') {
        if (filesystem.state === 'symlink' || filesystem.state === 'other')
          throw new Error(`Cannot safely verify the mountpoint for '${name}'.`);
        if (filesystem.state === 'directory') {
          const mountInfo = await readFile('/proc/self/mountinfo', 'utf8').catch(() => {
            throw new Error(`Cannot safely verify whether '${name}' is mounted.`);
          });
          if (registry.linuxMountInfoContainsPath(mountInfo, entry.mountpoint))
            throw new Error(`Cannot forget '${name}' while its mountpoint is active.`);
        }
      } else if (process.platform !== 'darwin' && filesystem.state !== 'free') {
        throw new Error(`Cannot safely verify the mountpoint for '${name}'.`);
      }
      if (!(await registry.unregisterLiveWorkspaceIfUnchanged(entry)))
        throw new Error(`Mount '${name}' changed during the forget operation. Retry the command.`);
      output({ forgotten: name });
      return;
    }
    if (mode === 'wake') {
      validateMountsOptions(args, []);
      const [name, policy] = args.positionals.slice(1);
      if (args.positionals.length !== 3 || !name || (policy !== 'on' && policy !== 'off'))
        throw new Error('Usage: mounts wake NAME on|off');
      const { setLiveWorkspaceWakePolicy } = await import('./mount-registry.js');
      const previous = await registry.findMountEntry(name);
      const requestedPolicy = policy === 'on';
      const service = await import('./workspace-service.js');
      const previousLive = previous.kind === 'live-workspace' ? previous : undefined;
      const serviceOptions =
        previousLive && previousLive.wakeOnAccess !== requestedPolicy
          ? {
              name,
              cliPath: fileURLToPath(import.meta.url),
              configPath: configPath(),
              instaboxPath: await service.resolveInstaboxExecutable(),
            }
          : undefined;
      const current = serviceOptions
        ? await service.getWorkspaceServiceRuntimeStatus(serviceOptions)
        : undefined;
      if (current?.state === 'conflict')
        throw new Error(
          `Cannot change wake policy because the managed service '${name}' is not the exact owned definition.`,
        );
      const updated = await setLiveWorkspaceWakePolicy(name, requestedPolicy);
      if (previousLive && serviceOptions && current?.state === 'installed' && current.active) {
        try {
          await service.restartWorkspaceService(serviceOptions);
          const { waitForWorkspaceMountReadiness } = await import(
            './workspace-service-readiness.js'
          );
          await waitForWorkspaceMountReadiness({
            mountpoint: previousLive.mountpoint,
            expectedDomainId: (await import('./workspace-mount.js')).workspaceMountDomainId(
              JSON.stringify([previousLive.sandboxId, previousLive.root]),
            ),
          });
        } catch (error) {
          await setLiveWorkspaceWakePolicy(name, previousLive.wakeOnAccess);
          throw error;
        }
      }
      output(updated);
      return;
    }
    throw new Error(usage);
  }
  if (command === 'mount' && registryMount?.kind === 'live-workspace') {
    if (args.values['limit-rate'] !== undefined)
      throw new Error('--limit-rate does not apply to live workspaces.');
    await runLiveWorkspaceMount(
      registryMount,
      (args.values['read-only'] ?? false) || registryMount.readOnly,
    );
    return;
  }
  if (command === 'grant') {
    validateCommandOptions(
      'grant',
      args,
      ['verify', 'drive', 'read-only', 'scope', 'write-path', 'api'],
      { singleDrive: true, helpTopic: 'grant' },
    );
    const code = args.positionals[0];
    if (!code) throw new Error('grant requires the CODE shown by `agent-drive login`.');
    if (args.positionals.length !== 1)
      throw new Error(
        'Usage: grant CODE --verify CODE2 [--drive ID] [--read-only | --scope S...] [--write-path P]...',
      );
    // The recipient's public key comes from the API — a channel whose trust is in question —
    // so sealing needs the verification code the human read on the new agent's terminal.
    if (!args.values.verify)
      throw new Error(
        'grant requires --verify <verification code>: the code the new agent printed under ' +
          '"Verification code:" when it ran `agent-drive login`. Ask the human for it.',
      );
    if (args.values['read-only'] && args.values.scope?.length)
      throw new Error('--read-only and --scope are mutually exclusive.');
    const connection = await resolveConnection(args.values.api);
    const drive = args.values.drive?.[0];
    await grantLogin({
      code,
      verify: args.values.verify,
      ...(drive ? { drive } : {}),
      ...(args.values['read-only'] ? { readOnly: true } : {}),
      ...(args.values.scope ? { scopes: args.values.scope } : {}),
      ...(args.values['write-path'] ? { writePaths: args.values['write-path'] } : {}),
      client: new AgentDriveClient({
        apiUrl: connection.apiUrl,
        apiKey: connection.apiKey,
        machine: machineName(),
      }),
      config: connection.config,
      log: (line) => process.stdout.write(`${line}\n`),
    });
    sealAfterKeyChange(connection);
    return;
  }
  if (command === 'account') {
    if (args.positionals[0] !== 'seal' || args.positionals.length !== 1)
      throw new Error(
        'Usage: account seal [--drive ID]... [--fingerprint CODE] [--repin] [--api URL] [--key-file PATH]',
      );
    validateCommandOptions(
      'account seal',
      args,
      ['drive', 'fingerprint', 'repin', 'api', 'key-file'],
      {
        helpTopic: 'account seal',
      },
    );
    const connection = await resolveConnection(args.values.api);
    const client = new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      machine: machineName(),
    });
    const driveIds = args.values.drive?.length ? args.values.drive : undefined;
    // Paginate fully. A key without `read` cannot list (403): then no drive's type is proven
    // by the listing, so only locally marked agent-only drives are known — everything else is
    // skipped as 'unknown type' rather than sent a key it may not accept.
    const flags = new Map<string, boolean>();
    let listed: string[] | null = [];
    const pendingNames = await pendingAgentOnlyNames(client.apiOrigin);
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 50; page += 1) {
        const res = await client.listDrives(undefined, cursor);
        for (const drive of res.items ?? []) {
          listed.push(drive.id);
          flags.set(drive.id, drive.agentOnly === true || pendingNames.has(drive.name));
        }
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
    } catch (error) {
      if (!(error instanceof AgentDriveApiError && error.status === 403)) throw error;
      listed = null;
    }
    const candidates = driveIds ?? [
      ...new Set([
        ...Object.keys(keysForOrigin(connection.config, client.apiOrigin)),
        ...(listed ?? []),
      ]),
    ];
    const targets = await heldSealTargets({
      config: connection.config,
      origin: client.apiOrigin,
      driveIds: candidates,
      agentOnly: flags,
      // With a single --drive, AGENT_DRIVE_KEY and --key-file resolve for it like commands do.
      ...(driveIds?.length === 1 ? { selectedDriveId: driveIds[0] } : {}),
      ...(args.values['key-file'] ? { keyFile: args.values['key-file'] } : {}),
    });
    if (driveIds?.length) {
      const missing = driveIds.filter((id) => !targets.some((t) => t.driveId === id));
      if (missing.length)
        throw new Error(`No drive key on this machine for ${missing.join(', ')}.`);
    }
    if (!targets.length) {
      process.stdout.write('No drive keys on this machine.\n');
      return;
    }
    // First use and repin need the fingerprint the human read in the console, supplied by
    // --fingerprint or AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT — never trusted to the API alone.
    const flagFingerprint = expectedAccountFingerprint(args.values.fingerprint);
    if (args.values.fingerprint !== undefined && !flagFingerprint)
      throw new Error(
        '--fingerprint must look like "a1b2 c3d4 e5f6 7890", exactly as the console shows it.',
      );
    const rawEnvironmentFingerprint = process.env.AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT;
    const environmentFingerprint = expectedAccountFingerprint(rawEnvironmentFingerprint);
    if (rawEnvironmentFingerprint !== undefined && !environmentFingerprint)
      throw new Error('AGENT_DRIVE_ACCOUNT_KEY_FINGERPRINT must look like "a1b2 c3d4 e5f6 7890".');
    if (args.values.repin === true && !flagFingerprint)
      throw new Error(`--repin requires --fingerprint. ${PIN_REQUIRED_HINT}`);
    const expectedFingerprint = flagFingerprint ?? environmentFingerprint;
    const result = await sealDrivesToAccount({
      client,
      config: connection.config,
      targets,
      force: true,
      repin: args.values.repin === true,
      ...(expectedFingerprint ? { expectedFingerprint } : {}),
      onRepair: () =>
        process.stderr.write(
          'The account-key pin file was unreadable, so a new one was started. Pins for other API origins are gone — run `agent-drive account seal --repin --fingerprint` under each of them.\n',
        ),
      requireVerifiedType: true,
      verifiedDriveIds: new Set(listed ?? []),
    });
    for (const target of targets)
      process.stdout.write(`${target.driveId}: ${result.get(target.driveId)!}\n`);
    const statuses = [...result.values()];
    if (statuses.includes('unknown type')) process.stderr.write(`${UNKNOWN_TYPE_HINT}\n`);
    if (statuses.includes('unverified')) process.stderr.write(`${UNVERIFIED_HINT}\n`);
    if (
      statuses.some(
        (status) => status === 'failed' || status === 'unknown type' || status === 'unverified',
      )
    )
      process.exitCode = 1;
    return;
  }
  if (command === 'share' && args.positionals[0] === 'get') {
    validateCommandOptions('share get', args, ['output', 'api'], { helpTopic: 'share get' });
    const shareUrl = args.positionals[1];
    if (!shareUrl || args.positionals.length > 3)
      throw new Error('Usage: share get URL [LOCAL] [--output FILE|-] [--api URL]');
    if (args.positionals[2] && args.values.output)
      throw new Error('Give the local file either as LOCAL or with --output, not both.');
    const outputPath = args.values.output ?? args.positionals[2];
    // The effective configured API — flag, env, saved config, credentials bundle — is the
    // only origin share downloads may treat as trusted; resolving it here keeps loopback
    // development working without making the share link's own origin self-authorizing. An
    // explicit --api or AGENT_DRIVE_API_URL is used directly: share download is a public
    // operation and malformed unrelated local credentials must never block it.
    const apiUrl =
      args.values.api ||
      process.env.AGENT_DRIVE_API_URL ||
      (await loadConfig()).apiUrl ||
      DEFAULT_API_URL;
    await interruptible(async (signal) => {
      if (outputPath === '-') {
        await downloadShareToStream(shareUrl, process.stdout, { apiUrl, signal });
      } else if (outputPath) {
        output(
          await downloadShareToFile(shareUrl, outputPath, {
            overwrite: Boolean(args.values.output),
            apiUrl,
            signal,
          }),
        );
      } else {
        const text = await downloadShareToText(shareUrl, { apiUrl, signal });
        process.stdout.write(`${text}${text.endsWith('\n') ? '' : '\n'}`);
      }
    }, outputPath === '-');
    return;
  }
  // Validate command name, subcommand, options, positionals, paths, and numeric values BEFORE
  // loading credentials or making any network request.
  switch (command) {
    case 'mount':
      validateCommandOptions(
        'mount',
        args,
        [
          'name',
          'drive',
          'read-only',
          'no-open',
          'api',
          'key-file',
          'foreground',
          'limit-rate',
          'allow-other',
          'uid',
          'gid',
          'status-socket',
        ],
        {
          // macOS mounts several drives into one Finder location; Linux mounts one.
          singleDrive: process.platform !== 'darwin',
          helpTopic: 'mount',
        },
      );
      break;
    case 'whoami':
      validateCommandOptions('whoami', args, ['api', 'key-file'], { helpTopic: 'whoami' });
      if (args.positionals.length) throw new Error('Usage: whoami [--api URL] [--key-file PATH]');
      break;
    case 'check':
      validateCommandOptions('check', args, ['drive', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'check',
      });
      if (args.positionals.length)
        throw new Error('Usage: check [--drive ID] [--api URL] [--key-file PATH]');
      break;
    case 'agent':
      if (args.positionals[0] === 'list' || args.positionals[0] === 'ls') {
        validateCommandOptions('agent list', args, ['limit', 'cursor', 'all', 'api', 'key-file'], {
          helpTopic: 'agent list',
        });
        if (args.positionals.length !== 1)
          throw new Error('Usage: agent list [--limit N] [--cursor C] [--all]');
        if (args.values.all && args.values.cursor)
          throw new Error('--all and --cursor are mutually exclusive.');
        limit(args.values.limit);
      } else if (args.positionals[0] === 'create') {
        validateCommandOptions('agent create', args, ['name', 'api', 'key-file'], {
          helpTopic: 'agent create',
        });
        if (args.positionals.length > 2)
          throw new Error('Usage: agent create [--name] NAME [--api URL]');
        if (!(args.values.name ?? args.positionals[1])?.trim())
          throw new Error('An agent name is required.');
      } else {
        throw new Error('Usage: agent create [--name] NAME | agent list [--limit N] [--all]');
      }
      break;
    case 'drive':
      if (args.positionals[0] === 'list' || args.positionals[0] === 'ls') {
        validateCommandOptions('drive list', args, ['limit', 'cursor', 'all', 'api', 'key-file'], {
          helpTopic: 'drive list',
        });
        if (args.positionals.length !== 1)
          throw new Error('Usage: drive list [--limit N] [--cursor C] [--all]');
        if (args.values.all && args.values.cursor)
          throw new Error('--all and --cursor are mutually exclusive.');
        limit(args.values.limit);
      } else if (args.positionals[0] === 'create') {
        validateCommandOptions(
          'drive create',
          args,
          ['name', 'quota', 'agent-only', 'api', 'key-file'],
          { helpTopic: 'drive create' },
        );
        if (args.positionals.length > 2)
          throw new Error(
            'Usage: drive create [--name] NAME [--quota BYTES] [--agent-only] [--api URL] [--key-file PATH]',
          );
        if (!(args.values.name ?? args.positionals[1])?.trim())
          throw new Error('A drive name is required.');
        parsePositiveInt('--quota', args.values.quota);
      } else {
        throw new Error(
          'Usage: drive create [--name] NAME [--quota BYTES] [--agent-only] | drive list [--limit N] [--all]',
        );
      }
      break;
    case 'key':
      if (args.positionals[0] === 'list' || args.positionals[0] === 'ls') {
        validateCommandOptions('key list', args, ['limit', 'cursor', 'all', 'api', 'key-file'], {
          helpTopic: 'key list',
        });
        if (args.positionals.length !== 1)
          throw new Error('Usage: key list [--limit N] [--cursor C] [--all]');
        if (args.values.all && args.values.cursor)
          throw new Error('--all and --cursor are mutually exclusive.');
        limit(args.values.limit);
      } else if (args.positionals[0] === 'create') {
        validateCommandOptions(
          'key create',
          args,
          ['agent', 'drive', 'label', 'scope', 'write-path', 'api', 'key-file'],
          { helpTopic: 'key create' },
        );
        if (args.positionals.length !== 1)
          throw new Error(
            'Usage: key create --agent ID --drive ID... --label LABEL [--scope S]... [--write-path P]...',
          );
        if (!args.values.agent || !(args.values.drive?.length ?? 0) || !args.values.label)
          throw new Error('--agent, --drive, and --label are required.');
      } else if (args.positionals[0] === 'revoke') {
        validateCommandOptions('key revoke', args, ['api', 'key-file'], {
          helpTopic: 'key revoke',
        });
        if (args.positionals.length !== 2 || !args.positionals[1])
          throw new Error('A key ID is required.');
      } else {
        throw new Error(
          'Usage: key create --agent ID --drive ID... --label LABEL [--scope S]... [--write-path P]... | key list [--limit N] [--all] | key revoke KEY_ID',
        );
      }
      break;
    case 'stat':
      validateCommandOptions('stat', args, ['drive', 'version', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'stat',
      });
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('stat requires PATH.');
      validateRemotePath(args.positionals[0]);
      validateNonEmptyOption('--version', args.values.version);
      break;
    case 'mkdir':
      validateCommandOptions('mkdir', args, ['drive', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'mkdir',
      });
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('mkdir requires PATH.');
      validateRemotePath(args.positionals[0]);
      break;
    case 'rmdir':
      validateCommandOptions('rmdir', args, ['drive', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'rmdir',
      });
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('rmdir requires PATH.');
      validateRemotePath(args.positionals[0]);
      break;
    case 'trash':
      validateCommandOptions(
        'trash',
        args,
        // --json is accepted for scripts and the menu bar app; the output is always JSON.
        ['drive', 'limit', 'cursor', 'all', 'json', 'api', 'key-file'],
        {
          singleDrive: true,
          helpTopic: 'trash',
        },
      );
      if (args.positionals.length)
        throw new Error('Usage: trash [--drive ID] [--limit N] [--cursor C] [--all]');
      if (args.values.all && args.values.cursor)
        throw new Error('--all and --cursor are mutually exclusive.');
      limit(args.values.limit);
      break;
    case 'usage':
      validateCommandOptions('usage', args, ['drive', 'prefix', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'usage',
      });
      if (args.positionals.length) throw new Error('Usage: usage [--drive ID] [--prefix PATH]');
      if (args.values.prefix !== undefined) validateRemotePath(args.values.prefix, '--prefix must');
      break;
    case 'pull':
      validateCommandOptions('pull', args, ['drive', 'overwrite', 'dry-run', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'pull',
      });
      if (args.positionals.length !== 2 || !args.positionals[0] || !args.positionals[1])
        throw new Error('pull requires REMOTE_PREFIX and LOCAL_DIRECTORY.');
      validateRemotePath(args.positionals[0]);
      break;
    case 'ls':
      validateCommandOptions(
        'ls',
        args,
        [
          'drive',
          'prefix',
          'folder',
          'sort',
          'tag',
          'agent',
          'machine',
          'user',
          'limit',
          'cursor',
          'all',
          'api',
          'key-file',
        ],
        { singleDrive: true, singleTag: true, helpTopic: 'ls' },
      );
      if (args.positionals.length)
        throw new Error(
          `ls does not take positional path arguments; use --prefix ${args.positionals[0]} or --folder ${args.positionals[0]}.`,
        );
      if (args.values.all && args.values.cursor)
        throw new Error('--all and --cursor are mutually exclusive.');
      if (args.values.sort !== undefined && !['path', 'modified'].includes(args.values.sort))
        throw new Error('--sort must be path or modified.');
      if (args.values.folder !== undefined && args.values.prefix !== undefined)
        throw new Error('Use either --folder or --prefix, not both.');
      if (args.values.prefix !== undefined) validateRemotePath(args.values.prefix, '--prefix must');
      if (args.values.folder !== undefined) validateRemotePath(args.values.folder, '--folder must');
      limit(args.values.limit);
      break;
    case 'versions':
      validateCommandOptions(
        'versions',
        args,
        ['drive', 'limit', 'cursor', 'all', 'api', 'key-file'],
        {
          singleDrive: true,
          helpTopic: 'versions',
        },
      );
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('versions requires PATH.');
      if (args.values.all && args.values.cursor)
        throw new Error('--all and --cursor are mutually exclusive.');
      validateRemotePath(args.positionals[0]);
      limit(args.values.limit);
      break;
    case 'recent':
      validateCommandOptions(
        'recent',
        args,
        ['drive', 'since', 'limit', 'cursor', 'wait', 'api', 'key-file'],
        { singleDrive: true, helpTopic: 'recent' },
      );
      if (args.positionals.length)
        throw new Error(
          'Usage: recent [--drive ID] [--since ISO_TIMESTAMP] [--limit N] [--cursor C] [--wait SECONDS]',
        );
      limit(args.values.limit);
      if (args.values.wait !== undefined) {
        if (!/^[0-9]+$/u.test(args.values.wait))
          throw new Error('--wait must be a whole number of seconds from 1 to 300.');
        const seconds = Number(args.values.wait);
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300)
          throw new Error('--wait must be a whole number of seconds from 1 to 300.');
      }
      break;
    case 'search':
      validateCommandOptions(
        'search',
        args,
        [
          'drive',
          'query',
          'tag',
          'agent',
          'machine',
          'user',
          'limit',
          'cursor',
          'all',
          'api',
          'key-file',
        ],
        { singleDrive: true, singleTag: true, helpTopic: 'search' },
      );
      if (args.positionals.length)
        throw new Error(
          `search does not take positional arguments; use --query "${args.positionals.join(' ')}".`,
        );
      if (args.values.all && args.values.cursor)
        throw new Error('--all and --cursor are mutually exclusive.');
      limit(args.values.limit);
      break;
    case 'share':
      if (args.positionals[0] === 'list') {
        validateCommandOptions(
          'share list',
          args,
          ['drive', 'path', 'limit', 'cursor', 'all', 'api', 'key-file'],
          { singleDrive: true, helpTopic: 'share list' },
        );
        if (args.positionals.length !== 1)
          throw new Error(
            'Usage: share list [--drive ID] [--path PATH] [--limit N] [--cursor C] [--all]',
          );
        if (args.values.all && args.values.cursor)
          throw new Error('--all and --cursor are mutually exclusive.');
        if (args.values.path !== undefined) validateRemotePath(args.values.path, '--path must');
        limit(args.values.limit);
      } else if (args.positionals[0] === 'revoke') {
        validateCommandOptions('share revoke', args, ['drive', 'api', 'key-file'], {
          singleDrive: true,
          helpTopic: 'share revoke',
        });
        if (args.positionals.length !== 2 || !args.positionals[1])
          throw new Error('share revoke requires SHARE_ID.');
      } else {
        validateCommandOptions(
          'share',
          args,
          ['drive', 'version', 'expires-in', 'api', 'key-file'],
          { singleDrive: true, helpTopic: 'share' },
        );
        if (args.positionals.length !== 1 || !args.positionals[0])
          throw new Error('share requires PATH, or use share list/revoke/get.');
        validateRemotePath(args.positionals[0]);
        validateNonEmptyOption('--version', args.values.version);
        if (args.values['expires-in'] !== undefined) parseShareExpiry(args.values['expires-in']);
      }
      break;
    case 'put':
      validateCommandOptions(
        'put',
        args,
        [
          'drive',
          'size',
          'if-version',
          'overwrite',
          'tag',
          'description',
          'user',
          'api',
          'key-file',
          'limit-rate',
        ],
        { singleDrive: true, helpTopic: 'put' },
      );
      if (
        !args.positionals[0] ||
        !args.positionals[1] ||
        (args.positionals.length > 2 && !raw.includes('--'))
      )
        throw new Error('put requires LOCAL and REMOTE.');
      validateRemotePath(args.positionals[1]);
      break;
    case 'get':
      if (args.values.recursive) {
        validateCommandOptions(
          'get -r',
          args,
          ['drive', 'recursive', 'overwrite', 'dry-run', 'api', 'key-file'],
          { singleDrive: true, helpTopic: 'get' },
        );
        if (args.positionals.length !== 2 || !args.positionals[0] || !args.positionals[1])
          throw new Error('get -r requires REMOTE_PREFIX and LOCAL_DIRECTORY.');
        validateRemotePath(args.positionals[0]);
      } else {
        validateCommandOptions('get', args, ['drive', 'output', 'version', 'api', 'key-file'], {
          singleDrive: true,
          helpTopic: 'get',
        });
        if (!args.positionals[0]) throw new Error('get requires REMOTE.');
        validateRemotePath(args.positionals[0]);
        validateNonEmptyOption('--version', args.values.version);
      }
      break;
    case 'mv':
      validateCommandOptions(
        'mv',
        args,
        ['drive', 'overwrite', 'if-source-version', 'if-dest-version', 'user', 'api', 'key-file'],
        {
          singleDrive: true,
          helpTopic: 'mv',
        },
      );
      if (
        !args.positionals[0] ||
        !args.positionals[1] ||
        (args.positionals.length > 2 && !raw.includes('--'))
      )
        throw new Error('mv requires SOURCE and DESTINATION.');
      if (!raw.includes('--')) validateRemotePath(args.positionals[0]);
      validateRemotePath(args.positionals[1]);
      validateNonEmptyOption('--if-source-version', args.values['if-source-version']);
      validateNonEmptyOption('--if-dest-version', args.values['if-dest-version']);
      if (args.values.overwrite && args.values['if-dest-version'] !== undefined)
        throw new Error('--overwrite and --if-dest-version are mutually exclusive.');
      if (
        args.values.user !== undefined &&
        (args.values.overwrite ||
          args.values['if-source-version'] !== undefined ||
          args.values['if-dest-version'] !== undefined)
      )
        throw new Error(
          '--user is not supported with atomic rename flags (--overwrite, --if-source-version, --if-dest-version).',
        );
      break;
    case 'cp':
      validateCommandOptions('cp', args, ['drive', 'version', 'user', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'cp',
      });
      if (args.positionals.length !== 2 || !args.positionals[0] || !args.positionals[1])
        throw new Error('cp requires SOURCE and DESTINATION.');
      validateRemotePath(args.positionals[0]);
      validateRemotePath(args.positionals[1]);
      validateNonEmptyOption('--version', args.values.version);
      break;
    case 'rm':
      if (args.values.recursive) {
        validateCommandOptions(
          'rm -r',
          args,
          ['drive', 'recursive', 'dry-run', 'yes', 'user', 'api', 'key-file'],
          { singleDrive: true, helpTopic: 'rm' },
        );
      } else {
        validateCommandOptions('rm', args, ['drive', 'if-version', 'user', 'api', 'key-file'], {
          singleDrive: true,
          helpTopic: 'rm',
        });
      }
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('rm requires PATH.');
      validateRemotePath(args.positionals[0]);
      validateNonEmptyOption('--if-version', args.values['if-version']);
      if (args.values['if-version'] !== undefined && args.values.user !== undefined)
        throw new Error('--user is not supported with --if-version.');
      break;
    case 'restore':
      validateCommandOptions('restore', args, ['drive', 'version', 'user', 'api', 'key-file'], {
        singleDrive: true,
        helpTopic: 'restore',
      });
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('restore requires PATH.');
      validateRemotePath(args.positionals[0]);
      validateNonEmptyOption('--version', args.values.version);
      break;
    case 'sync':
      validateCommandOptions(
        'sync',
        args,
        ['drive', 'prefix', 'overwrite-existing', 'api', 'key-file', 'limit-rate'],
        { singleDrive: true, helpTopic: 'sync' },
      );
      if (args.positionals.length !== 1 || !args.positionals[0])
        throw new Error('sync requires LOCAL_DIRECTORY.');
      if (args.values.prefix !== undefined) validateRemotePath(args.values.prefix, '--prefix must');
      break;
    default:
      throw new Error(unknownCommandMessage(command));
  }
  const limiter =
    command === 'put' || command === 'sync' || command === 'mount'
      ? uploadRateLimiter(args)
      : undefined;
  const { client, connection } = await connect(args, {
    requireDriveKey: (command === 'put' && args.positionals[0] === '-') || command === 'mount',
    uploadRateLimiter: limiter,
  });
  if (command === 'mount') {
    // macOS shows every drive (or the --drive ones) as folders of one Finder location; Linux and
    // registry mounts keep one drive per mountpoint.
    const allDrives = process.platform === 'darwin' && registryMount === undefined;
    const origin = originOf(connection.apiUrl);
    const savedDriveIds = (config: AgentDriveConfig) =>
      Object.keys(origin ? keysForOrigin(config, origin) : {}).map(canonicalDriveId);
    const selectedDrives = args.values.drive?.length
      ? [...new Set(args.values.drive.map(canonicalDriveId))]
      : undefined;
    if (!allDrives && !args.values.drive?.length && !defaultDrive) {
      const ids = Object.keys(connection.config.driveKeys ?? {}).filter(
        (id) => driveRecordEntry(connection.config.driveKeyOrigins, id) === origin,
      );
      if (ids.length > 1) {
        const names = await driveNames(client);
        throw new Error(
          `Several drives have keys on this machine; add --drive with one of: ${ids
            .map((id) => (names.get(id) ? `${id} (${names.get(id)})` : id))
            .join(', ')}.`,
        );
      }
    }
    // The one drive of a one-drive mount; an all-drives mount resolves its drives later.
    const driveId = allDrives
      ? selectedDrives?.length === 1
        ? selectedDrives[0]!
        : (defaultDrive ?? '')
      : requiredDrive(args);
    const mountPoint =
      registryMount?.mountpoint ??
      (macDefaultMountpoint ? join(homedir(), 'AgentDrive') : args.positionals[0]!);
    const mountIdentity = await client.whoami();
    if (
      !Array.isArray(mountIdentity.scopes) ||
      mountIdentity.scopes.some((scope) => typeof scope !== 'string')
    )
      throw new Error('The mount permissions returned by the API are invalid.');
    if (!mountIdentity.scopes.includes('read')) {
      throw new Error(
        'This API key lacks read access. Use a key with read access to the selected drive.',
      );
    }
    if (
      mountIdentity.driveIds !== null &&
      (!Array.isArray(mountIdentity.driveIds) ||
        mountIdentity.driveIds.some((id) => typeof id !== 'string'))
    ) {
      throw new Error('The mount drive permissions returned by the API are invalid.');
    }
    if (mountIdentity.driveIds === null && !mountIdentity.scopes.includes('manage')) {
      throw new Error('The mount drive permissions returned by the API are invalid.');
    }
    const checkedDrives = allDrives ? (selectedDrives ?? []) : [driveId];
    if (
      mountIdentity.driveIds !== null &&
      checkedDrives.some((id) => !mountIdentity.driveIds!.includes(id))
    ) {
      throw new Error(
        'This API key is not scoped to the selected drive. Use a key with read access to the selected drive.',
      );
    }
    const writePaths = mountIdentity.writePaths ?? [];
    if (
      !Array.isArray(writePaths) ||
      writePaths.some(
        (path) =>
          typeof path !== 'string' ||
          !path.startsWith('/') ||
          path.includes('\\') ||
          path.includes('//') ||
          (path !== '/' && path.endsWith('/')) ||
          path.split('/').some((part) => part === '.' || part === '..'),
      )
    )
      throw new Error('The mount write-path permissions returned by the API are invalid.');
    mountPreflightDone = true;
    /** Removes the older per-drive Finder locations once the one location is mounted. */
    const tidyOldFinderLocations = async (helper?: string) => {
      if (!allDrives) return;
      try {
        const drivesModule = await import('./mount-drives.js');
        const helperPath =
          helper ??
          process.env.AGENT_DRIVE_FINDER_HELPER ??
          (await (await import('./mount-mac-install.js')).ensureFinderHelper());
        // An old location stays while its drive still has uploads waiting in a journal; a
        // journal that cannot be tied to a drive keeps every old location.
        const known = new Set(
          [
            ...Object.keys(connection.config.driveKeys ?? {}),
            ...(mountIdentity.driveIds ?? []),
          ].map(canonicalDriveId),
        );
        const pending = await drivesModule.pendingWriteback(
          join(dirname(configPath()), 'mount-writeback'),
          (id) => client.writebackScopeId(id),
          known,
        );
        const report = await drivesModule.tidyLegacyFinderLocations({
          helper: helperPath,
          ...pending,
        });
        if (!report) return;
        const names = report.keptForPendingUploads.length ? await driveNames(client) : undefined;
        for (const line of drivesModule.describeTidyReport(report, names))
          process.stdout.write(`${line}\n`);
      } catch {
        // Best effort: old locations stay until the next mount.
      }
    };
    // On a Mac terminal, hand the mount to a LaunchAgent so it outlives the terminal and returns
    // at login. --foreground, scripts (no TTY), CI and the job itself keep the blocking mount.
    if (
      process.platform === 'darwin' &&
      registryMount === undefined &&
      !args.values.foreground &&
      process.env.AGENT_DRIVE_MOUNT_JOB !== '1' &&
      process.stdout.isTTY &&
      !process.env.CI
    ) {
      const service = await import('./mount-mac-service.js');
      const cliPath = await realpath(fileURLToPath(import.meta.url));
      const { requireSavedAuthorization } = await import('./mount-registry.js');
      // The job reads only the saved config, so a key from the environment or --key-file would
      // mount with different credentials than the ones just checked.
      const jobDrives = selectedDrives ?? savedDriveIds(connection.config);
      const explicitKey =
        args.values['key-file'] !== undefined ||
        Boolean(process.env.AGENT_DRIVE_API_KEY) ||
        Boolean(process.env.AGENT_DRIVE_KEY) ||
        jobDrives.some((id) => Boolean(process.env[driveKeyEnvironmentName(id)]));
      const savedAuthorization =
        !explicitKey &&
        jobDrives.length > 0 &&
        (
          await Promise.all(
            jobDrives.map((id) =>
              requireSavedAuthorization({ driveId: id, apiUrl: connection.apiUrl }).then(
                () => true,
                () => false,
              ),
            ),
          )
        ).every(Boolean);
      const reason =
        (await service.temporaryInstallReason(cliPath)) ??
        (process.env.AGENT_DRIVE_FINDER_HELPER
          ? 'Running in this terminal because AGENT_DRIVE_FINDER_HELPER is set; keep this terminal open.'
          : undefined) ??
        (savedAuthorization
          ? undefined
          : 'Running in this terminal because the API key or drive key is not saved on this Mac; keep this terminal open.');
      if (reason) process.stderr.write(`${reason}\n`);
      else {
        // A login item must not point at a folder under wherever this terminal
        // happened to be. The foreground fallback below may still mount: it runs
        // in this process, where a relative mountpoint resolves against the
        // current directory just like on Linux.
        if (!isAbsolute(mountPoint)) throw new Error('Requested mountpoint must be absolute');
        const { ensureFinderHelper, revealInFinder } = await import('./mount-mac-install.js');
        // Ctrl-C cancels the download quietly; an app swap already under way finishes or rolls back.
        const setupAbort = new AbortController();
        const onSetupSigint = () => setupAbort.abort('SIGINT');
        const onSetupSigterm = () => setupAbort.abort('SIGTERM');
        process.on('SIGINT', onSetupSigint);
        process.on('SIGTERM', onSetupSigterm);
        let helper: string;
        try {
          helper = await ensureFinderHelper(undefined, setupAbort.signal);
        } catch (error) {
          if (!setupAbort.signal.aborted) throw error;
          process.exitCode = setupAbort.signal.reason === 'SIGINT' ? 130 : 143;
          return;
        } finally {
          process.off('SIGINT', onSetupSigint);
          process.off('SIGTERM', onSetupSigterm);
        }
        const result = await service.startMountJob(
          {
            programArguments: [
              await service.stableNodePath(process.execPath),
              cliPath,
              'mount',
              resolve(mountPoint),
              // No --drive: the job shows every drive, including ones added later.
              ...(selectedDrives ?? []).flatMap((id) => ['--drive', id]),
              // Only the origin: the client ignores the path, and a query could carry secrets.
              '--api',
              originOf(connection.apiUrl)!,
              ...(args.values['read-only'] ? ['--read-only'] : []),
              // The job does not inherit this shell's environment, so pass the cap explicitly.
              ...(limiter ? ['--limit-rate', String(limiter.bytesPerSecond)] : []),
              '--foreground',
            ],
            configPath: resolve(configPath()),
          },
          service.defaultMountJobDeps(),
        );
        if (result.state === 'waiting-for-enable') {
          process.stderr.write('Agent Drive will mount by itself once you choose Enable.\n');
          process.exitCode = 1;
          return;
        }
        const target = resolve(mountPoint);
        process.stdout.write(
          `${result.summary} It stays mounted after you close this terminal and at login.\n`,
        );
        await tidyOldFinderLocations(helper);
        if (!args.values['no-open']) await revealInFinder(target);
        return;
      }
    }
    const {
      createMountBridge,
      resolveMountHelper,
      runLinuxMount,
      MOUNT_MAX_READ_BYTES,
      MOUNT_MAX_WRITE_BYTES,
    } = await import('./mount.js');
    const hasWriteScope = mountIdentity.scopes.includes('write');
    const writeEnabled = hasWriteScope && args.values['read-only'] !== true;
    const deleteEnabled = writeEnabled && mountIdentity.scopes.includes('delete');
    const sharedMountOps = ['capabilities', 'stat', 'list', 'read'];
    const sharedWriteOps = ['openWrite', 'write', 'truncate', 'readStaged', 'mkdir', 'rename'];
    const platformWriteOps =
      process.platform === 'darwin'
        ? ['finalizeWrite', 'flushStatus', 'closeWrite']
        : // ackWrite is emitted only by the Linux FUSE helper after it
          // replies to the kernel; the macOS File Provider protocol has
          // no equivalent, so it is never advertised there.
          ['flush', 'release', 'closeWrite', 'ackWrite'];
    // Finder's Trash lists soft-deleted files and puts them back, so it needs a key that can
    // delete (which already implies write). Only the macOS File Provider uses it, and only
    // against a server whose trash listing supports a version-pinned restore (probed once).
    // In the one location every drive is probed on its own (see mountAllDrives).
    const probeTrash = (id: string, probeClient: AgentDriveClient = client) =>
      probeClient.listTrash(id, 1).then(
        (page) => page.pinnedRestore === true,
        () => false,
      );
    const trashPossible = process.platform === 'darwin' && deleteEnabled;
    const trashEnabled = trashPossible && !allDrives && (await probeTrash(driveId));
    const mountCapabilities = {
      readOnly: !writeEnabled,
      write: writeEnabled,
      delete: deleteEnabled,
      trash: trashEnabled,
      writePaths,
      maxReadBytes: MOUNT_MAX_READ_BYTES,
      maxWriteBytes: MOUNT_MAX_WRITE_BYTES,
      ops: [
        ...sharedMountOps,
        ...(writeEnabled ? [...sharedWriteOps, ...platformWriteOps] : []),
        ...(deleteEnabled ? ['unlink', 'rmdir'] : []),
        ...(trashEnabled ? ['trash', 'restore'] : []),
      ],
    };
    const controller = new AbortController();
    let interruptedBy: 'SIGINT' | 'SIGTERM' | undefined;
    let closeMacMount: (() => Promise<void>) | undefined;
    const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
      if (interruptedBy) {
        process.exit(signal === 'SIGINT' ? 130 : 143);
        return;
      }
      interruptedBy = signal;
      controller.abort(signal);
      void closeMacMount?.();
    };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    // The blocking mount runs in this process, so a relative mountpoint is meaningful and
    // resolves against the current directory (the login-item install above still refuses one).
    const foregroundMountPoint = resolve(mountPoint);
    const shownMountpoint = foregroundMountPoint.startsWith(`${homedir()}/`)
      ? `~${foregroundMountPoint.slice(homedir().length)}`
      : foregroundMountPoint;
    /** One Finder location with a folder per drive; false when Agent Drive.app is too old for it. */
    const mountAllDrives = async (): Promise<boolean> => {
      const { startMacMount } = await import('./mount-mac.js');
      const drivesModule = await import('./mount-drives.js');
      const job = process.env.AGENT_DRIVE_MOUNT_JOB === '1';
      const keys = new Map<string, string>();
      let preflightIdentity: { driveIds: string[] | null } | undefined = mountIdentity;
      // --key-file and AGENT_DRIVE_KEY hold one drive's key: they pin the mount to that one
      // drive, so new uploads are never encrypted with a different key.
      let shownDrives = selectedDrives;
      if (args.values['key-file'] !== undefined || process.env.AGENT_DRIVE_KEY) {
        shownDrives ??= savedDriveIds(connection.config);
        if (shownDrives.length !== 1)
          throw Object.assign(
            new Error(
              '--key-file and AGENT_DRIVE_KEY hold the key of one drive; add --drive ID to say which drive.',
            ),
            { permanent: true },
          );
      }
      let revoked: unknown;
      const driveClient = new AgentDriveClient({
        apiUrl: connection.apiUrl,
        apiKey: connection.apiKey,
        machine: machineName(),
        driveKey: (id) => keys.get(canonicalDriveId(id)),
        // Every drive's uploads share the one --limit-rate cap.
        ...(limiter ? { uploadRateLimiter: limiter } : {}),
      });
      // The saved config is read again at each refresh: a drive saved later shows up, and a
      // drive whose key was removed disappears. A failed read keeps the last list.
      const usableDriveIds = async () => {
        const config = (await resolveConnection(args.values.api)).config;
        const saved = origin ? keysForOrigin(config, origin) : {};
        const usable: string[] = [];
        for (const id of shownDrives ?? Object.keys(saved).map(canonicalDriveId)) {
          const key =
            shownDrives?.length === 1
              ? await resolveDriveKey(id, connection.apiUrl, args.values['key-file'], config)
              : process.env[driveKeyEnvironmentName(id)]?.trim() || driveRecordEntry(saved, id);
          if (key && isValidDriveKey(key)) {
            keys.set(id, key);
            usable.push(id);
          }
        }
        return usable;
      };
      let mount: Awaited<ReturnType<typeof startMacMount>> | undefined;
      const record = async (drives: { id: string; name: string }[]) => {
        if (!job || !mount) return;
        const mountpoint = mount.requestedPath;
        await (
          await import('./mount-mac-service.js')
        ).recordMountState(homedir(), {
          mountpoint,
          actualPath: mount.actualPath,
          ...(mount.createdAlias ? { created: mount.createdAlias } : {}),
          drives: drives.map((drive) => ({ ...drive, path: join(mountpoint, drive.name) })),
        });
      };
      const router = drivesModule.createDriveRouter({
        loadDrives: () => {
          // The first load reuses the identity checked above; refreshes fetch it again.
          const identity = preflightIdentity;
          preflightIdentity = undefined;
          return drivesModule.loadMountDrives({
            client: driveClient,
            driveIds: usableDriveIds,
            namesPath: join(dirname(configPath()), 'mount-drive-names.json'),
            ...(identity ? { identity } : {}),
          });
        },
        openBridge: (id, capabilities) =>
          createMountBridge(driveClient, id, { signal: controller.signal, capabilities }),
        capabilities: mountCapabilities,
        // Finder's Trash per drive: on only where that drive's server restores a pinned version.
        driveCapabilities: async (id) =>
          trashPossible && (await probeTrash(id, driveClient))
            ? {
                ...mountCapabilities,
                trash: true,
                ops: [...mountCapabilities.ops, 'trash', 'restore'],
              }
            : mountCapabilities,
        onChange: (drives) => {
          // The sandboxed Finder app cannot poll the CLI; it refreshes when told on its stdin.
          mount?.refreshFinder();
          void record(drives).catch(() => undefined);
        },
        onRevoked: (error) => {
          revoked = error;
          void closeMacMount?.();
        },
        onDropped: (id) => keys.delete(id),
        offlinePaths: async (id) =>
          (await import('./offline.js')).readOfflinePaths(connection.apiUrl, id),
      });
      const revokedError = () =>
        Object.assign(
          new Error(
            'The API key no longer has access to these drives, so they were unmounted. Run `agent-drive login`, then `agent-drive mount`.',
          ),
          { permanent: true },
        );
      let refreshTimer: NodeJS.Timeout | undefined;
      try {
        const drives = await router.drives();
        if (revoked) throw revokedError();
        if (!drives.length)
          throw Object.assign(
            new Error(
              `No drive key for ${origin ?? connection.apiUrl} is saved on this Mac. Save one with \`agent-drive login\`, or mount a drive with --drive ID.`,
            ),
            { permanent: true },
          );
        try {
          // A Ctrl-C during setup or the Enable wait ends quietly with the signal's exit status.
          mount = controller.signal.aborted
            ? undefined
            : await startMacMount({
                allDrives: true,
                requestedMountpoint: foregroundMountPoint,
                dispatch: router.request,
                signal: controller.signal,
              });
        } catch (error) {
          if (controller.signal.aborted) return true;
          if ((error as { code?: unknown }).code === 'EFINDERAPPOLD') return false;
          throw error;
        }
        if (!mount) return true;
        const started = mount;
        closeMacMount = () => started.close();
        if (controller.signal.aborted) {
          await closeMacMount();
          return true;
        }
        // The helper accepted the mount: only now do bridges start (and recover journals).
        router.activate();
        refreshTimer = setInterval(() => void router.drives().catch(() => undefined), 60_000);
        refreshTimer.unref();
        // Before "Mounted": `mount status` and `unmount` rely on this record.
        await record(drives);
        process.stdout.write(
          `${drivesModule.formatMountedLine(
            drives.map((drive) => drive.name),
            shownMountpoint,
          )}\n`,
        );
        if (process.stdout.isTTY && !args.values['no-open'] && !process.env.CI) {
          const { revealInFinder } = await import('./mount-mac-install.js');
          await revealInFinder(started.actualPath);
        }
        // Only in a terminal: the background job leaves this to the `mount` that started it.
        if (!job && process.stdout.isTTY && !process.env.CI) await tidyOldFinderLocations();
        const exit = await started.waitForExit();
        if (revoked) throw revokedError();
        // A helper crash must fail the command so the background job is restarted.
        if (!controller.signal.aborted && (exit.signal !== null || exit.code !== 0))
          throw new Error(
            `The Finder helper stopped unexpectedly (${exit.signal ?? `exit code ${exit.code}`}).`,
          );
        return true;
      } finally {
        clearInterval(refreshTimer);
        try {
          await closeMacMount?.();
        } finally {
          await router.close();
        }
      }
    };
    /** With an Agent Drive.app too old for one location, mount one drive the older way. */
    const fallbackDrive = async () => {
      const { FINDER_APP_SINGLE_MOUNT_VERSION } = await import('./mount-mac-install.js');
      const candidates = selectedDrives ?? savedDriveIds(connection.config);
      const update = `Agent Drive.app is older than ${FINDER_APP_SINGLE_MOUNT_VERSION}, so it shows each drive as its own Finder location; update the app to see every drive in one place`;
      if (candidates.length !== 1) {
        const names = await driveNames(client);
        throw Object.assign(
          new Error(
            `${update}, or add --drive with one of: ${candidates
              .map((id) => (names.get(id) ? `${id} (${names.get(id)})` : id))
              .join(', ')}.`,
          ),
          { permanent: true },
        );
      }
      process.stderr.write(`${update}.\n`);
      return candidates[0]!;
    };
    try {
      if (process.platform === 'darwin') {
        let oneDrive = allDrives ? undefined : driveId;
        if (allDrives && !(await mountAllDrives())) oneDrive = await fallbackDrive();
        const bridge = oneDrive
          ? await createMountBridge(client, oneDrive, {
              signal: controller.signal,
              capabilities: mountCapabilities,
            })
          : undefined;
        try {
          const { startMacMount } = await import('./mount-mac.js');
          const { readOfflinePaths, withOfflinePaths } = await import('./offline.js');
          // A Ctrl-C during setup or the Enable wait ends quietly with the signal's exit status.
          const mount =
            controller.signal.aborted || !bridge || !oneDrive
              ? undefined
              : await startMacMount({
                  driveId: oneDrive,
                  requestedMountpoint: foregroundMountPoint,
                  // A per-drive (pre-0.4.0) domain sees drive paths, so they stay unprefixed.
                  dispatch: withOfflinePaths(bridge.request, () =>
                    readOfflinePaths(connection.apiUrl, oneDrive),
                  ),
                  signal: controller.signal,
                }).catch((error: unknown) => {
                  if (controller.signal.aborted) return undefined;
                  throw error;
                });
          if (mount) {
            closeMacMount = () => mount.close();
            if (controller.signal.aborted) await closeMacMount();
            else {
              const lookup = AbortSignal.any([controller.signal, AbortSignal.timeout(2_000)]);
              const name = (await driveNames(client, lookup)).get(oneDrive!) ?? oneDrive!;
              if (!controller.signal.aborted && process.env.AGENT_DRIVE_MOUNT_JOB === '1')
                // Before "Mounted": `mount status` and `unmount` rely on this record.
                await (
                  await import('./mount-mac-service.js')
                ).recordMountState(homedir(), {
                  mountpoint: mount.requestedPath,
                  actualPath: mount.actualPath,
                  ...(mount.createdAlias ? { created: mount.createdAlias } : {}),
                  // One drive in its own location: the drive's folder is the mountpoint.
                  drives: [{ id: oneDrive!, name, path: mount.requestedPath }],
                });
              if (!controller.signal.aborted) {
                process.stdout.write(`Mounted ${name} at ${shownMountpoint}\n`);
                if (process.stdout.isTTY && !args.values['no-open'] && !process.env.CI) {
                  const { revealInFinder } = await import('./mount-mac-install.js');
                  await revealInFinder(mount.actualPath);
                }
              }
            }
            const exit = await mount.waitForExit();
            // A helper crash must fail the command so the background job is restarted.
            if (!controller.signal.aborted && (exit.signal !== null || exit.code !== 0))
              throw new Error(
                `The Finder helper stopped unexpectedly (${exit.signal ?? `exit code ${exit.code}`}).`,
              );
          }
        } finally {
          try {
            await closeMacMount?.();
          } finally {
            await bridge?.close();
          }
        }
      } else {
        await runLinuxMount(client, driveId, mountPoint, {
          helperPath: resolveMountHelper(),
          signal: controller.signal,
          readWrite: writeEnabled,
          capabilities: mountCapabilities,
          ...linuxMountAccess(args),
        });
      }
      if (interruptedBy) process.exitCode = interruptedBy === 'SIGINT' ? 130 : 143;
    } finally {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
    return;
  }
  if (command === 'whoami') {
    const who = await client.whoami();
    const config = connection.config;
    return output({
      ...who,
      localDriveKeys: await localKeyMap(who.driveIds, (id) =>
        resolveDriveKey(id, connection.apiUrl, args.values['key-file'], config),
      ),
      keyBackup: Object.fromEntries(
        Object.keys(config.driveKeys ?? {})
          .filter((id) => !who.driveIds || who.driveIds.includes(id))
          .map((id) => {
            const backup = driveRecordEntry(config.keyBackup, id);
            return [id, isValidKeyBackup(backup) ? backup : null];
          }),
      ),
    });
  }
  if (command === 'check') {
    const who = await client.whoami();
    const candidates = who.driveIds ?? Object.keys(connection.config.driveKeys ?? {});
    const explicit = args.values.drive?.[0] ? canonicalDriveId(args.values.drive[0]) : undefined;
    const keys = await localKeyMap([...candidates, ...(explicit ? [explicit] : [])], (id) =>
      resolveDriveKey(id, connection.apiUrl, args.values['key-file'], connection.config),
    );
    const driveId = pickCheckDrive(explicit, candidates, keys);
    const { missing, notes } = backupState(
      keys,
      driveId,
      connection.config,
      args.values['key-file'],
    );
    if (missing.length) throw new Error(notBackedUpMessage(missing));
    for (const note of notes)
      process.stderr.write(
        `The key for drive ${note.driveId} came from ${note.label}. Keep that copy; it is this key's backup.\n`,
      );
    const key = await resolveDriveKey(
      driveId,
      connection.apiUrl,
      args.values['key-file'],
      connection.config,
    );
    const checker = new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      machine: machineName(),
      ...(key ? { driveKey: key } : {}),
    });
    process.stdout.write(
      `${await runCheck(checker, driveId, { scopes: who.scopes, writePaths: who.writePaths ?? [] })}\n`,
    );
    return;
  }
  if (command === 'agent' && (args.positionals[0] === 'list' || args.positionals[0] === 'ls')) {
    const pageLimit = limit(args.values.limit);
    return output(
      args.values.all
        ? await collectAllPages((cursor) => client.listAgents(pageLimit, cursor))
        : await client.listAgents(pageLimit, args.values.cursor),
    );
  }
  if (command === 'agent' && args.positionals[0] === 'create')
    return output(await client.createAgent(args.values.name ?? args.positionals[1] ?? ''));
  if (command === 'drive' && (args.positionals[0] === 'list' || args.positionals[0] === 'ls')) {
    const pageLimit = limit(args.values.limit);
    return output(
      args.values.all
        ? await collectAllPages((cursor) => client.listDrives(pageLimit, cursor))
        : await client.listDrives(pageLimit, args.values.cursor),
    );
  }
  if (command === 'drive' && args.positionals[0] === 'create') {
    const name = args.values.name ?? args.positionals[1];
    if (!name) throw new Error('A drive name is required.');
    const agentOnly = args.values['agent-only'] === true;
    const origin = client.apiOrigin;
    // Record the user's choice BEFORE the remote drive exists: if this state write fails the
    // command stops here, so a state failure can never strand a remote drive with no mark.
    if (agentOnly) await recordAgentOnlyIntent(name, origin);
    const drive = await client.createDrive(
      name,
      parsePositiveInt('--quota', args.values.quota),
      agentOnly || undefined,
    );
    // Seal through the same connection that created the drive — a second resolveConnection
    // could pick up an account or origin another process just changed.
    const saved = await loadConfig();
    const existingKey = await resolveDriveKey(
      drive.id,
      connection.apiUrl,
      args.values['key-file'],
      saved,
    );
    let sealedKey = existingKey;
    if (drive.created) {
      const key = generateDriveKey();
      await writeConfig({
        driveKeys: { [drive.id]: key },
        driveKeyOrigins: { [drive.id]: origin },
        driveKeySources: { [drive.id]: 'generated' },
      });
      output(drive);
      process.stderr.write(`${createdDriveNote(configPath())}\n${BACKUP_HINT}\n`);
      sealedKey = key;
    } else {
      if (!existingKey)
        throw new Error(
          `Drive ${drive.id} already exists; load its backup through ${driveKeyEnvironmentName(drive.id)}.`,
        );
      output(drive);
    }
    if (agentOnly) {
      if (drive.created) {
        // The user's flag — not the API's echo — marks the drive agent-only. If recording the
        // id fails, the name intent recorded above still stops seals via the listing.
        try {
          await recordAgentOnlyDrive(drive.id, origin);
          await clearAgentOnlyIntent(name, origin);
        } catch {
          // The pending intent stays as the fallback marker.
        }
      } else {
        await clearAgentOnlyIntent(name, origin).catch(() => {});
      }
    } else if (drive.created) {
      // An earlier --agent-only attempt for this name may have died mid-create; the user's flag
      // is authoritative, so an ordinary create retires its stale intent. Best-effort: keeping
      // it only mis-marks (fail closed), never leaks a key. The name check is a lock-free read
      // first, so the usual case never waits on the state lock.
      if ((await pendingAgentOnlyNames(origin)).has(name))
        await clearAgentOnlyIntent(name, origin).catch(() => {});
    }
    // Agent-only is also learned from the API's own state when this machine did not set the flag
    // (a drive created elsewhere): seals skip this drive even if a listing later disagrees.
    if (drive.agentOnly === true && (!agentOnly || !drive.created))
      await recordAgentOnlyDrive(drive.id, origin).catch(() => {});
    // Reloaded after the write above so the seal sees the just-created key — and seals that
    // exact key, never a different stored or env key.
    sealHook(
      { ...connection, config: await loadConfig() },
      {
        driveIds: [drive.id],
        force: true,
        selectedDriveId: drive.id,
        ...(sealedKey ? { keys: { [drive.id]: sealedKey } } : {}),
      },
    );
    return;
  }
  if (command === 'key' && (args.positionals[0] === 'list' || args.positionals[0] === 'ls')) {
    const pageLimit = limit(args.values.limit);
    return output(
      args.values.all
        ? await collectAllPages((cursor) => client.listKeys(pageLimit, cursor))
        : await client.listKeys(pageLimit, args.values.cursor),
    );
  }
  if (command === 'key' && args.positionals[0] === 'create') {
    const agent = args.values.agent;
    const drives = args.values.drive ?? [];
    if (!agent || !drives.length || !args.values.label)
      throw new Error('--agent, --drive, and --label are required.');
    return output(
      await client.createKey(
        agent,
        args.values.label,
        drives,
        args.values.scope ?? ['read', 'write'],
        args.values['write-path'],
      ),
    );
  }
  if (command === 'key' && args.positionals[0] === 'revoke') {
    if (!args.positionals[1]) throw new Error('A key ID is required.');
    return output(await client.revokeKey(args.positionals[1]));
  }
  if (command === 'stat')
    return output(
      await client.getVersionMetadata(requiredDrive(args), args.positionals[0]!, {
        ...(args.values.version ? { versionId: args.values.version } : {}),
      }),
    );
  if (command === 'mkdir')
    return output(await client.mkdir(requiredDrive(args), args.positionals[0]!));
  if (command === 'rmdir')
    return output(await client.rmdir(requiredDrive(args), args.positionals[0]!));
  if (command === 'trash') {
    const driveId = requiredDrive(args);
    const pageLimit = limit(args.values.limit);
    return output(
      args.values.all
        ? await collectAllPages((cursor) => client.listTrash(driveId, pageLimit, cursor))
        : await client.listTrash(driveId, pageLimit, args.values.cursor),
    );
  }
  if (command === 'usage') {
    if (args.values.prefix !== undefined) {
      return output(await client.usageFolders(requiredDrive(args), args.values.prefix));
    }
    return output(await client.usage(args.values.drive?.[0]));
  }
  if (command === 'pull') {
    await interruptible(async (signal) => {
      const result = await pullDirectory(
        client,
        requiredDrive(args),
        args.positionals[0]!,
        args.positionals[1]!,
        {
          overwrite: args.values.overwrite === true,
          dryRun: args.values['dry-run'] === true,
          signal,
        },
      );
      output(result);
      if ('failed' in result && result.failed > 0) process.exitCode = 1;
    });
    return;
  }
  if (
    command === 'ls' &&
    args.values.sort !== undefined &&
    !['path', 'modified'].includes(args.values.sort)
  )
    throw new Error('--sort must be path or modified.');
  if (command === 'ls' && (args.values.folder !== undefined || args.values.sort === 'modified')) {
    if (args.values.folder !== undefined && args.values.prefix !== undefined)
      throw new Error('Use either --folder or --prefix, not both.');
    const driveId = requiredDrive(args);
    const pageLimit = limit(args.values.limit);
    const filters = {
      ...(args.values.tag?.[0] ? { tag: args.values.tag[0] } : {}),
      ...(args.values.agent ? { agentId: args.values.agent } : {}),
      ...(args.values.machine ? { machine: args.values.machine } : {}),
      ...(args.values.user ? { user: args.values.user } : {}),
    };
    const fetchPage = (cursor?: string) =>
      client.browse(driveId, {
        ...(args.values.folder !== undefined ? { folder: args.values.folder } : {}),
        ...(args.values.prefix !== undefined ? { prefix: args.values.prefix } : {}),
        ...(args.values.sort ? { sort: args.values.sort as 'path' | 'modified' } : {}),
        ...(pageLimit !== undefined ? { limit: pageLimit } : {}),
        ...(cursor ? { cursor } : {}),
        filters,
      });
    return output(
      args.values.all ? await collectAllPages(fetchPage) : await fetchPage(args.values.cursor),
    );
  }
  if (command === 'ls') {
    const driveId = requiredDrive(args);
    const pageLimit = limit(args.values.limit);
    const filters = {
      ...(args.values.tag?.[0] ? { tag: args.values.tag[0] } : {}),
      ...(args.values.agent ? { agentId: args.values.agent } : {}),
      ...(args.values.machine ? { machine: args.values.machine } : {}),
      ...(args.values.user ? { user: args.values.user } : {}),
    };
    return output(
      args.values.all
        ? await collectAllPages((cursor) =>
            client.list(driveId, args.values.prefix, pageLimit, cursor, filters),
          )
        : await client.list(driveId, args.values.prefix, pageLimit, args.values.cursor, filters),
    );
  }
  if (command === 'versions') {
    const driveId = requiredDrive(args);
    const pageLimit = limit(args.values.limit);
    const targetPath = args.positionals[0] ?? '';
    return output(
      args.values.all
        ? await collectAllPages((cursor) => client.versions(driveId, targetPath, pageLimit, cursor))
        : await client.versions(driveId, targetPath, pageLimit, args.values.cursor),
    );
  }
  if (command === 'recent') {
    const wait = args.values.wait;
    if (wait !== undefined) {
      const seconds = Number(wait);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300)
        throw new Error('--wait must be a whole number of seconds from 1 to 300.');
      const pageLimit = limit(args.values.limit);
      return output(
        await client.waitForRecent(requiredDrive(args), {
          waitMs: seconds * 1000,
          ...(args.values.since ? { since: args.values.since } : {}),
          ...(args.values.cursor ? { cursor: args.values.cursor } : {}),
          ...(pageLimit ? { limit: pageLimit } : {}),
        }),
      );
    }
    return output(
      await client.recent(
        requiredDrive(args),
        args.values.since,
        limit(args.values.limit),
        args.values.cursor,
      ),
    );
  }
  if (command === 'search') {
    const driveId = requiredDrive(args);
    const pageLimit = limit(args.values.limit);
    const query = {
      ...(args.values.query ? { q: args.values.query } : {}),
      ...(args.values.tag?.[0] ? { tag: args.values.tag[0] } : {}),
      ...(args.values.agent ? { agentId: args.values.agent } : {}),
      ...(args.values.machine ? { machine: args.values.machine } : {}),
      ...(args.values.user ? { user: args.values.user } : {}),
    };
    return output(
      args.values.all
        ? await collectAllPages((cursor) => client.search(driveId, query, pageLimit, cursor))
        : await client.search(driveId, query, pageLimit, args.values.cursor),
    );
  }
  if (command === 'share') {
    const driveId = requiredDrive(args);
    if (args.positionals[0] === 'list') {
      const pageLimit = limit(args.values.limit);
      return output(
        args.values.all
          ? await collectAllPages((cursor) =>
              client.listShares(driveId, pageLimit, cursor, args.values.path),
            )
          : await client.listShares(driveId, pageLimit, args.values.cursor, args.values.path),
      );
    }
    if (args.positionals[0] === 'revoke') {
      const shareId = args.positionals[1];
      if (!shareId) throw new Error('share revoke requires SHARE_ID.');
      return output(await client.revokeShare(driveId, shareId));
    }
    const path = args.positionals[0];
    if (!path) throw new Error('share requires PATH, or use share list/revoke.');
    return output(
      await client.createShare(driveId, path, {
        ...(args.values.version ? { versionId: args.values.version } : {}),
        ...(args.values['expires-in'] !== undefined
          ? { expiresAt: parseShareExpiry(args.values['expires-in']) }
          : {}),
      }),
    );
  }
  if (command === 'put') {
    const local = args.positionals[0];
    const remote = args.positionals[1];
    if (!local || !remote) throw new Error('put requires LOCAL and REMOTE.');
    const driveId = requiredDrive(args);
    const options = {
      ...(args.values.overwrite ? { mode: 'overwrite' as const } : {}),
      ...(args.values['if-version'] ? { ifVersionId: args.values['if-version'] } : {}),
      ...(args.values.description ? { description: args.values.description } : {}),
      ...(args.values.user ? { userId: args.values.user } : {}),
      ...(args.values.tag ? { tags: args.values.tag } : {}),
    };
    const version =
      local === '-'
        ? await putPipe(client, driveId, remote, process.stdin, stdinSize, options)
        : await putFile(client, driveId, local, remote, options);
    const folderUrl = consoleFolderUrl(client.apiOrigin, driveId, version.path);
    return output({ ...version, ...(folderUrl ? { folderUrl } : {}) });
  }
  if (command === 'get') {
    if (args.values.recursive) {
      await interruptible(async (signal) => {
        const result = await pullDirectory(
          client,
          requiredDrive(args),
          args.positionals[0]!,
          args.positionals[1]!,
          {
            overwrite: args.values.overwrite === true,
            dryRun: args.values['dry-run'] === true,
            signal,
          },
        );
        output(result);
        if ('failed' in result && result.failed > 0) process.exitCode = 1;
      });
      return;
    }
    const remote = args.positionals[0];
    if (!remote) throw new Error('get requires REMOTE.');
    const outputPath = args.values.output ?? args.positionals[1];
    if (outputPath) {
      if (outputPath === '-') {
        await getPipe(client, requiredDrive(args), remote, process.stdout, {
          ...(args.values.version ? { versionId: args.values.version } : {}),
        });
        return;
      }
      return interruptible(async (signal) => {
        output(
          await getFile(client, requiredDrive(args), remote, outputPath, {
            ...(args.values.version ? { versionId: args.values.version } : {}),
            // --output has always replaced the file; a bare LOCAL never overwrites silently.
            overwrite: Boolean(args.values.output),
            signal,
          }),
        );
      });
    }
    const result = await client.getStream(requiredDrive(args), remote, {
      ...(args.values.version ? { versionId: args.values.version } : {}),
      maxPlaintextBytes: 1024 * 1024,
    });
    if (result.plaintextBytes > 1024 * 1024) {
      await result.cancel();
      throw new Error('Binary or large output requires --output.');
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for await (const chunk of result.plaintext) {
        length += chunk.byteLength;
        if (length > 1024 * 1024) throw new Error('Binary or large output requires --output.');
        chunks.push(chunk);
      }
    } catch (error) {
      await result.cancel(error);
      throw error;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      await result.cancel();
      throw new Error('Binary output requires --output.');
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) {
      await result.cancel();
      throw new Error('Binary output requires --output.');
    }
    process.stdout.write(`${text}${text.endsWith('\n') ? '' : '\n'}`);
    return;
  }
  if (command === 'mv') {
    const driveId = requiredDrive(args);
    const src = args.positionals[0] ?? '';
    const dst = args.positionals[1] ?? '';
    if (
      args.values.overwrite ||
      args.values['if-source-version'] !== undefined ||
      args.values['if-dest-version'] !== undefined
    ) {
      const ifSourceVersionId =
        args.values['if-source-version'] ?? (await client.getVersionMetadata(driveId, src)).id;
      let ifDestinationVersionId: string | null = args.values['if-dest-version'] ?? null;
      if (args.values.overwrite) {
        try {
          ifDestinationVersionId = (await client.getVersionMetadata(driveId, dst)).id;
        } catch (error) {
          if (error instanceof AgentDriveApiError && error.status === 404) {
            ifDestinationVersionId = null;
          } else {
            throw error;
          }
        }
      }
      return output(
        await client.rename(driveId, src, dst, {
          ifSourceVersionId,
          ifDestinationVersionId,
          operationId: randomUUID(),
        }),
      );
    }
    return output(await client.move(driveId, src, dst, args.values.user));
  }
  if (command === 'cp')
    return output(
      await client.copy(requiredDrive(args), args.positionals[0] ?? '', args.positionals[1] ?? '', {
        ...(args.values.version ? { versionId: args.values.version } : {}),
        ...(args.values.user ? { userId: args.values.user } : {}),
      }),
    );
  if (command === 'rm') {
    const driveId = requiredDrive(args);
    const targetPath = args.positionals[0] ?? '';
    if (args.values.recursive) {
      const result = await removeRecursive(client, driveId, targetPath, {
        dryRun: args.values['dry-run'] === true,
        yes: args.values.yes === true,
        ...(args.values.user ? { userId: args.values.user } : {}),
      });
      output(result);
      if ('failed' in result && result.failed > 0) process.exitCode = 1;
      return;
    }
    if (args.values['if-version'] !== undefined) {
      return output(await client.unlink(driveId, targetPath, args.values['if-version']));
    }
    return output(await client.delete(driveId, targetPath, args.values.user));
  }
  if (command === 'restore')
    return output(
      await client.restore(
        requiredDrive(args),
        args.positionals[0] ?? '',
        args.values.version,
        args.values.user,
      ),
    );
  if (command === 'sync') {
    if (!args.positionals[0]) throw new Error('sync requires LOCAL_DIRECTORY.');
    const controller = new AbortController();
    let interruptedBy: 'SIGINT' | 'SIGTERM' | undefined;
    const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
      if (interruptedBy) {
        process.exit(signal === 'SIGINT' ? 130 : 143);
        return;
      }
      interruptedBy = signal;
      controller.abort(signal);
    };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    try {
      const result = await syncDirectory(
        client,
        requiredDrive(args),
        args.positionals[0],
        args.values.prefix,
        {
          ...(args.values['overwrite-existing'] === undefined
            ? {}
            : { overwriteExisting: args.values['overwrite-existing'] }),
          signal: controller.signal,
        },
      );
      return output(result);
    } catch (error) {
      if (!(error instanceof SyncInterruptedError)) throw error;
      const signal = error.signalName ?? interruptedBy;
      if (!signal) throw error;
      process.stderr.write(`Sync interrupted by ${signal}.\n`);
      process.exitCode = signal === 'SIGINT' ? 130 : 143;
    } finally {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
    return;
  }
  throw new Error(unknownCommandMessage(command));
}

const [name, ...raw] = process.argv.slice(2);
// Arguments after the `--` terminator are positionals — for `capture` and `jobs
// work`, the delegated command — never this CLI's own flags.
const terminator = raw.indexOf('--');
const ownArgs = terminator < 0 ? raw : raw.slice(0, terminator);
const wantsHelp = ownArgs.includes('--help') || ownArgs.includes('-h');
const firstSubcommand = ownArgs.find((arg) => arg.length > 0 && !arg.startsWith('-'));
let done: Promise<void>;
if (!name || name === '--help' || name === '-h') {
  process.stdout.write(TOP_LEVEL_HELP);
  done = Promise.resolve();
} else if (name === 'help') {
  const topics = ownArgs.filter((arg) => arg !== '--help' && arg !== '-h');
  if (!topics.length) {
    process.stdout.write(TOP_LEVEL_HELP);
  } else {
    const [topic, subtopic, extra] = topics;
    if (!extra && topic && hasCommandHelp(topic, subtopic)) {
      process.stdout.write(getCommandHelp(topic, subtopic)!);
    } else {
      const safe = topics.join(' ').replace(/[\u0000-\u001f\u007f]/gu, '?');
      process.stderr.write(
        `Unknown help topic '${safe}'. Run 'agent-drive --help' for all commands.\n`,
      );
      process.exitCode = 1;
    }
  }
  done = Promise.resolve();
} else if (wantsHelp) {
  if (!KNOWN_TOP_LEVEL_COMMANDS.has(name)) {
    process.stderr.write(`${unknownCommandMessage(name)}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(getCommandHelp(name, firstSubcommand) ?? TOP_LEVEL_HELP);
  }
  done = Promise.resolve();
} else if (name !== 'jobs' && ownArgs.includes('--once')) {
  process.stderr.write('--once is only supported by `jobs work`.\n');
  process.exitCode = 1;
  done = Promise.resolve();
} else if (name === 'version' || name === '--version' || name === '-v' || name === '-V') {
  if (raw.length) {
    process.stderr.write('Usage: agent-drive version | --version | -v | -V\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(`${cliVersion}\n`);
  }
  done = Promise.resolve();
} else if (!KNOWN_TOP_LEVEL_COMMANDS.has(name)) {
  process.stderr.write(`${unknownCommandMessage(name)}\n`);
  process.exitCode = 1;
  done = Promise.resolve();
} else if (name === 'mcp') {
  if (raw.length) {
    process.stderr.write(
      "agent-drive mcp takes no arguments. Run 'agent-drive mcp --help' for usage.\n",
    );
    process.exitCode = 1;
    done = Promise.resolve();
  } else {
    done = import('./mcp.js')
      .then(({ runMcp }) => runMcp())
      .catch((error: unknown) => {
        const detail = error instanceof Error && error.message ? `: ${error.message}` : '.';
        process.stderr.write(`MCP server failed to start${detail}\n`);
        process.exitCode = 1;
      });
  }
} else {
  done = run(name, raw)
    .catch(async (error: unknown) => {
      if (error instanceof AgentDriveApiError) {
        process.stderr.write(`${apiErrorLines(error).join('\n')}\n`);
      } else {
        process.stderr.write(`${error instanceof Error ? error.message : 'Command failed.'}\n`);
      }
      // Past the credential checks, a failed mount is local setup (Finder app, login item, FUSE)
      // or connectivity, which doctor checks and mostly fixes. Credential errors say their fix.
      if (
        name === 'mount' &&
        mountPreflightDone &&
        process.env.AGENT_DRIVE_MOUNT_JOB !== '1' &&
        !(error instanceof Error && error.name === 'AbortError')
      )
        process.stderr.write('Run `agent-drive doctor` to fix this.\n');
      process.exitCode = 1;
      // The macOS background mount job restarts only after a failed exit. A missing or revoked
      // key will not fix itself, so exit 0 to stop launchd retrying; transient errors still retry.
      if (
        name === 'mount' &&
        process.env.AGENT_DRIVE_MOUNT_JOB === '1' &&
        (await import('./mount-mac-service.js')).mountJobFailureIsPermanent(
          error,
          mountPreflightDone,
        )
      )
        process.exitCode = 0;
    })
    .then(() => {
      // Only now, once the command's output has settled, do the scheduled seals start.
      for (const work of scheduledSeals.splice(0)) sealInBackground(work);
      return Promise.allSettled([...pendingSeals]).then(() => undefined);
    });
}
// Exported so in-process tests can await a command's full lifecycle (including best-effort
// side effects like account sealing) instead of racing its first output line.
export { done };
