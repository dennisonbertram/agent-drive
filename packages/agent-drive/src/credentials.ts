import { createHash } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isValidApiToken, validateUrl, type AgentDriveClient } from './client.js';
import { decodeDriveKey } from './crypto.js';
import { writeFileSafely } from './safe-write.js';
import {
  copyToClipboard,
  exportTo1Password,
  parseTarget,
  realTargetDeps,
  type TargetDeps,
} from './backup-targets.js';
import {
  canonicalizeDriveRecord,
  canonicalizeDriveRecords,
  readConfig,
  resolveDriveKey,
  canonicalDriveId,
  driveKeyEnvironmentName,
  configPath,
  driveRecordEntry,
  resolveDriveId,
  resolveLoginApiUrl,
  writeConfig,
  DEFAULT_API_URL,
  type AgentDriveConfig,
  type KeyBackup,
} from './config.js';

export const BUNDLE_PREFIX = 'adcred1.';

export type Bundle = {
  v: 1;
  apiUrl: string;
  apiKey: string;
  driveKeys: Record<string, string>;
  driveKeyOrigins: Record<string, string>;
};

export const BACKUP_HINT =
  "Back up this agent's credentials before this machine or sandbox goes away: run `agent-drive credentials export --to <a file outside the sandbox>` (the folder must already exist). For 1Password, the clipboard or another secret store, see `agent-drive credentials export --help`. Until then `agent-drive check` will not pass.";

export function encodeBundle(bundle: Bundle) {
  return BUNDLE_PREFIX + Buffer.from(JSON.stringify(bundle)).toString('base64url');
}

/** A bundle holding only the named drives' keys (all of them when `driveIds` is omitted). */
export function buildBundle(
  source: Pick<Bundle, 'apiUrl' | 'apiKey'> &
    Partial<Pick<Bundle, 'driveKeys' | 'driveKeyOrigins'>>,
  driveIds?: string[],
) {
  const driveKeys = source.driveKeys ?? {};
  const origins = source.driveKeyOrigins ?? {};
  const ids = driveIds ?? Object.keys(driveKeys);
  return encodeBundle({
    v: 1,
    apiUrl: source.apiUrl,
    apiKey: source.apiKey,
    driveKeys: Object.fromEntries(
      ids.filter((id) => driveKeys[id]).map((id) => [id, driveKeys[id]!]),
    ),
    driveKeyOrigins: Object.fromEntries(
      ids.filter((id) => origins[id]).map((id) => [id, origins[id]!]),
    ),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const isStringMap = (v: unknown): v is Record<string, string> =>
  Boolean(v) &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.values(v as object).every((x) => typeof x === 'string');

export function decodeBundle(text: string): Bundle {
  const bad = () => new Error('Not a valid Agent Drive credentials bundle.');
  // Accept the whole `AGENT_DRIVE_CREDENTIALS=adcred1....` line that `credentials issue` prints.
  const trimmed = text.trim().replace(/^AGENT_DRIVE_CREDENTIALS=/u, '');
  if (!trimmed.startsWith(BUNDLE_PREFIX)) throw bad();
  let value: Partial<Bundle>;
  try {
    value = JSON.parse(
      Buffer.from(trimmed.slice(BUNDLE_PREFIX.length), 'base64url').toString('utf8'),
    );
  } catch {
    throw bad();
  }
  if (
    !value ||
    value.v !== 1 ||
    typeof value.apiUrl !== 'string' ||
    typeof value.apiKey !== 'string' ||
    !isStringMap(value.driveKeys) ||
    !isStringMap(value.driveKeyOrigins)
  )
    throw bad();
  // Reject the whole bundle on any invalid field.
  try {
    validateUrl(value.apiUrl, true);
  } catch {
    throw bad();
  }
  if (!isValidApiToken(value.apiKey) || value.apiKey.length > 512) throw bad();
  for (const [id, key] of Object.entries(value.driveKeys)) {
    if (!UUID.test(id)) throw bad();
    try {
      decodeDriveKey(key);
    } catch {
      throw bad();
    }
  }
  for (const id of Object.keys(value.driveKeyOrigins)) if (!UUID.test(id)) throw bad();
  // Drive ids are case-insensitive UUIDs: canonicalize both maps so a key and its origin
  // spelled with different case still pair. Two spellings of one id carrying different
  // values are an ambiguous bundle — reject the whole thing rather than pick a winner.
  try {
    return {
      ...(value as Bundle),
      driveKeys: canonicalizeDriveRecord(value.driveKeys),
      driveKeyOrigins: canonicalizeDriveRecord(value.driveKeyOrigins),
    };
  } catch {
    throw bad();
  }
}

/** What `credentials import` accepts: a console recovery file or a credentials bundle. */
export const IMPORT_FORMAT_ERROR =
  'Not a recovery file (agent-drive-….key.json) or credentials bundle (adcred1.…).';

export type RecoveryFile = { driveId: string; key: string };

/**
 * Parses the console recovery file `agent-drive-<drive id>.key.json`, which downloads as
 * `{"format":"agent-drive-key-v1","driveId":"…","key":"…"}`. Every malformed part fails with
 * IMPORT_FORMAT_ERROR; the error never repeats the file's content.
 */
export function decodeRecoveryFile(text: string): RecoveryFile {
  const bad = () => new Error(IMPORT_FORMAT_ERROR);
  let value: unknown;
  try {
    value = JSON.parse(text.trim());
  } catch {
    throw bad();
  }
  const file = value as { format?: unknown; driveId?: unknown; key?: unknown } | null;
  if (
    !file ||
    file.format !== 'agent-drive-key-v1' ||
    typeof file.driveId !== 'string' ||
    !UUID.test(file.driveId) ||
    typeof file.key !== 'string'
  )
    throw bad();
  try {
    decodeDriveKey(file.key);
  } catch {
    throw bad();
  }
  return { driveId: file.driveId, key: file.key };
}

/** The AGENT_DRIVE_CREDENTIALS bundle, if set. Errors never include its content. */
export function envBundle(): Bundle | undefined {
  const raw = process.env.AGENT_DRIVE_CREDENTIALS?.trim();
  if (!raw) return undefined;
  try {
    return decodeBundle(raw);
  } catch {
    throw new Error('AGENT_DRIVE_CREDENTIALS is not a valid credentials bundle.');
  }
}

/**
 * The saved config with the environment bundle merged in memory. Saved values win over the
 * bundle (a later login is newer than a stored backup); bundle drives count as backed up.
 * Never write the result back: writeConfig re-reads the file itself.
 * A stored bearer is emitted only for the origin it was recorded with — an explicitly
 * selected --api/AGENT_DRIVE_API_URL at another origin never inherits it. The emitted
 * apiUrl is the effective URL, so apiUrl and apiKey always describe one connection. Callers
 * that already resolved a connection may provide both overrides to pin it during the merge.
 */
export async function loadConfig(
  apiUrlOverride?: string,
  apiKeyOverride?: string,
): Promise<AgentDriveConfig> {
  const saved = await readConfig();
  const bundle = envBundle();
  const effectiveUrl =
    apiUrlOverride ||
    process.env.AGENT_DRIVE_API_URL ||
    saved.apiUrl ||
    bundle?.apiUrl ||
    DEFAULT_API_URL;
  const effectiveOrigin = originOf(effectiveUrl);
  // A bearer recorded for one origin is never served at another. A config written before
  // apiUrl existed binds its apiKey to the default API.
  const apiKey =
    apiKeyOverride ??
    (process.env.AGENT_DRIVE_API_KEY || undefined) ??
    (originOf(saved.apiUrl ?? DEFAULT_API_URL) === effectiveOrigin ? saved.apiKey : undefined) ??
    (bundle !== undefined && originOf(bundle.apiUrl) === effectiveOrigin
      ? bundle.apiKey
      : undefined);
  if (!bundle) {
    const withoutBundle: AgentDriveConfig = { ...saved, apiUrl: effectiveUrl };
    if (apiKey === undefined) delete withoutBundle.apiKey;
    else withoutBundle.apiKey = apiKey;
    return withoutBundle;
  }
  const at = new Date().toISOString();
  // Canonicalize the saved drive records before pairing: a stored uppercase spelling and a
  // canonical bundle id name the same drive, and exact-match lookups would otherwise miss
  // the saved key or origin — letting the bundle-origin fallback bind an API the saved
  // record contradicts. Conflicting case variants fail closed here.
  const savedRecords = canonicalizeDriveRecords(saved);
  // A bundle is a backup only of the connection it holds: same API key and origin.
  const sameConnection = apiKey === bundle.apiKey && originOf(bundle.apiUrl) === effectiveOrigin;
  const driveKeys = { ...bundle.driveKeys, ...savedRecords.driveKeys };
  // Origins are meaningful only paired with a key from the SAME bundle: an origin entry for
  // a drive the bundle does not key would otherwise bind a saved (possibly unbound) key to
  // an origin this import never supplied a key for.
  const bundleKeyedOrigins = Object.fromEntries(
    Object.entries(bundle.driveKeyOrigins).filter(([id]) => bundle.driveKeys[id] !== undefined),
  );
  const driveKeyOrigins = { ...bundleKeyedOrigins, ...savedRecords.driveKeyOrigins };
  // Bundles written before drive-key origins were recorded bind their keys to the bundle's
  // own API — the same migration readConfig applies to saved configs. The fallback applies
  // ONLY to keys the bundle actually supplies: a saved key the bundle merely duplicates was
  // not imported by it, so an unbound saved key stays unbound rather than acquiring the
  // bundle's API origin.
  const bundleOrigin = originOf(bundle.apiUrl);
  for (const [id, bundleKey] of Object.entries(bundle.driveKeys)) {
    const savedKey = savedRecords.driveKeys?.[id];
    // Keys and origins are one record. The saved key wins, so never leave the bundle's
    // origin attached to a different saved value that has no origin of its own.
    if (
      savedKey !== undefined &&
      savedKey !== bundleKey &&
      savedRecords.driveKeyOrigins?.[id] === undefined
    )
      delete driveKeyOrigins[id];
    if (bundleOrigin)
      if (driveKeyOrigins[id] === undefined && savedKey === undefined)
        driveKeyOrigins[id] = bundleOrigin;
  }
  // A key the bundle supplies (or duplicates byte-for-byte) lives in AGENT_DRIVE_CREDENTIALS —
  // it came from a credentials bundle, so a copy already exists off this machine. A different
  // saved key wins the merge and keeps its own source.
  const driveKeySources: AgentDriveConfig['driveKeySources'] = { ...savedRecords.driveKeySources };
  for (const [id, bundleKey] of Object.entries(bundle.driveKeys)) {
    const savedKey = savedRecords.driveKeys?.[id];
    if (savedKey === undefined || savedKey === bundleKey) driveKeySources[id] = 'bundle';
  }
  const keyBackup: Record<string, KeyBackup> = { ...savedRecords.keyBackup };
  for (const id of Object.keys(bundle.driveKeys))
    if (
      sameConnection &&
      driveKeys[id] === bundle.driveKeys[id] &&
      driveKeyOrigins[id] === effectiveOrigin
    )
      keyBackup[id] = { at, method: 'env' };
  return {
    apiUrl: effectiveUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
    driveKeys,
    driveKeyOrigins,
    driveKeySources,
    keyBackup,
    ...(saved.driveKeyOriginsComplete === true ? { driveKeyOriginsComplete: true } : {}),
    // Pins were read from config.json by the first version of auto-sealing; keep the legacy
    // read as a fallback. New pins only ever live in `<config>.state/account-seal.json`.
    ...(saved.accountKeyPins ? { accountKeyPins: saved.accountKeyPins } : {}),
  };
}

function originOf(url: string) {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export function unbackedUp(config: AgentDriveConfig, driveIds: string[]) {
  return driveIds.filter((id) => driveRecordEntry(config.keyBackup, id) === undefined);
}

type Io = { isTTY: boolean; write: (text: string) => Promise<void> };

const pendingFor = (apiKey: string, driveIds: string[]) => ({
  apiKeyHash: createHash('sha256').update(apiKey).digest('hex'),
  driveIds,
});

async function writeBundleFile(path: string, bundle: string, force?: boolean) {
  try {
    await writeFileSafely(path, `${bundle}\n`, { mode: 0o600, overwrite: Boolean(force) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`${path} already exists; pass --force to overwrite it.`);
    if (error instanceof Error && /symlink/u.test(error.message)) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(
        `Unable to write ${path}: its parent folder does not exist. Create it first, or pick another path.`,
      );
    throw new Error(`Unable to write ${path}.`);
  }
}

async function requireParentFolder(path: string) {
  const isFolder = await stat(dirname(path)).then(
    (info) => info.isDirectory(),
    () => false,
  );
  if (!isFolder)
    throw new Error(
      `Unable to write ${path}: its parent folder does not exist. Create it first, or pick another path.`,
    );
}

/**
 * Mints a new agent's key through a `delegate` key and prints a bundle holding only that key and
 * the chosen drive's key. The caller's own key and saved config are never part of it or changed.
 */
export async function issueCredentials(
  options: {
    name: string;
    drive?: string;
    scopes?: string[];
    writePaths?: string[];
    label?: string;
    machine?: string;
    apiUrl?: string;
    to?: string;
    force?: boolean;
    stdout?: boolean;
  },
  io: Io,
  createKey: AgentDriveClient['createKey'],
) {
  if (Boolean(options.to) === Boolean(options.stdout))
    throw new Error('Pass exactly one of --to <path> or --stdout.');
  if (options.stdout && io.isTTY)
    throw new Error(
      'Refusing to print credentials to a terminal. Pipe them to a secret store: `agent-drive credentials issue --name <agent> --stdout | <your secret store>`, or use --to <path>.',
    );
  if (options.to && !options.force) {
    // lstat: a dangling symlink counts as present. Only ENOENT means the path is free.
    const present = await lstat(options.to).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (present) throw new Error(`${options.to} already exists; pass --force to overwrite it.`);
  }
  if (options.to) {
    // Check before the agent and key are created, so a bad path cannot leave an orphan agent.
    await requireParentFolder(options.to);
  }
  const config = await loadConfig(options.apiUrl);
  const apiUrl =
    options.apiUrl || process.env.AGENT_DRIVE_API_URL || config.apiUrl || DEFAULT_API_URL;
  const drive = resolveDriveId(options.drive, config, apiUrl);
  const driveKey = await resolveDriveKey(drive, apiUrl, undefined, config);
  if (!driveKey) throw new Error(`There is no drive key for ${drive} on this machine.`);
  try {
    decodeDriveKey(driveKey);
  } catch {
    throw new Error(`The drive key for ${drive} on this machine is not a valid drive key.`);
  }
  const scopes = options.scopes?.length ? options.scopes : ['read', 'write'];
  const writePaths = options.writePaths ?? [];
  const label = options.label ?? `${options.name} (issued by ${options.machine ?? 'unknown'})`;
  const key = await createKey(undefined, label, [drive], scopes, writePaths, options.name);
  if (!key.token) throw new Error('The service did not return a token.');
  const bundle = buildBundle(
    {
      apiUrl,
      apiKey: key.token,
      driveKeys: { [drive]: driveKey },
      // resolveDriveKey only returns a saved key for this origin; explicit environment and
      // key-file values are intentionally unbound until issued into this bundle.
      driveKeyOrigins: { [drive]: new URL(apiUrl).origin },
    },
    [drive],
  );
  const line = `AGENT_DRIVE_CREDENTIALS=${bundle}`;
  if (options.to) {
    try {
      await writeBundleFile(options.to, line, options.force);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unable to write the file.';
      throw new Error(
        `${reason} The agent '${options.name}' and its API key were already created; the key was not saved. Revoke it in the console, or retry with a new --name.`,
      );
    }
  } else await io.write(`${line}\n`);
  return { agentName: options.name, keyId: key.id, scopes, writePaths };
}

/**
 * Writes a bundle to a 0600 file (recorded as a backup) or to a non-TTY stdout. A stdout export
 * is not recorded: pipe it to a secret store, then run `agent-drive credentials confirm`.
 */
export async function exportCredentials(
  options: {
    to?: string;
    force?: boolean;
    stdout?: boolean;
    vault?: string;
    keepClipboard?: boolean;
  },
  io: Io,
  deps: TargetDeps = realTargetDeps,
) {
  const target = parseTarget(options.to);
  if (Boolean(options.to) === Boolean(options.stdout))
    throw new Error(
      'Pass exactly one target: --to 1password, --to clipboard, --to <path>, or --stdout (`agent-drive credentials export --stdout | <your secret store> && agent-drive credentials confirm`). --to 1password is the simplest if you use 1Password.',
    );
  if (options.stdout && io.isTTY)
    throw new Error(
      'Refusing to print credentials to a terminal. Pipe them to a secret store: `agent-drive credentials export --stdout | <your secret store> && agent-drive credentials confirm`, or use --to <path>.',
    );
  const config = await loadConfig();
  const apiKey = process.env.AGENT_DRIVE_API_KEY || config.apiKey;
  if (!apiKey) throw new Error('There is no API key to back up. Run `agent-drive login` first.');
  const driveKeys = config.driveKeys ?? {};
  const ids = Object.keys(driveKeys);
  if (!ids.length)
    throw new Error(
      'No drive keys are saved on this machine to export. A key provided only through AGENT_DRIVE_KEY or AGENT_DRIVE_CREDENTIALS is not included; make sure you have a durable copy of it. Otherwise run `agent-drive login`.',
    );
  const apiUrl = process.env.AGENT_DRIVE_API_URL || config.apiUrl || DEFAULT_API_URL;
  const bundle = buildBundle({
    apiUrl,
    apiKey,
    driveKeys,
    driveKeyOrigins: config.driveKeyOrigins ?? {},
  });
  const done = <M extends 'file' | 'stdout'>(method: M) => ({
    method,
    target: undefined,
    clearing: undefined,
    driveIds: ids,
    apiUrl,
    apiKey,
  });
  if (target === '1password') {
    await exportTo1Password(bundle, `Agent Drive – ${ids.join(', ')}`, options.vault, deps);
    const at = new Date().toISOString();
    await writeConfig({
      keyBackup: Object.fromEntries(ids.map((id) => [id, { at, method: 'stdout' }])),
    });
    return { ...done('stdout'), target };
  }
  if (target === 'clipboard') {
    // The clear timer starts at once and stays alive if the config write fails.
    const { clearing } = await copyToClipboard(bundle, Boolean(options.keepClipboard), deps);
    try {
      // Not a backup yet: `credentials confirm` records it after the user saved it.
      await writeConfig({ pendingExport: pendingFor(apiKey, ids) });
    } catch (error) {
      await clearing;
      throw error;
    }
    return { ...done('stdout'), target, clearing };
  }
  if (options.to) {
    await writeBundleFile(options.to, bundle, options.force);
    const at = new Date().toISOString();
    await writeConfig({
      keyBackup: Object.fromEntries(ids.map((id) => [id, { at, method: 'file' }])),
    });
    return done('file');
  }
  await io.write(`${bundle}\n`);
  await writeConfig({ pendingExport: pendingFor(apiKey, ids) });
  return done('stdout');
}

/**
 * Writes one drive's key as the console recovery file (0600). This is a copy for someone else to
 * load in the console, not an account backup, so it records nothing in keyBackup.
 */
export async function exportRecoveryFile(options: {
  drive: string;
  to: string;
  force?: boolean;
  apiUrl?: string;
}) {
  if (
    !options.force &&
    (await lstat(options.to).then(
      () => true,
      () => false,
    ))
  )
    throw new Error(`${options.to} already exists; pass --force to overwrite it.`);
  await requireParentFolder(options.to);
  const key = await recoveryKey(options);
  const file = { format: 'agent-drive-key-v1', driveId: canonicalDriveId(options.drive), key };
  await writeBundleFile(options.to, JSON.stringify(file, null, 2), options.force);
}

/**
 * Copies one drive's recovery file content to the clipboard for the console's unlock dialog. It
 * names its drive, so the console can check the key. Like the file, it records nothing.
 */
export async function copyDriveKey(
  options: { drive: string; apiUrl?: string; keepClipboard?: boolean },
  deps: TargetDeps = realTargetDeps,
) {
  const key = await recoveryKey(options);
  const file = { format: 'agent-drive-key-v1', driveId: canonicalDriveId(options.drive), key };
  return copyToClipboard(
    JSON.stringify(file),
    Boolean(options.keepClipboard),
    deps,
    `\`--drive ${options.drive} --recovery-file <path>\``,
  );
}

async function recoveryKey(options: { drive: string; apiUrl?: string }) {
  const config = await loadConfig(options.apiUrl);
  const apiUrl =
    options.apiUrl || process.env.AGENT_DRIVE_API_URL || config.apiUrl || DEFAULT_API_URL;
  // Only a key that is specifically for this drive: its per-drive env var, or the saved key
  // recorded for this drive at this origin. AGENT_DRIVE_KEY is not bound to a drive id.
  const origin = originOf(apiUrl);
  const savedKey = driveRecordEntry(config.driveKeys, options.drive);
  const key =
    process.env[driveKeyEnvironmentName(options.drive)]?.trim() ||
    (origin !== undefined && driveRecordEntry(config.driveKeyOrigins, options.drive) === origin
      ? savedKey
      : undefined);
  if (!key) throw new Error(`This machine has no saved key for drive ${options.drive}.`);
  try {
    decodeDriveKey(key);
  } catch {
    throw new Error(`The drive key for ${options.drive} on this machine is not a valid drive key.`);
  }
  return key;
}

/**
 * Records that the last export was stored (`credentials confirm`). Only drives named by a
 * pending export made with the current API key are recorded, and the marker is then cleared.
 */
export async function confirmCredentials(method: 'stdout' | 'file' = 'stdout') {
  const config = await loadConfig();
  const apiKey = process.env.AGENT_DRIVE_API_KEY || config.apiKey;
  const pending = config.pendingExport;
  if (!apiKey || !pending || pending.apiKeyHash !== pendingFor(apiKey, []).apiKeyHash)
    throw new Error(
      'There is no matching credentials export to confirm. Run `agent-drive credentials export` first.',
    );
  const ids = pending.driveIds.filter((id) => driveRecordEntry(config.driveKeys, id) !== undefined);
  const at = new Date().toISOString();
  await writeConfig({
    keyBackup: Object.fromEntries(ids.map((id) => [id, { at, method }])),
    pendingExport: null,
  });
  const apiUrl = process.env.AGENT_DRIVE_API_URL || config.apiUrl || DEFAULT_API_URL;
  return { method, driveIds: ids, apiUrl, apiKey };
}

/**
 * Throws when the saved config already holds a DIFFERENT key for `driveId`. Drive ids are
 * case-insensitive UUIDs and a saved record may still carry another spelling, so EVERY
 * case-insensitive match must agree with the imported key. Returns whether any spelling matched
 * (all with the same bytes). Call it inside writeConfig's guard so the decision is made under lock.
 */
function assertNoConflictingSavedKey(
  saved: Record<string, string> | undefined,
  driveId: string,
  key: string,
): boolean {
  const matches = Object.entries(saved ?? {}).filter(
    ([id]) => id.toLowerCase() === driveId.toLowerCase(),
  );
  for (const [, existing] of matches)
    if (existing !== key)
      throw new Error(
        `This machine already has a different key for drive ${driveId}. Nothing was changed. ` +
          `To replace it, copy ${configPath()}, remove that drive's entry from "driveKeys" in it, then import again.`,
      );
  return matches.length > 0;
}

/**
 * Merges a credentials bundle or a console recovery file into the saved config and records where
 * each key came from. Imported keys count as backed up: the imported file is itself a copy that
 * exists off this machine. A recovery file names no origin, so its key is bound to the API the CLI
 * would use now (`apiUrl`, else AGENT_DRIVE_API_URL, else the saved apiUrl, else the default).
 * It never replaces a different key already saved for the same drive, from either source.
 */
export async function importCredentials(text: string, method: 'file' | 'stdout', apiUrl?: string) {
  const at = new Date().toISOString();
  if (text.trimStart().startsWith('{')) {
    const file = decodeRecoveryFile(text);
    const url = apiUrl ?? (await resolveLoginApiUrl(undefined));
    // The conflict decision runs inside writeConfig's guard, under the same lock as the write:
    // a check before the lock could be raced by a concurrent login or import that saves a
    // different key for this drive in between. The sentinel aborts the write for the
    // already-saved case so same-key imports stay a no-op that preserves origin and source.
    const SKIP_WRITE = new Error('recovery-file already saved');
    try {
      await writeConfig(
        {
          driveKeys: { [file.driveId]: file.key },
          driveKeyOrigins: { [file.driveId]: new URL(url).origin },
          driveKeySources: { [file.driveId]: 'recovery-file' },
          keyBackup: { [file.driveId]: { at, method } },
        },
        {
          guard: (current) => {
            if (assertNoConflictingSavedKey(current.driveKeys, file.driveId, file.key))
              throw SKIP_WRITE;
          },
        },
      );
    } catch (error) {
      if (error !== SKIP_WRITE) throw error;
    }
    // Whether the key was just written or already saved, the outcome is the same.
    return { kind: 'recovery-file' as const, driveIds: [file.driveId], apiUrl: url };
  }
  let bundle: Bundle;
  try {
    bundle = decodeBundle(text);
  } catch {
    throw new Error(IMPORT_FORMAT_ERROR);
  }
  // Every imported key gets an origin binding: its explicitly recorded one, the saved
  // binding when the bundle carries the same key bytes the config already verified, or —
  // for keys new to this machine — the bundle's own API origin, the same fallback
  // loadConfig applies in memory. Persisting the binding means readConfig's legacy
  // migration never has to guess, and a saved key the bundle did not carry stays unbound.
  // A bundle that omits an origin record must never rebind a saved drive: the bundle's
  // apiUrl is only a fallback for keys it introduces, never a verdict on a verified one.
  const bundleApiOrigin = new URL(bundle.apiUrl).origin;
  const saved = await readConfig();
  const savedKeys = canonicalizeDriveRecord(saved.driveKeys ?? {});
  const savedOrigins = canonicalizeDriveRecord(saved.driveKeyOrigins ?? {});
  const preservedFromSaved = new Set<string>();
  const fallbackOriginIds = new Set<string>();
  const driveKeyOrigins: Record<string, string> = {};
  for (const [id, key] of Object.entries(bundle.driveKeys)) {
    const explicit = bundle.driveKeyOrigins[id];
    if (explicit !== undefined) {
      driveKeyOrigins[id] = explicit;
    } else if (savedKeys[id] === key && savedOrigins[id] !== undefined) {
      driveKeyOrigins[id] = savedOrigins[id]!;
      preservedFromSaved.add(id);
    } else {
      driveKeyOrigins[id] = bundleApiOrigin;
      fallbackOriginIds.add(id);
    }
  }
  await writeConfig(
    {
      apiUrl: bundle.apiUrl,
      apiKey: bundle.apiKey,
      driveKeys: bundle.driveKeys,
      driveKeyOrigins,
      driveKeySources: Object.fromEntries(
        Object.keys(bundle.driveKeys).map((id) => [id, 'bundle' as const]),
      ),
      keyBackup: Object.fromEntries(
        Object.keys(bundle.driveKeys).map((id) => [id, { at, method }]),
      ),
    },
    {
      // Every binding above was decided against the pre-lock read. If the saved key for ANY
      // drive this bundle carries changed underneath the import — replaced by a concurrent
      // login or import, added where none was saved, or removed — every origin decision is
      // stale, so the whole write aborts and the caller retries against fresh state.
      // canonicalizeDriveRecord lowercases UUID spellings, so a saved uppercase alias of a
      // bundled id is still the same canonical entry. A fallback origin is the weakest
      // claim — it must also yield when the same key bytes have since been bound under the
      // lock, so a racing import's verified origin is never overwritten.
      guard: (current) => {
        // First: never replace a different saved key. Checked before the staleness guards so
        // the user sees the conflict, and nothing (API key, URL included) is written.
        for (const [id, key] of Object.entries(bundle.driveKeys))
          assertNoConflictingSavedKey(current.driveKeys, id, key);
        const currentKeys = canonicalizeDriveRecord(current.driveKeys ?? {});
        const currentOrigins = canonicalizeDriveRecord(current.driveKeyOrigins ?? {});
        for (const id of Object.keys(bundle.driveKeys))
          if (currentKeys[id] !== savedKeys[id])
            throw new Error(
              'Agent Drive configuration changed while the bundle was being imported; retry the import.',
            );
        for (const id of preservedFromSaved)
          if (currentOrigins[id] !== savedOrigins[id])
            throw new Error(
              'Agent Drive configuration changed while the bundle was being imported; retry the import.',
            );
        for (const id of fallbackOriginIds)
          if (currentKeys[id] === bundle.driveKeys[id] && currentOrigins[id] !== undefined)
            throw new Error(
              'Agent Drive configuration changed while the bundle was being imported; retry the import.',
            );
      },
    },
  );
  return { kind: 'bundle' as const, driveIds: Object.keys(bundle.driveKeys) };
}

export const REPORT_CONCURRENCY = 4;

/**
 * Tells the service a key was backed up (never the key). Reports run a few at a time under one
 * shared 5s deadline, so a bundle of many drives cannot hold the calling command for a round
 * trip per drive. A failure is only a warning.
 */
export async function reportKeyBackup(
  apiUrl: string,
  apiKey: string,
  driveIds: string[],
  method: 'file' | 'stdout' | 'env',
  deps: { fetch?: typeof fetch; warn?: (message: string) => void } = {},
) {
  if (!driveIds.length) return;
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const warn = deps.warn ?? ((m: string) => process.stderr.write(`${m}\n`));
  const deadline = AbortSignal.timeout(5000);
  let next = 0;
  const worker = async () => {
    while (next < driveIds.length) {
      const id = driveIds[next++]!;
      try {
        if (deadline.aborted) throw new Error('deadline');
        // Same HTTPS/loopback rule as the client, checked before the token is attached.
        const base = validateUrl(apiUrl, true).toString().replace(/\/+$/u, '');
        const response = await doFetch(`${base}/v1/drives/${encodeURIComponent(id)}/key-backup`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ method }),
          signal: deadline,
        });
        // 403: a read-only key may not report (the endpoint needs write). Expected, so no warning.
        if (response.status === 403) continue;
        if (!response.ok) throw new Error(String(response.status));
      } catch {
        warn(`Warning: could not report the key backup for drive ${id} to Agent Drive.`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(REPORT_CONCURRENCY, driveIds.length) }, worker));
}

let reportedEnv = false;
/** Reports bundle drives (once per process) whose effective key is the bundle's key for this origin. */
export async function reportEnvBackups(
  apiUrl: string,
  apiKey: string,
  deps: Parameters<typeof reportKeyBackup>[4] = {},
) {
  const bundle = envBundle();
  if (!bundle || reportedEnv) return;
  if (bundle.apiKey !== apiKey || originOf(bundle.apiUrl) !== originOf(apiUrl)) return;
  const origin = originOf(apiUrl);
  // Only mark the report consumed after the effective config loads: a failure
  // that needs user action (for example a malformed config) must stay visible
  // and retryable instead of being swallowed by the once-per-process guard.
  const effectiveConfig = await loadConfig(apiUrl);
  reportedEnv = true;
  const ids: string[] = [];
  for (const [id, key] of Object.entries(bundle.driveKeys))
    if (
      driveRecordEntry(effectiveConfig.driveKeyOrigins, id) === origin &&
      driveRecordEntry(effectiveConfig.driveKeys, id) === key &&
      (await resolveDriveKey(id, apiUrl, undefined, effectiveConfig)) === key
    )
      ids.push(id);
  await reportKeyBackup(apiUrl, apiKey, ids, 'env', deps);
}

/**
 * Startup paths must not block on backup reporting: the fetch already has its own
 * deadline, and per-drive failures warn inside reportKeyBackup. Failures that need
 * user action (for example an unreadable config) surface as a stderr warning here
 * instead of an unhandled rejection or a silent skip.
 */
export function reportEnvBackupsInBackground(apiUrl: string, apiKey: string) {
  void reportEnvBackups(apiUrl, apiKey).catch((error: unknown) => {
    process.stderr.write(
      `Warning: could not report the environment key backup: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  });
}
