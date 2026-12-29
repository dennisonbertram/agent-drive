import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';
import { constants as osConstants } from 'node:os';
import { basename, join } from 'node:path';
import zlib from 'node:zlib';
import {
  CODEX_CAPTURE_TOKEN_ENV,
  CODEX_CAPTURE_TOKEN_HEADER,
  codexOverride,
  codexProviderFlags,
} from './capture-codex.js';
import { Drainer, Spool, SpoolFullError } from './capture-spool.js';
import { AgentDriveClient } from './client.js';
import { autoSealHeldKeys, sealClientWithDeadline } from './account-seal.js';
import {
  configPath,
  machineName,
  resolveConnection,
  resolveDriveId,
  resolveDriveKey,
} from './config.js';
import { decodeDriveKey, encryptFile } from './crypto.js';
import { AGENT_PATTERN, tracePath, traceTags } from './trace-path.js';

const MiB = 1024 * 1024;
const PER_DIRECTION = 4 * MiB;
const RESERVATION = 2 * PER_DIRECTION;
const MAX_TRACE = 9 * MiB;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'anthropic-version',
  'anthropic-beta',
  'user-agent',
  'x-stainless-lang',
  'x-stainless-package-version',
  'x-stainless-runtime',
]);
const RESPONSE_HEADERS = new Set([
  'content-type',
  'request-id',
  'x-request-id',
  'x-should-retry',
  'retry-after',
  'anthropic-ratelimit-requests-limit',
  'anthropic-ratelimit-requests-remaining',
  'anthropic-ratelimit-tokens-limit',
  'anthropic-ratelimit-tokens-remaining',
  'openai-processing-ms',
  'openai-version',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-tokens',
]);

/** Header names listed in `Connection` are hop-by-hop too (RFC 9110 section 7.6.1). */
function hopHeaders(headers: IncomingHttpHeaders) {
  const names = new Set(HOP_BY_HOP);
  for (const token of String(headers.connection ?? '').split(','))
    if (token.trim()) names.add(token.trim().toLowerCase());
  return names;
}

/** Keeps query keys but hides values of keys that look like credentials. */
export function redactQuery(path: string) {
  const at = path.indexOf('?');
  if (at < 0) return path;
  const query = path
    .slice(at + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      let key = pair.slice(0, eq);
      try {
        key = decodeURIComponent(key);
      } catch {
        /* use the raw key */
      }
      return /key|token|secret|auth|signature/iu.test(key)
        ? `${pair.slice(0, eq)}=[redacted]`
        : pair;
    })
    .join('&');
  return `${path.slice(0, at)}?${query}`;
}

type Upstream = { protocol: 'https' | 'http'; hostname: string; port: number };
export type ProxyOptions = {
  agent: string;
  driveId: string;
  driveKey: string;
  drainer: Drainer;
  log: (line: string) => void;
  upstreams?: Record<'anthropic' | 'openai', Upstream>;
  budgetBytes?: number;
  hooks?: {
    beforeEncrypt?: () => Promise<void> | void;
    onProcess?: (state: 'start' | 'end') => void;
  };
};

const DEFAULT_UPSTREAMS = {
  anthropic: { protocol: 'https', hostname: 'api.anthropic.com', port: 443 },
  openai: { protocol: 'https', hostname: 'api.openai.com', port: 443 },
} as const;

/** Keeps at most `limit` bytes; later bytes are dropped and the buffer is marked truncated. */
class Tee {
  chunks: Buffer[] = [];
  size = 0;
  truncated = false;
  push(chunk: Buffer) {
    const room = PER_DIRECTION - this.size;
    if (chunk.length > room) this.truncated = true;
    if (room <= 0) return;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(part);
    this.size += part.length;
  }
  get bytes() {
    return Buffer.concat(this.chunks);
  }
}

function pick(headers: IncomingHttpHeaders, allowed: Set<string>) {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (allowed.has(key) && value !== undefined)
      out[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function decodeBody(bytes: Buffer): unknown {
  let text: string | undefined;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = undefined;
  }
  if (text === undefined || text.includes('\0'))
    return {
      binary: true,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function parseSse(text: string) {
  const events: { event: string; data: unknown }[] = [];
  for (const block of text.split(/\r?\n\r?\n/u)) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /u, ''));
    }
    if (!data.length) continue;
    const joined = data.join('\n');
    let parsed: unknown = joined;
    try {
      parsed = JSON.parse(joined);
    } catch {
      /* keep the string */
    }
    events.push({ event, data: parsed });
  }
  return events;
}

type Captured = {
  provider: 'anthropic' | 'openai';
  method: string;
  path: string;
  startedAt: number;
  endedAt: number;
  status: number;
  requestHeaders: IncomingHttpHeaders;
  responseHeaders: IncomingHttpHeaders;
  request: Tee;
  response: Tee;
};

/** Decodes one direction. Returns the body (or an omitted marker) and records truncation. */
function direction(tee: Tee, headers: IncomingHttpHeaders, label: string, truncated: string[]) {
  let bytes = tee.bytes;
  if (tee.truncated) truncated.push(label);
  const encodings = String(headers['content-encoding'] ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && part !== 'identity')
    .reverse();
  for (const encoding of encodings) {
    try {
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        bytes = zlib.gunzipSync(bytes, {
          maxOutputLength: PER_DIRECTION,
          finishFlush: zlib.constants.Z_SYNC_FLUSH,
        });
      } else if (encoding === 'br') {
        bytes = zlib.brotliDecompressSync(bytes, { maxOutputLength: PER_DIRECTION });
      } else if (encoding === 'zstd') {
        bytes = zlib.zstdDecompressSync(bytes, { maxOutputLength: PER_DIRECTION });
      } else if (encoding === 'deflate') {
        try {
          bytes = zlib.inflateSync(bytes, {
            maxOutputLength: PER_DIRECTION,
            finishFlush: zlib.constants.Z_SYNC_FLUSH,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') throw error;
          bytes = zlib.inflateRawSync(bytes, {
            maxOutputLength: PER_DIRECTION,
            finishFlush: zlib.constants.Z_SYNC_FLUSH,
          });
        }
      } else {
        // Unknown encoding: leave remaining bytes undecoded so decodeBody marks them binary.
        break;
      }
    } catch {
      if (!truncated.includes(label)) truncated.push(label);
      return { bytes: null, omitted: { omitted: true, bytes: tee.size } };
    }
  }
  return { bytes, omitted: null };
}

export function buildTrace(agent: string, c: Captured) {
  const truncated: string[] = [];
  const req = direction(c.request, c.requestHeaders, 'request.body', truncated);
  const res = direction(c.response, c.responseHeaders, 'response.body', truncated);
  const requestBody = req.bytes ? decodeBody(req.bytes) : req.omitted;
  let responseKey: 'body' | 'sse' = 'body';
  let responseValue: unknown = res.omitted;
  if (res.bytes) {
    const decoded = decodeBody(res.bytes);
    if (
      String(c.responseHeaders['content-type'] ?? '').includes('text/event-stream') &&
      typeof decoded === 'string'
    ) {
      responseKey = 'sse';
      responseValue = parseSse(decoded);
    } else responseValue = decoded;
  }
  const model =
    (requestBody as { model?: unknown } | null)?.model ??
    (responseKey === 'body' ? (responseValue as { model?: unknown } | null)?.model : undefined);
  const trace = {
    v: 1,
    agent,
    provider: c.provider,
    startedAt: new Date(c.startedAt).toISOString(),
    endedAt: new Date(c.endedAt).toISOString(),
    durationMs: c.endedAt - c.startedAt,
    truncated,
    request: {
      method: c.method,
      path: redactQuery(c.path),
      headers: pick(c.requestHeaders, REQUEST_HEADERS),
      body: requestBody,
    },
    response: {
      status: c.status,
      headers: pick(c.responseHeaders, RESPONSE_HEADERS),
      [responseKey]: responseValue,
    } as Record<string, unknown>,
  };
  let json = JSON.stringify(trace);
  if (Buffer.byteLength(json) > MAX_TRACE) {
    delete trace.response.body;
    delete trace.response.sse;
    trace.response.body = { omitted: true, bytes: c.response.size };
    if (!truncated.includes('response.body')) truncated.push('response.body');
    json = JSON.stringify(trace);
    if (Buffer.byteLength(json) > MAX_TRACE) {
      trace.request.body = { omitted: true, bytes: c.request.size };
      if (!truncated.includes('request.body')) truncated.push('request.body');
      json = JSON.stringify(trace);
    }
  }
  return { json, model: typeof model === 'string' ? model : undefined };
}

export async function startProxy(options: ProxyOptions) {
  const upstreams = options.upstreams ?? DEFAULT_UPSTREAMS;
  const budget = options.budgetBytes ?? 64 * MiB;
  const { drainer, log } = options;
  // A fresh secret per run; without it any local process could relay through the proxy.
  const secret = randomBytes(18).toString('base64url');
  const secretHash = createHash('sha256').update(secret).digest();
  const authorized = (presented: string) =>
    timingSafeEqual(createHash('sha256').update(presented).digest(), secretHash);
  let reserved = 0;
  let peakReserved = 0;
  const dropped = new Map<string, number>();
  const tasks = new Set<Promise<void>>();
  let queue: Promise<unknown> = Promise.resolve();
  let warned = false;
  const warnOnce = (message: string) => {
    if (warned) return;
    warned = true;
    log(`capture warning: ${message}`);
  };
  const drop = (reason: string) => dropped.set(reason, (dropped.get(reason) ?? 0) + 1);

  // One trace is processed at a time, so processing allocations stay bounded.
  const enqueue = <T>(work: () => Promise<T>) => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  async function processCapture(c: Captured) {
    options.hooks?.onProcess?.('start');
    try {
      const { json, model } = buildTrace(options.agent, c);
      await options.hooks?.beforeEncrypt?.();
      const encrypted = await encryptFile(Buffer.from(json), options.driveKey);
      const suffix = randomBytes(3).toString('hex');
      const meta = {
        path: tracePath({ agent: options.agent, model, at: new Date(c.startedAt), suffix }),
        wrappedKey: encrypted.wrappedKey,
        ciphertextSize: encrypted.ciphertext.byteLength,
        tags: traceTags(options.agent, model),
      };
      await drainer.spool.add(
        `${String(c.startedAt).padStart(13, '0')}-${suffix}`,
        encrypted.ciphertext,
        meta,
      );
      drainer.kick();
    } finally {
      options.hooks?.onProcess?.('end');
    }
  }

  function handle(req: IncomingMessage, res: ServerResponse) {
    const method = req.method ?? 'GET';
    // The first path segment is the run secret: checked before any routing,
    // recording or forwarding, and never carried upstream or into logs/traces.
    const gate = /^\/([0-9A-Za-z_-]+)(\/.*|\?.*)?$/u.exec(req.url ?? '');
    const pathAuthenticated = gate !== null && authorized(gate[1] ?? '');
    const headerToken = req.headers[CODEX_CAPTURE_TOKEN_HEADER];
    const headerAuthenticated = typeof headerToken === 'string' && authorized(headerToken);
    if (!pathAuthenticated && !headerAuthenticated) {
      drop('unauthorized');
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      req.resume();
      // Do not log unauthenticated request data: a caller can place the valid
      // secret in another path segment or in the HTTP method.
      log('capture: unauthorized 401');
      return;
    }
    const routePath = pathAuthenticated ? (gate?.[2] ?? '/') : (req.url ?? '/');
    const match = /^\/(anthropic|openai)(\/.*)?$/u.exec(routePath);
    if (!match) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"unknown route"}');
      req.resume();
      return;
    }
    const provider = match[1] as 'anthropic' | 'openai';
    const path = match[2] ?? '/';
    const upstream = upstreams[provider];
    const startedAt = Date.now();
    const capturing = reserved + RESERVATION <= budget;
    if (capturing) {
      reserved += RESERVATION;
      peakReserved = Math.max(peakReserved, reserved);
    }
    const request = new Tee();
    const response = new Tee();
    let status = 0;
    let responseHeaders: IncomingHttpHeaders = {};
    let released = false;
    const release = () => {
      if (capturing && !released) reserved -= RESERVATION;
      released = true;
    };
    const line = (code: number, outcome: string) =>
      log(
        `capture: ${method} ${path.split('?')[0]} ${code} ${Date.now() - startedAt}ms ${outcome}`,
      );

    const headers: IncomingHttpHeaders = {};
    const requestHop = hopHeaders(req.headers);
    for (const [name, value] of Object.entries(req.headers))
      if (!requestHop.has(name) && name !== 'host' && name !== CODEX_CAPTURE_TOKEN_HEADER)
        headers[name] = value;
    const defaultPort = upstream.protocol === 'https' ? 443 : 80;
    headers.host =
      upstream.port === defaultPort ? upstream.hostname : `${upstream.hostname}:${upstream.port}`;
    const transport = upstream.protocol === 'https' ? https : http;
    const up = transport.request({
      host: upstream.hostname,
      port: upstream.port,
      method,
      path,
      headers,
    });
    let upstreamFailed = false;
    if (capturing) req.on('data', (chunk: Buffer) => upstreamFailed || request.push(chunk));
    req.pipe(up);
    up.on('error', (error) => {
      // Nothing worth saving: drop the buffered bytes and free the reservation.
      upstreamFailed = true;
      req.unpipe(up);
      req.resume();
      request.chunks = [];
      response.chunks = [];
      release();
      // Too late for a 502, or the client is gone: 'close' reports it.
      if (res.headersSent || res.destroyed) return void res.destroy();
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"error":"bad gateway"}');
      line(
        502,
        `not captured: upstream error (${(error as NodeJS.ErrnoException).code ?? error.message})`,
      );
    });
    up.on('response', (ures) => {
      status = ures.statusCode ?? 502;
      responseHeaders = ures.headers;
      const out: IncomingHttpHeaders = {};
      const responseHop = hopHeaders(ures.headers);
      for (const [name, value] of Object.entries(ures.headers))
        if (!responseHop.has(name)) out[name] = value;
      res.writeHead(status, out);
      if (capturing) ures.on('data', (chunk: Buffer) => response.push(chunk));
      ures.pipe(res);
      ures.on('error', () => res.destroy());
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        up.destroy();
        release();
        drop('interrupted');
        line(status || 499, 'not captured: interrupted');
      }
    });
    res.on('finish', () => {
      const code = status;
      if (upstreamFailed) return drop('upstream error');
      if (!capturing) {
        drop('memory');
        return line(code, 'not captured: memory');
      }
      const task: Promise<void> = enqueue(() =>
        processCapture({
          provider,
          method,
          path,
          startedAt,
          endedAt: Date.now(),
          status,
          requestHeaders: req.headers,
          responseHeaders,
          request,
          response,
        }),
      )
        .then(() => line(code, 'captured'))
        .catch((error: unknown) => {
          const full = error instanceof SpoolFullError;
          drop(full ? 'spool full' : 'error');
          if (!full) warnOnce(`could not save a trace: ${(error as Error).message}`);
          line(code, `not captured: ${full ? 'spool full' : 'error'}`);
        })
        .finally(() => {
          release();
          tasks.delete(task);
        });
      tasks.add(task);
    });
  }

  const server = http.createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as { port: number }).port;

  return {
    port,
    secret,
    get reservedBytes() {
      return reserved;
    },
    get peakReservedBytes() {
      return peakReserved;
    },
    dropped,
    drainer,
    /** Stops the server, waits for capture tasks (<= taskGraceMs), then drains (<= totalGraceMs overall). */
    async close(grace: { taskMs?: number; totalMs?: number } = {}) {
      const deadline = Date.now() + (grace.totalMs ?? 10_000);
      server.close();
      server.closeAllConnections();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...tasks]),
        new Promise((resolve) => (timer = setTimeout(resolve, grace.taskMs ?? 5000))),
      ]);
      clearTimeout(timer);
      await drainer.finish(deadline);
    },
    async summary() {
      const queued = await drainer.spool.queued();
      const reasons = [...dropped].map(([reason, n]) => `${reason} ${n}`).join(', ') || 'none';
      const total = [...dropped.values()].reduce((a, b) => a + b, 0);
      return `capture: ${drainer.uploaded} uploaded, ${queued.count} queued (${(queued.bytes / MiB).toFixed(1)} MiB in ${drainer.spool.dir}), ${total} not captured (${reasons}), ${await drainer.spool.invalidCount()} invalid`;
    },
  };
}

function spawnChild(command: string[], env: NodeJS.ProcessEnv, args: string[]) {
  return new Promise<number>((resolve) => {
    const child = spawn(command[0]!, args, { stdio: 'inherit', env });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    // The terminal already sends Ctrl-C to the child; stay alive so shutdown still runs.
    const onInt = () => {};
    process.on('SIGINT', onInt);
    process.on('SIGTERM', forward);
    process.on('SIGHUP', forward);
    const done = (code: number) => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', forward);
      process.off('SIGHUP', forward);
      resolve(code);
    };
    child.on('error', (error) => {
      process.stderr.write(`capture: cannot run ${command[0]}: ${error.message}\n`);
      done(127);
    });
    child.on('exit', (code, signal) =>
      done(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1)),
    );
  });
}

function chosenEnvironment(command: string[]) {
  const name = basename(command[0]!);
  const present = (variable: string) => (process.env[variable] ? variable : undefined);
  if (name === 'claude') return present('ANTHROPIC_BASE_URL');
  if (name === 'codex') return present('OPENAI_BASE_URL') ?? codexOverride(command.slice(1));
  return present('ANTHROPIC_BASE_URL') ?? present('OPENAI_BASE_URL');
}

/** Runs COMMAND with its LLM calls captured; falls back to running it unwrapped. Returns the exit code. */
export async function runCapture(input: {
  command: string[];
  agent?: string;
  drive?: string;
  apiUrl?: string;
}) {
  const { command } = input;
  if (!command.length)
    throw new Error('Usage: capture [--drive ID] [--agent NAME] -- COMMAND [ARGS...]');
  const base = basename(command[0]!);
  const agent =
    input.agent ??
    (base
      .toLowerCase()
      .replace(/[^a-z0-9._-]/gu, '-')
      .replace(/^[^a-z0-9]+/u, '')
      .slice(0, 40) ||
      'agent');
  if (!AGENT_PATTERN.test(agent))
    throw new Error('--agent must be 1-40 characters: lowercase letters, digits, ".", "_" or "-".');
  const unwrapped = (reason: string) => {
    process.stderr.write(`capture disabled: ${reason}; running ${command[0]} without capture\n`);
    return spawnChild(command, process.env, command.slice(1));
  };
  const preset = chosenEnvironment(command);
  if (preset) return unwrapped(`${preset} is already set`);

  let proxy: Awaited<ReturnType<typeof startProxy>>;
  const log = (line: string) => process.stderr.write(`${line}\n`);
  // The account-key seal starts before the child so it never delays it, but it belongs to
  // this command: every exit path — normal, unwrapped fallback, or a throw — waits for it up
  // to the seal's deadline plus a 1s grace. The deadline aborts the seal's network calls, but
  // not its local state/key-file reads, so the task itself may still be running when that
  // wait gives up. Its warnings are therefore muted the moment the command finishes: work
  // that outlives the command can never write into whatever runs next.
  let sealTask: Promise<void> | undefined;
  let sealDeadlineAt = 0;
  let sealWarnings = true;
  const sealWarn = (line: string) => {
    if (sealWarnings) log(line);
  };
  const settleSeal = async () => {
    try {
      if (!sealTask) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        sealTask,
        // Deliberately referenced: an unref'd timer would let the event loop empty out
        // while the seal is still pending, ending the process before the child's exit
        // code reaches process.exitCode. The wait stays bounded by deadline + 1s.
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, sealDeadlineAt - Date.now()) + 1_000);
        }),
      ]);
      clearTimeout(timer);
    } finally {
      sealWarnings = false;
    }
  };
  try {
    const connection = await resolveConnection(input.apiUrl);
    const driveId = resolveDriveId(input.drive, connection.config, connection.apiUrl);
    if (!/^[A-Za-z0-9_-]+$/u.test(driveId)) throw new Error(`invalid drive ID ${driveId}`);
    const driveKey = await resolveDriveKey(
      driveId,
      connection.apiUrl,
      undefined,
      connection.config,
    );
    if (!driveKey) throw new Error(`no drive key for drive ${driveId}`);
    decodeDriveKey(driveKey);
    const client = new AgentDriveClient({
      apiUrl: connection.apiUrl,
      apiKey: connection.apiKey,
      machine: machineName(),
      driveKey,
    });
    // Throttled account-key sealing on the capture path too; concurrent with the wrapped
    // command, which never waits on it to start.
    const seal = sealClientWithDeadline(connection.apiUrl, connection.apiKey, machineName());
    sealDeadlineAt = seal.deadlineAt;
    sealTask = autoSealHeldKeys({
      client: seal.client,
      config: connection.config,
      selectedDriveId: driveId,
      keys: { [driveId]: driveKey },
      deadline: seal.deadline,
      deadlineAt: seal.deadlineAt,
      warn: sealWarn,
    }).then(
      () => undefined,
      () => undefined,
    );
    const spool = await Spool.open(join(`${configPath()}.state`, 'capture', driveId));
    const drainer = new Drainer(spool, client, driveId, { log });
    proxy = await startProxy({ agent, driveId, driveKey, drainer, log });
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/\s+/gu, ' ')
      .replace(/\.$/u, '');
    try {
      return await unwrapped(reason);
    } finally {
      await settleSeal();
    }
  }

  try {
    proxy.drainer.kick(); // leftovers from earlier offline runs
    const origin = `http://127.0.0.1:${proxy.port}`;
    const env = {
      ...process.env,
      ANTHROPIC_BASE_URL: `${origin}/${proxy.secret}/anthropic`,
      // Codex itself uses its per-provider OpenAI URL and custom header below.
      // Descendant SDK clients inherit these path-authenticated base URLs.
      OPENAI_BASE_URL: `${origin}/${proxy.secret}/openai/v1`,
      ...(base === 'codex' ? { [CODEX_CAPTURE_TOKEN_ENV]: proxy.secret } : {}),
    };
    const args =
      base === 'codex'
        ? [...codexProviderFlags(proxy.port), ...command.slice(1)]
        : command.slice(1);
    const code = await spawnChild(command, env, args);
    await proxy.close();
    log(await proxy.summary());
    return code;
  } finally {
    await settleSeal();
  }
}
