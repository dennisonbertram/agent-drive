import { spawn } from 'node:child_process';
import {
  AgentDriveApiError,
  isValidApiToken,
  readJsonCapped,
  ResponseTooLargeError,
  validateUrl,
  type AgentDriveClient,
} from './client.js';
import {
  type AgentDriveConfig,
  canonicalDriveId,
  configPath,
  driveRecordEntry,
  isValidDriveKey,
  keysForOrigin,
  machineName,
  readConfig,
  writeConfig,
} from './config.js';
import { BACKUP_HINT } from './credentials.js';
import { generateDriveKey } from './crypto.js';
import {
  generateDeviceKeyPair,
  sealDriveKey,
  unsealDriveKey,
  type SealedDriveKey,
} from './seal.js';
import { normalizeVerificationCode, verificationCode } from './verification.js';

// RFC 4122 shape matching the API's uuid() contract (apps/web/src/api/validation.ts): versions
// 1-5 and variant 8-b. Matching is case-insensitive and every id is canonicalized to lowercase
// before use.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

// The API issues 600-second grants (EXPIRES_IN_SECONDS in apps/web/src/api/device.ts). Accept at
// most that: a larger "safe" expiry would overflow the deadline arithmetic and fail confusingly.
const MAX_GRANT_EXPIRES_IN_SECONDS = 600;

// Device-flow JSON bodies are bounded by the largest response the API contract can produce:
// 100 approved drives plus the newly created one (101 ids), one sealed key per listed
// non-new drive (100), and at most 16 write paths of up to 1024 characters each. At the seal
// decode bounds (epk 96, iv 32, ct 4096 chars) 100 seals alone approach ~430 KiB, so the byte
// cap is sized for that worst case plus token/URL/agent fields — still a finite hard cap.
const MAX_DEVICE_JSON_BYTES = 512 * 1024;
const MAX_DEVICE_DRIVE_IDS = 101;
const MAX_SEALED_DRIVE_KEYS = 100;
const MAX_DEVICE_WRITE_PATHS = 16;
const MAX_DEVICE_WRITE_PATH_CHARS = 1024;

function canonicalUuid(id: string) {
  return id.toLowerCase();
}

// Lowercases record keys for canonical lookup. Two case variants of one UUID are ambiguous —
// which key is authoritative? — so a collision fails closed instead of silently keeping one.
function canonicalRecord(record: Record<string, string> | undefined) {
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(record ?? {})) {
    const key = canonicalUuid(id);
    if (Object.hasOwn(out, key))
      throw new Error('Saved config contains case variants of the same drive id.');
    out[key] = value;
  }
  return out;
}

type TokenResponse = {
  access_token: string;
  scope?: string;
  write_paths?: string[];
  api_url?: string;
  agent_name?: string;
  drive_ids?: string[];
  new_drive_id?: string | null;
  sealed_drive_keys?: Record<string, SealedDriveKey>;
};

export type DeviceLoginOptions = {
  apiUrl: string;
  name: string;
  machine: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Millisecond clock for the grant deadline; defaults to Date.now. Tests may inject a fake. */
  now?: () => number;
  log: (line: string) => void;
  openBrowser: boolean;
};

export function defaultAgentName() {
  return `${machineName().slice(0, 64 - ' agent'.length)} agent`;
}

function sameOrigin(a: string | undefined, b: string) {
  try {
    return a !== undefined && new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function safeTerminalText(value: unknown) {
  return String(value).replace(
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    (char) => {
      if (char === '\n') return '\\n';
      if (char === '\r') return '\\r';
      if (char === '\t') return '\\t';
      return `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`;
    },
  );
}

// The browser opener is an external program that starts the user's browser, and both inherit
// whatever environment it is given. Hand it desktop plumbing only: AGENT_DRIVE_* credentials,
// tokens and every unrelated secret (cloud keys, CI tokens) stay out (AGENTS.md invariant 1).
// An explicit allowlist, like the other helper spawns, so a newly added secret variable cannot
// leak by default. Missing desktop variables only cost a best-effort auto-open; the URL is
// printed regardless.
const BROWSER_ENV_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'TZ',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS',
  'XDG_CONFIG_DIRS',
  'XDG_CACHE_HOME',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'DESKTOP_SESSION',
  'DBUS_SESSION_BUS_ADDRESS',
  // Windows, for `cmd /c start`.
  'SystemRoot',
  'windir',
  'SYSTEMDRIVE',
  'PATHEXT',
  'COMSPEC',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'OS',
] as const;

/** The minimal environment a browser opener may inherit. Never includes AGENT_DRIVE_* values. */
export function browserEnvironment(
  source: Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of BROWSER_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(source)) {
    if (/^LC_[A-Z0-9_]+$/u.test(name) && value !== undefined) env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

function openUrl(url: string) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command as string, args as string[], {
      detached: true,
      stdio: 'ignore',
      env: browserEnvironment(),
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The URL is printed anyway.
  }
}

export function shouldOpenBrowser(noBrowser: boolean | undefined) {
  return !noBrowser && Boolean(process.stdout.isTTY) && !process.env.CI;
}

/** Origin and path only: userinfo, query and fragment may hold credentials. */
function shownUrl(value: string) {
  try {
    const url = new URL(value);
    return safeTerminalText(`${url.origin}${url.pathname}`.replace(/\/+$/u, ''));
  } catch {
    return '(invalid URL)';
  }
}

export async function deviceLogin(
  options: DeviceLoginOptions,
  /** Internal: start without the saved key, after the server rejected it as stale. */
  fresh = false,
): Promise<{ unsealed: string[]; noKey: string[]; usable: string[]; newDriveId: string | null }> {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const sleep = options.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  // Same transport policy as the API client: HTTPS, or exact loopback HTTP.
  const apiUrl = validateUrl(options.apiUrl, true);
  const base = options.apiUrl.replace(/\/+$/u, '');
  const post = async (
    path: string,
    body: Record<string, unknown>,
    bearer?: string,
    signal?: AbortSignal,
  ) => {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new NetworkError();
    }
    let data: Record<string, unknown>;
    try {
      data = (await readJsonCapped(response, MAX_DEVICE_JSON_BYTES)) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw error;
      throw new NetworkError();
    }
    return { ok: response.ok, status: response.status, data };
  };

  // The saved API key and drive keys are only trusted for the origin they were saved for.
  const origin = new URL(base).origin;
  const saved = await readConfig();
  // Drive keys are selected by their own recorded origin (a recovery-file import on a fresh
  // machine has no saved apiUrl); only the API credential needs the saved apiUrl to match.
  const savedKeys = keysForOrigin(saved, origin);
  // Canonical (lowercase) views: response ids are canonicalized, so every config lookup and
  // comparison must use the same canonical form. The snapshot records let the write guard detect
  // any change to a returned drive that landed while approval was pending.
  const savedKeysCanonical = canonicalRecord(savedKeys);
  const snapshotDriveKeys = canonicalRecord(saved.driveKeys);
  const snapshotDriveKeyOrigins = canonicalRecord(saved.driveKeyOrigins);
  const previousKey = !fresh && sameOrigin(saved.apiUrl, base) ? saved.apiKey : undefined;
  const knownDriveIds = Object.keys(savedKeys).slice(0, 20);
  const { privateKey, publicKey } = await generateDeviceKeyPair();
  let started;
  try {
    started = await post(
      '/oauth/device_authorization',
      {
        client_name: options.name,
        machine: options.machine,
        public_key: publicKey,
        ...(knownDriveIds.length ? { known_drive_ids: knownDriveIds } : {}),
      },
      previousKey,
    );
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw error;
    throw new Error(`Could not reach Agent Drive at ${base}. Check the network and try again.`);
  }
  if (!started.ok) {
    if (started.data.error === 'slow_down')
      throw new Error(
        'Agent Drive refused the login request: this is a rate limit. Each network address can start 20 logins per hour. Try again later.',
      );
    if (started.status === 404)
      throw new Error(
        `Agent Drive refused the login request: ${shownUrl(base)}/oauth/device_authorization was not found. The API URL normally ends in /api (for example https://agentdrive.xyz/api).`,
      );
    const description = started.data.error_description ?? started.data.error ?? started.status;
    throw new Error(`Agent Drive refused the login request: ${safeTerminalText(description)}`);
  }
  const grant = started.data as {
    device_code: string;
    user_code: string;
    expires_in: number;
    interval?: number;
  };
  // The API response is untrusted input: the grant must carry a usable lifetime and a finite
  // poll interval before any of it drives the polling loop. Both must be safe integers within
  // the server's documented contract — a fractional, unsafe, or oversized value cannot be
  // trusted to describe a real schedule.
  if (
    !Number.isSafeInteger(grant.expires_in) ||
    grant.expires_in <= 0 ||
    grant.expires_in > MAX_GRANT_EXPIRES_IN_SECONDS
  )
    throw new Error('Agent Drive returned an invalid login grant. Run `agent-drive login` again.');
  const grantedInterval = grant.interval ?? 5;
  if (!Number.isSafeInteger(grantedInterval) || grantedInterval < 1)
    throw new Error('Agent Drive returned an invalid login grant. Run `agent-drive login` again.');
  // The API response is untrusted terminal input. Accept only the server's fixed user-code
  // alphabet, then build the URL from the API origin the caller configured; never print or open
  // a server-supplied URL that could contain terminal controls or send the human elsewhere.
  if (!/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/u.test(grant.user_code))
    throw new Error('Agent Drive returned an invalid user code. Run `agent-drive login` again.');
  const approvalUrl = new URL('/connect', apiUrl.origin);
  approvalUrl.searchParams.set('code', grant.user_code);
  const link = approvalUrl.toString();
  // The verification code is a commitment to this device's public key. It travels only through
  // the human — from this terminal to the approval page or to `agent-drive grant --verify` —
  // so a service that hands either side a different public key cannot get a key sealed to it.
  const verify = await verificationCode(publicKey);
  options.log(`Open this link to approve: ${link}`);
  options.log(`Check that the code matches: ${grant.user_code}`);
  options.log(`Verification code: ${verify}`);
  options.log('Waiting for approval...');
  if (options.openBrowser) openUrl(link);

  // Poll on an absolute wall-clock deadline: a stalled or retried fetch can never outlive the
  // grant. The server's interval is honored as given — including values above 60 seconds —
  // and `elapsed` tracks the grant's own schedule for expiry.
  const deadlineAt = now() + grant.expires_in * 1000;
  let interval = grantedInterval;
  let elapsed = 0;
  let failures = 0;
  let token: TokenResponse | undefined;
  while (!token) {
    // The next permitted poll must land inside BOTH the grant's schedule and the wall-clock
    // deadline; one that could only arrive after either means the login is already over.
    if (elapsed + interval > grant.expires_in) throw expired();
    const wallRemaining = deadlineAt - now();
    if (wallRemaining <= interval * 1000) throw expired();
    await sleep(interval * 1000);
    elapsed += interval;
    if (now() >= deadlineAt) throw expired();
    // Abort the in-flight token request if the deadline passes while it is outstanding. The
    // abort timer is real time even when `now` is injected; tests that inject a clock resolve
    // their fetches immediately so the timer is always cleared before it can fire.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadlineAt - now()));
    let result;
    try {
      result = await post(
        '/oauth/token',
        {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: grant.device_code,
        },
        undefined,
        controller.signal,
      );
      failures = 0;
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw error;
      if (now() >= deadlineAt) throw expired();
      if (++failures >= 5)
        throw new Error(
          `Lost contact with Agent Drive at ${base}. Run \`agent-drive login\` again.`,
        );
      continue;
    } finally {
      clearTimeout(timer);
    }
    // A response that resolves after the deadline — or after its request was aborted — must not
    // be trusted; fail before it can reach the config write.
    if (controller.signal.aborted || now() >= deadlineAt) throw expired();
    if (result.ok) {
      token = result.data as unknown as TokenResponse;
      continue;
    }
    const code = result.data.error;
    if (code === 'authorization_pending') continue;
    if (code === 'slow_down') interval += 5;
    else if (
      code === 'access_denied' &&
      previousKey &&
      typeof result.data.error_description === 'string' &&
      result.data.error_description.startsWith('The previous key was revoked')
    ) {
      // The saved key is revoked or belongs to another agent, so the server refuses to rotate
      // it. Start one new login without it; the config is untouched until that one succeeds.
      options.log('Your saved key no longer matches this account, so signing in fresh.');
      return deviceLogin(options, true);
    } else if (code === 'access_denied')
      throw new Error(
        typeof result.data.error_description === 'string'
          ? safeTerminalText(result.data.error_description)
          : 'The request was denied in the browser. No access was granted. ' +
            'Run the same login command again if that was a mistake.',
      );
    else if (code === 'expired_token') throw expired();
    else
      throw new Error(
        `Login failed: ${safeTerminalText(code ?? result.status)}. Run \`agent-drive login\` again.`,
      );
  }

  // The token response is untrusted input: it must carry a usable API token, drive ids must be
  // unique RFC 4122 UUIDs (canonicalized to lowercase so mixed-case aliases cannot slip past
  // duplicate detection), a new drive must be one of the listed drives, and sealed keys may only
  // arrive for listed non-new drives — all within the API's documented bounds.
  const invalidLogin = () =>
    new Error('Agent Drive returned an invalid login response. Run `agent-drive login` again.');
  if (!isValidApiToken(token.access_token)) throw invalidLogin();
  if (
    (token.api_url !== undefined && typeof token.api_url !== 'string') ||
    (token.scope !== undefined && typeof token.scope !== 'string') ||
    (token.agent_name !== undefined && typeof token.agent_name !== 'string') ||
    (token.write_paths !== undefined &&
      (!Array.isArray(token.write_paths) ||
        token.write_paths.length > MAX_DEVICE_WRITE_PATHS ||
        token.write_paths.some(
          (path) =>
            typeof path !== 'string' ||
            path.length === 0 ||
            path.length > MAX_DEVICE_WRITE_PATH_CHARS,
        )))
  )
    throw invalidLogin();
  const rawDriveIds = token.drive_ids ?? [];
  if (
    !Array.isArray(rawDriveIds) ||
    rawDriveIds.length > MAX_DEVICE_DRIVE_IDS ||
    rawDriveIds.some((id) => typeof id !== 'string' || !UUID_PATTERN.test(id))
  )
    throw invalidLogin();
  const driveIds = rawDriveIds.map(canonicalUuid);
  if (new Set(driveIds).size !== driveIds.length) throw invalidLogin();
  // Legacy servers sealed drive keys with the drive id's original (possibly uppercase) bytes
  // as HKDF info and AES-GCM AAD. Preserve every validated spelling the response carried so
  // unsealing can try them; stored and emitted ids stay canonical lowercase.
  const idSpellings = new Map<string, Set<string>>();
  const noteSpelling = (canonical: string, raw: string) => {
    if (raw === canonical) return;
    const set = idSpellings.get(canonical) ?? new Set<string>();
    set.add(raw);
    idSpellings.set(canonical, set);
  };
  rawDriveIds.forEach((raw, index) => noteSpelling(driveIds[index]!, raw));
  const rawNewDriveId = token.new_drive_id ?? null;
  if (
    rawNewDriveId !== null &&
    (typeof rawNewDriveId !== 'string' || !UUID_PATTERN.test(rawNewDriveId))
  )
    throw invalidLogin();
  const newDriveId = rawNewDriveId === null ? null : canonicalUuid(rawNewDriveId);
  if (newDriveId !== null && !driveIds.includes(newDriveId)) throw invalidLogin();
  const rawSealedKeys = token.sealed_drive_keys;
  let sealedKeys: Record<string, SealedDriveKey> | undefined;
  if (rawSealedKeys !== undefined) {
    if (!rawSealedKeys || typeof rawSealedKeys !== 'object' || Array.isArray(rawSealedKeys))
      throw invalidLogin();
    const entries = Object.entries(rawSealedKeys);
    if (entries.length > MAX_SEALED_DRIVE_KEYS) throw invalidLogin();
    sealedKeys = {};
    const seen = new Set<string>();
    for (const [rawId, sealed] of entries) {
      if (!UUID_PATTERN.test(rawId)) throw invalidLogin();
      const id = canonicalUuid(rawId);
      if (!driveIds.includes(id) || id === newDriveId || seen.has(id)) throw invalidLogin();
      seen.add(id);
      noteSpelling(id, rawId);
      sealedKeys[id] = sealed as SealedDriveKey;
    }
  }

  const driveKeys: Record<string, string> = {};
  const unsealed: string[] = [];
  const noKey: string[] = [];
  for (const driveId of driveIds) {
    // The new drive's key is generated below, so it is never "missing".
    if (driveId === newDriveId) continue;
    const sealed = sealedKeys?.[driveId];
    if (!sealed) {
      if (savedKeysCanonical[driveId]) continue;
      noKey.push(driveId);
      continue;
    }
    // Try the canonical spelling first, then every original spelling the response carried:
    // a legacy seal's AAD used the server's original UUID bytes, so only that spelling
    // authenticates. A wrong spelling simply fails GCM verification and moves to the next.
    const spellings = idSpellings.get(driveId);
    const candidates = spellings ? [driveId, ...spellings] : [driveId];
    let key: string | undefined;
    for (const spelling of candidates) {
      try {
        const candidate = await unsealDriveKey(privateKey, spelling, sealed);
        if (isValidDriveKey(candidate)) {
          key = candidate;
          break;
        }
      } catch {
        // Authentication failed for this spelling; the next candidate may match.
      }
    }
    if (key === undefined) {
      options.log(
        `Could not unseal the key for drive ${safeTerminalText(driveId)}; it is not saved.`,
      );
      noKey.push(driveId);
      continue;
    }
    driveKeys[driveId] = key;
    unsealed.push(driveId);
  }
  if (token.api_url && token.api_url.replace(/\/+$/u, '') !== base)
    options.log(
      `The server reported a different API URL (${shownUrl(token.api_url)}). Keeping ${shownUrl(base)}, the one you logged in with.`,
    );
  if (newDriveId) driveKeys[newDriveId] = generateDriveKey();
  const { backupsCleared } = await writeConfig(
    {
      apiUrl: base,
      apiKey: token.access_token,
      driveKeys,
      driveKeyOrigins: Object.fromEntries(Object.keys(driveKeys).map((id) => [id, origin])),
      // The new drive's key was made here; every sealed key arrived from another agent.
      driveKeySources: Object.fromEntries(
        Object.keys(driveKeys).map((id) => [
          id,
          id === newDriveId ? ('generated' as const) : ('grant' as const),
        ]),
      ),
    },
    {
      // Compare every returned drive against the config as it exists under the write lock: a
      // key or origin that changed while polling (another login, an import) fails closed, and a
      // multi-drive conflict saves none of the result. Drives this login writes are checked for
      // origin/key conflicts; drives it reuses unchanged must be byte-identical to the pre-poll
      // snapshot or the whole write is rejected.
      guard: (current) => {
        const currentKeys = canonicalRecord(current.driveKeys);
        const currentOrigins = canonicalRecord(current.driveKeyOrigins);
        for (const id of driveIds) {
          const written = driveKeys[id];
          if (written !== undefined) {
            const savedKey = currentKeys[id];
            const savedOrigin = currentOrigins[id];
            if (savedKey === undefined && savedOrigin === undefined) continue;
            if (savedOrigin !== origin)
              throw new Error(
                `Refusing to save drive ${safeTerminalText(id)}: it is already recorded for a different API origin.`,
              );
            if (savedKey !== undefined && savedKey !== written)
              throw new Error(
                `Refusing to replace the saved key for drive ${safeTerminalText(id)}: the login returned a different key.`,
              );
            continue;
          }
          if (
            currentKeys[id] !== snapshotDriveKeys[id] ||
            currentOrigins[id] !== snapshotDriveKeyOrigins[id]
          )
            throw new Error(
              `Refusing to save login: drive ${safeTerminalText(id)} changed while approval was pending.`,
            );
        }
      },
    },
  );

  if (backupsCleared)
    options.log(
      'Your saved credentials backup has the old API key; run `agent-drive credentials export` again when convenient.',
    );
  const usable = [
    ...new Set(
      [...driveIds, ...(newDriveId ? [newDriveId] : [])].filter(
        (id) => driveKeys[id] || savedKeysCanonical[id],
      ),
    ),
  ];
  if (!usable.length)
    throw new Error(
      `Login finished but this agent has no usable drive key. Run \`agent-drive login\` again; the owner's approval will create a drive for this agent. (The login was saved to ${configPath()}.)`,
    );
  options.log(`Logged in as agent ${safeTerminalText(token.agent_name ?? options.name)}.`);
  options.log(`Usable drives: ${usable.map(safeTerminalText).join(', ')}`);
  options.log(`Scopes: ${safeTerminalText(token.scope ?? '')}`);
  if (token.write_paths?.length)
    options.log(`Writes limited to: ${token.write_paths.map(safeTerminalText).join(', ')}`);
  options.log(`Config: ${configPath()}`);
  if (newDriveId) {
    options.log(
      `New drive ${safeTerminalText(newDriveId)} created; its key is saved in the config file.`,
    );
    options.log(BACKUP_HINT);
  }
  if (noKey.length)
    options.log(
      `No usable key for: ${noKey.map(safeTerminalText).join(', ')}. You can list names but not read contents.`,
    );
  return { unsealed, noKey, usable, newDriveId };
}

class NetworkError extends Error {}

function expired() {
  return new Error('The login code expired. Run `agent-drive login` again.');
}

/**
 * An agent that holds a drive seals its drive key to a pending login and offers it. The human
 * still approves on /connect. Prints the request facts and the approval URL, never a key.
 *
 * `verify` is the verification code the requesting device's login printed, relayed by the
 * human. It is checked against the public key the API returns for the request BEFORE the drive
 * key is sealed: a service that answers this lookup with a substituted key would receive the
 * sealed drive key, so a mismatch refuses the seal outright (docs/agent-login.md §15).
 */
export async function grantLogin(options: {
  code: string;
  verify: string;
  drive?: string;
  readOnly?: boolean;
  scopes?: string[];
  writePaths?: string[];
  client: AgentDriveClient;
  config: AgentDriveConfig;
  log: (line: string) => void;
}) {
  const { client } = options;
  // Only a key saved for this API origin may be sealed (same rule as login), so an endpoint that
  // is not the one the key belongs to cannot obtain it. Env and --key-file keys have no recorded
  // origin and are never offered by grant.
  const driveKeys = keysForOrigin(options.config, client.apiOrigin);
  const ids = Object.keys(driveKeys);
  const requested = options.drive ?? (ids.length === 1 ? ids[0] : undefined);
  if (!requested)
    throw new Error('Pass --drive <id>; this machine holds no single default drive key.');
  // --drive is a UUID: normalize its case, then match stored keys case-insensitively so a
  // legacy uppercase record spelling still resolves.
  const drive = canonicalDriveId(requested);
  const driveKey = driveRecordEntry(driveKeys, drive);
  if (!driveKey) throw new Error(`There is no drive key for ${drive} on this machine.`);
  const code = options.code.toUpperCase();
  const who = await client.whoami();
  const scopes = options.scopes?.length
    ? options.scopes
    : options.readOnly
      ? ['read']
      : ['read', 'write'];
  if (!options.scopes?.length && !scopes.every((scope) => who.scopes.includes(scope)))
    throw new Error(
      `This key does not hold ${scopes.join(' and ')}; pass --scope for what it may grant.`,
    );
  const writePaths = options.writePaths?.length ? options.writePaths : (who.writePaths ?? []);
  const expected = normalizeVerificationCode(options.verify);
  if (!expected)
    throw new Error(
      'Pass --verify with the verification code the new agent printed, exactly as shown ("a1b2 c3d4 e5f6 7890").',
    );
  let request;
  try {
    request = await client.deviceRequest(code);
  } catch (error) {
    if (error instanceof AgentDriveApiError && error.status === 404)
      throw new Error(
        `No pending login with pairing code ${code}. Check the code the other agent printed, ` +
          'or ask it to run login again.',
      );
    throw error;
  }
  options.log(
    `Request from ${safeTerminalText(request.client_name)}${request.machine ? ` on ${safeTerminalText(request.machine)}` : ''}, made ${safeTerminalText(request.created_at)}.`,
  );
  if ((await verificationCode(request.public_key)) !== expected)
    throw new Error(
      'The verification code does not match this request. Check the code the new agent printed; ' +
        'if it is right, do not grant — the request may have been tampered with.',
    );
  const sealedDriveKey = await sealDriveKey(request.public_key, drive, driveKey);
  await client.grantDevice(code, { driveId: drive, scopes, writePaths, sealedDriveKey });
  options.log(
    `Offered drive ${safeTerminalText(drive)} to ${safeTerminalText(request.client_name)} (${scopes.map(safeTerminalText).join(' ')}; ${
      !scopes.includes('write')
        ? 'no writes'
        : writePaths.length
          ? `writes under ${writePaths.map(safeTerminalText).join(', ')}`
          : 'writes anywhere in the drive'
    }). The owner approves at ${client.apiOrigin}/connect?code=${code}.`,
  );
}
