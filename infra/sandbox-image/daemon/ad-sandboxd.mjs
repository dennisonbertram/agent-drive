// ad-sandboxd: the root supervisor of an Agent Drive sandbox. It receives the drive key sealed
// to a key pair that exists only in this process, mounts /drive as root, and runs every shell
// and command as the unprivileged `agent` user. Node 24, no dependencies.
//
// Control plane, under ${API_ORIGIN}/api/internal/sandboxes/${SANDBOX_ID} (bearer token):
//   POST boot          { bootPublicKey }
//   GET  seal          202/204 until sealed, then once: 200 { sealedDriveKey: { epk, iv, ct },
//                      driveId, apiKey, daemonToken? }. The seal is bound to driveId. BOOT_TOKEN
//                      ends with this reply; daemonToken replaces it for the calls below.
//   POST heartbeat     { mountHealth, pendingUploads, conflicts, errorCode? }
//   POST idle-stopped  { pendingUploads, conflicts }
//
// WebSocket, one process per connection on /ws. With REPLAY_STATE set, only connections that carry it
// as the `state` of `fly-replay-src` are accepted: the router adds it once it has checked a ticket.
//   client text    { type: 'exec', command?, tty?, cols?, rows?, timeoutSec? }  No command: a shell
//                  in tmux, which survives a dropped connection and has no time limit.
//                  { type: 'resize', cols, rows } | { type: 'flush' } | { type: 'exit' }
//   client binary  stdin; an empty frame is end of input
//   server text    { type: 'exit', code, signal } | { type: 'flush', ...status }
//                  | { type: 'error', code }
//   server binary  raw output
import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createDecipheriv, createECDH, createHash, hkdfSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';

const PORT = 8080; // SANDBOX_DAEMON_PORT in apps/web/src/sandboxes/fly-provider.ts
const DRIVE = '/drive';
const WORKSPACE = '/workspace';
const STATUS_SOCKET = '/run/agent-drive/status.sock';
const AGENT_ID = 1000;
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const HEARTBEAT_MS = 15_000;
const PING_MS = 20_000;
const MOUNT_TIMEOUT_MS = 30_000;
const FLUSH_TIMEOUT_MS = 60_000;
const UNMOUNT_TIMEOUT_MS = 15_000;
const MAX_EXEC_SEC = 900;
const STDIN_DRAIN_MS = 30_000;
const MAX_MESSAGE_BYTES = 1024 * 1024;
/** The size limit alone would let a client send empty fragments without end. */
const MAX_FRAGMENTS = 256;
const MAX_SESSIONS = 32;
/** Keep a report far below the API's 256 KiB body limit, even when JSON escapes every byte. */
const MAX_CONFLICTS = 100;
const MAX_CONFLICT_BYTES = 16 * 1024;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- configuration

export function readConfig(env) {
  const { SANDBOX_ID, BOOT_TOKEN, REPLAY_STATE, API_ORIGIN, IDLE_TIMEOUT_SEC = '1800' } = env;
  if (!UUID.test(SANDBOX_ID ?? '')) throw new Error('SANDBOX_ID must be a UUID.');
  if (!BOOT_TOKEN) throw new Error('BOOT_TOKEN is missing.');
  // Unset is allowed for local use. A damaged value must not turn the check off.
  if (REPLAY_STATE !== undefined && !/^[\w-]{43}$/u.test(REPLAY_STATE))
    throw new Error('REPLAY_STATE is invalid.');
  const origin = new URL(API_ORIGIN ?? '');
  if (origin.protocol !== 'https:') throw new Error('API_ORIGIN must use https.');
  const idle = Number(IDLE_TIMEOUT_SEC);
  if (!Number.isInteger(idle) || idle < 300 || idle > 3600)
    throw new Error('IDLE_TIMEOUT_SEC must be a whole number from 300 to 3600.');
  return {
    sandboxId: SANDBOX_ID,
    bootToken: BOOT_TOKEN,
    replayState: REPLAY_STATE,
    apiOrigin: origin.origin,
    idleTimeoutMs: idle * 1000,
  };
}

/** Built from nothing, so no secret in the daemon's environment can reach the agent user. */
export function agentEnvironment() {
  return {
    HOME: '/home/agent',
    USER: 'agent',
    LOGNAME: 'agent',
    SHELL: '/bin/bash',
    PATH,
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
  };
}

/** The only environment that holds the unsealed keys: the root mount process. */
export function mountEnvironment({ driveKey, apiKey, apiOrigin, sandboxId }) {
  return {
    HOME: '/root',
    PATH,
    LANG: 'C.UTF-8',
    AGENT_DRIVE_KEY: driveKey,
    AGENT_DRIVE_API_KEY: apiKey,
    AGENT_DRIVE_API_URL: apiOrigin,
    // Each wake brings a new API key. Uploads left on the disk must still be found.
    AGENT_DRIVE_WRITEBACK_NAMESPACE: sandboxId,
  };
}

/** Whether a `fly-replay-src` header (`instance=…;region=…;t=…;state=…`) carries this state, once. */
export function replayStateMatches(header, expected) {
  const states = String(header ?? '')
    .split(/[;,]/u)
    .map((part) => part.trim())
    .filter((part) => part.startsWith('state='));
  if (states.length !== 1) return false;
  const given = Buffer.from(states[0].slice('state='.length));
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** The conflicts to report, limited in number and size. */
export function capConflicts(conflicts) {
  const kept = [];
  let bytes = 0;
  for (const path of conflicts.slice(0, MAX_CONFLICTS)) {
    bytes += Buffer.byteLength(path);
    if (bytes > MAX_CONFLICT_BYTES) break;
    kept.push(path);
  }
  // Never empty when there are conflicts: an empty list means the sandbox is safe to delete.
  if (!kept.length && conflicts.length)
    kept.push(Buffer.from(conflicts[0]).subarray(0, 1024).toString());
  return kept;
}

// ---------------------------------------------------------------- Device Seal

function decodeField(value, maxChars) {
  if (typeof value !== 'string' || !value || value.length > maxChars)
    throw new Error('Invalid sealed key.');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error('Invalid sealed key.');
  return bytes;
}

/** Opens an `agent-drive-device-v1` seal; the format is in docs/crypto.md. */
export function unsealDriveKey(ecdh, driveId, sealed) {
  const epk = decodeField(sealed?.epk, 96);
  const iv = decodeField(sealed?.iv, 32);
  const ct = decodeField(sealed?.ct, 4096);
  if (epk.length !== 65 || epk[0] !== 4 || iv.length !== 12 || ct.length <= 16)
    throw new Error('Invalid sealed key.');
  const shared = ecdh.computeSecret(epk);
  const aes = Buffer.from(hkdfSync('sha256', shared, 'agent-drive-device-v1', driveId, 32));
  shared.fill(0);
  try {
    const decipher = createDecipheriv('aes-256-gcm', aes, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(driveId));
    decipher.setAuthTag(ct.subarray(-16));
    const key = Buffer.concat([decipher.update(ct.subarray(0, -16)), decipher.final()]).toString();
    if (decodeField(key, 43).length !== 32) throw new Error('Invalid sealed key.');
    return key;
  } finally {
    aes.fill(0);
  }
}

// ---------------------------------------------------------------- system calls, replaced in tests

/** Sends one command to the mount's status socket and returns its reply. */
export function requestStatus(cmd, timeoutMs, path = STATUS_SOCKET) {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let reply = '';
    const timer = setTimeout(() => socket.destroy(new Error('Status timed out.')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ cmd })}\n`));
    socket.on('data', (chunk) => {
      reply += chunk;
      if (!reply.includes('\n')) return;
      socket.destroy();
      try {
        const { ok, mountHealth, pendingUploads, conflicts } = JSON.parse(reply);
        if (!ok) throw new Error('The mount refused the status request.');
        resolve({ mountHealth, pendingUploads, conflicts });
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      reject(new Error('The status socket closed without a reply.'));
    });
  });
}

function spawnMount({ driveId, ...secrets }) {
  mkdirSync(dirname(STATUS_SOCKET), { recursive: true, mode: 0o700 });
  chmodSync(dirname(STATUS_SOCKET), 0o700);
  const owner = String(AGENT_ID);
  return spawn(
    '/usr/local/bin/agent-drive',
    [
      ...['mount', DRIVE, '--drive', driveId, '--allow-other', '--uid', owner, '--gid', owner],
      ...['--status-socket', STATUS_SOCKET],
    ],
    // Its messages can name files in the drive, so they stay out of the machine's logs.
    { cwd: '/', env: mountEnvironment(secrets), stdio: 'ignore', detached: true },
  );
}

/** PIDs whose real user is the agent. The owner of /proc/PID is not reliable: a process can hide it. */
function agentPids() {
  return readdirSync('/proc').filter((pid) => {
    if (!/^\d+$/u.test(pid)) return false;
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      return (
        Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]) === AGENT_ID && !/^State:\s+Z/mu.test(status)
      );
    } catch {
      return false; // It ended meanwhile.
    }
  });
}

/** Ends everything the agent user runs, because open files would block the unmount. */
async function endAgentProcesses() {
  const signalAll = (signal) => {
    const pids = agentPids();
    for (const pid of pids)
      try {
        process.kill(Number(pid), signal);
      } catch {
        // It ended meanwhile.
      }
    return pids.length;
  };
  signalAll('SIGTERM');
  for (let step = 0; step < 20 && agentPids().length; step += 1) await sleep(100);
  // Repeated, because a process can fork between the listing and the signal.
  for (let step = 0; step < 20 && signalAll('SIGKILL'); step += 1) await sleep(50);
}

function spawnAgent({ command, tty, cols, rows }) {
  const argv = command ? ['bash', '-lc', command] : ['tmux', 'new-session', '-A', '-s', 'main'];
  const pty = ['python3', '-I', join(import.meta.dirname, 'pty.py'), String(cols), String(rows)];
  return spawn(
    'setpriv',
    // Setting `uid` also clears root's supplementary groups; no-new-privs disarms setuid programs.
    ['--no-new-privs', ...(tty ? pty : []), ...argv],
    {
      uid: AGENT_ID,
      gid: AGENT_ID,
      cwd: WORKSPACE,
      env: agentEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe', tty ? 'pipe' : 'ignore'],
      detached: true,
    },
  );
}

const systemDeps = {
  fetch: (...args) => fetch(...args),
  requestStatus,
  spawnMount,
  spawnAgent,
  endAgentProcesses,
  port: PORT,
  pollMs: 1000,
  heartbeatMs: HEARTBEAT_MS,
  mountTimeoutMs: MOUNT_TIMEOUT_MS,
  flushTimeoutMs: FLUSH_TIMEOUT_MS,
  stdinDrainMs: STDIN_DRAIN_MS,
  log: (event, fields) => process.stdout.write(`${JSON.stringify({ event, ...fields })}\n`),
};

// ---------------------------------------------------------------- WebSocket (RFC 6455)

function acceptWebSocket(req, socket, { onText, onBinary, onClose }) {
  const accept = createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  // A browser drops the connection unless the server picks one of the protocols it offered;
  // the router's ticket (`ad-ticket.<jwt>`) arrives as one and was verified there.
  const protocol = req.headers['sec-websocket-protocol']?.split(',')[0].trim();
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...(protocol ? [`Sec-WebSocket-Protocol: ${protocol}`] : []),
      '\r\n',
    ].join('\r\n'),
  );
  socket.setNoDelay(true);
  let pending = Buffer.alloc(0);
  let message = [];
  let fragments = 0;
  let messageBytes = 0;
  let messageOpcode = 0;
  let closing = false;
  let alive = true;

  /** False when the caller should wait for the socket's `drain` before sending more. */
  const send = (opcode, data) => {
    if (!socket.writable) return true;
    const body = Buffer.from(data);
    const header = Buffer.alloc(body.length < 126 ? 2 : body.length < 65_536 ? 4 : 10);
    header[0] = 0x80 | opcode;
    if (header.length === 2) header[1] = body.length;
    else if (header.length === 4) {
      header[1] = 126;
      header.writeUInt16BE(body.length, 2);
    } else {
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(body.length), 2);
    }
    return socket.write(Buffer.concat([header, body]));
  };
  const close = (code) => {
    if (closing) return;
    closing = true;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code);
    send(8, body);
    socket.end();
    socket.resume();
    // Long enough for a slow client to receive the output that is still buffered.
    setTimeout(() => socket.destroy(), 30_000).unref();
  };

  const onFrame = (fin, opcode, data) => {
    if (opcode >= 8) {
      if (!fin || data.length > 125 || opcode > 10) close(1002);
      // A close payload is empty or starts with a 2-byte code.
      else if (opcode === 8) close(data.length === 1 ? 1002 : 1000);
      else if (opcode === 9) send(10, data);
      return;
    }
    // Opcode 0 continues a message that has started; 1 and 2 start one.
    if (opcode > 2 || (opcode === 0) !== messageOpcode > 0) return close(1002);
    if (opcode) messageOpcode = opcode;
    fragments += 1;
    messageBytes += data.length;
    if (fragments > MAX_FRAGMENTS || messageBytes > MAX_MESSAGE_BYTES) return close(1009);
    if (data.length) message.push(data);
    if (!fin) return;
    const whole = Buffer.concat(message);
    const isText = messageOpcode === 1;
    message = [];
    fragments = 0;
    messageBytes = 0;
    messageOpcode = 0;
    if (!isText) return onBinary(whole);
    if (!isUtf8(whole)) return close(1007);
    onText(whole.toString());
  };
  socket.on('data', (chunk) => {
    alive = true;
    if (closing) return;
    pending = Buffer.concat([pending, chunk]);
    while (!closing && pending.length >= 2) {
      const [first, second] = pending;
      // Clients must mask every frame, and no extension that uses the reserved bits was agreed.
      if (first & 0x70 || !(second & 0x80)) return close(1002);
      let length = second & 0x7f;
      const lengthBytes = length === 126 ? 2 : length === 127 ? 8 : 0;
      const start = 6 + lengthBytes;
      if (pending.length < start) return;
      if (lengthBytes === 2) length = pending.readUInt16BE(2);
      if (lengthBytes === 8) length = Number(pending.readBigUInt64BE(2));
      if (length > MAX_MESSAGE_BYTES) return close(1009);
      if (pending.length < start + length) return;
      const mask = pending.subarray(start - 4, start);
      const data = Buffer.from(pending.subarray(start, start + length));
      for (let index = 0; index < length; index += 1) data[index] ^= mask[index & 3];
      pending = pending.subarray(start + length);
      onFrame((first & 0x80) !== 0, first & 0x0f, data);
    }
  });

  // Keeps the Fly proxy from closing a quiet stream, and drops a client that vanished: it would
  // otherwise count as an active session and keep the sandbox running.
  let missed = 0;
  const pinger = setInterval(() => {
    missed = alive || socket.isPaused() ? 0 : missed + 1;
    alive = false;
    if (missed >= 3) socket.destroy();
    else if (!closing) send(9, '');
  }, PING_MS);
  // The HTTP server leaves sockets half-open, so a client's FIN alone would not end the session.
  socket.on('end', () => socket.destroy());
  socket.on('close', () => {
    clearInterval(pinger);
    closing = true;
    onClose();
  });
  return {
    json: (value) => send(1, JSON.stringify(value)),
    binary: (data) => send(2, data),
    close,
  };
}

// ---------------------------------------------------------------- daemon

class Rejected extends Error {
  constructor(status) {
    super(`The control plane answered ${status}.`);
    this.status = status;
  }
}

const terminalSize = (value, fallback) =>
  Number.isInteger(value) && value > 0 && value <= 1000 ? value : fallback;

export function createDaemon(config, overrides = {}) {
  const deps = { ...systemDeps, ...overrides };
  const sessions = new Set();
  let token = config.bootToken;
  let running = false;
  let lastActive = Date.now();
  let lastStatus = { mountHealth: 'unmounted', pendingUploads: 0, conflicts: [] };
  let mount;
  let mountExited;
  let stopped = false;
  const { promise: stopRequested, resolve: resolveStop } = Promise.withResolvers();
  const stop = () => {
    stopped = true;
    resolveStop('signal');
  };
  /** Sleeps, but ends early when the sandbox is told to stop. */
  const wait = (ms) => Promise.race([sleep(ms), stopRequested]);

  /** Retries network errors, 429 and 5xx; any other refusal throws `Rejected`. */
  async function api(method, path, body, attempts = 5) {
    for (let attempt = 1; ; attempt += 1) {
      let failure;
      try {
        const response = await deps.fetch(
          `${config.apiOrigin}/api/internal/sandboxes/${config.sandboxId}/${path}`,
          {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (response.ok) {
          const text = await response.text();
          return { status: response.status, body: text ? JSON.parse(text) : undefined };
        }
        failure = new Rejected(response.status);
      } catch (error) {
        failure = error;
      }
      const refused = failure instanceof Rejected && failure.status < 500 && failure.status !== 429;
      if (refused || attempt >= attempts) throw failure;
      await sleep(deps.pollMs * attempt);
    }
  }

  /** Waits for a client to seal the key. No client within the idle timeout counts as idle. */
  async function pullSeal() {
    const deadline = Date.now() + config.idleTimeoutMs;
    while (!stopped && Date.now() < deadline) {
      const reply = await api('GET', 'seal');
      if (reply.status === 200) return reply.body ?? {};
      await wait(deps.pollMs);
    }
    return undefined;
  }

  /** True once the mount answers as healthy; false if it exits or takes too long. */
  async function mountReady() {
    let exited = false;
    void mountExited.then(() => {
      exited = true;
    });
    const deadline = Date.now() + deps.mountTimeoutMs;
    while (!exited && !stopped && Date.now() < deadline) {
      try {
        lastStatus = await deps.requestStatus('status', 5000);
        if (lastStatus.mountHealth === 'mounted' && !exited) return true;
      } catch {
        // The socket appears once the drive is mounted.
      }
      await wait(Math.min(250, deps.pollMs));
    }
    return false;
  }

  /** Heartbeats until there is a reason to stop. */
  async function supervise() {
    while (running) {
      let status;
      try {
        status = await deps.requestStatus('status', 5000);
      } catch {
        status = { ...lastStatus, mountHealth: 'degraded' };
      }
      if (!running) break;
      lastStatus = status;
      try {
        await api('POST', 'heartbeat', { ...status, conflicts: capConflicts(status.conflicts) }, 2);
      } catch (error) {
        // The sandbox was revoked or deleted. Anything else is an outage: keep working.
        if (error instanceof Rejected && [401, 403, 404, 410].includes(error.status))
          return 'revoked';
        deps.log('heartbeat_failed');
      }
      if (sessions.size) lastActive = Date.now();
      if (Date.now() - lastActive >= config.idleTimeoutMs) return 'idle';
      await wait(deps.heartbeatMs);
    }
    return 'signal';
  }

  /** `confirmed` only when the mount itself answered that nothing is left to upload. */
  async function flushUploads() {
    const deadline = Date.now() + deps.flushTimeoutMs;
    while (Date.now() < deadline && mount.exitCode === null && mount.signalCode === null) {
      try {
        lastStatus = await deps.requestStatus('flush', deadline - Date.now());
        if (lastStatus.pendingUploads === 0) return { confirmed: true, status: lastStatus };
      } catch {
        // Try again until the grace period ends.
      }
      await sleep(deps.pollMs);
    }
    return { confirmed: false, status: lastStatus };
  }

  let clientFlush;
  /**
   * One flush at a time for all clients, so they cannot pile up sockets and mount threads.
   * `shutDown` does not join it: that flush can have started before the last write.
   */
  const flushForClient = () =>
    (clientFlush ??= deps.requestStatus('flush', deps.flushTimeoutMs).finally(() => {
      clientFlush = undefined;
    }));

  /** Refuses connections, uploads what is left, unmounts, and tells the control plane why. */
  async function shutDown(reason, errorCode) {
    running = false;
    deps.log('stopping', { reason, errorCode });
    for (const session of sessions) session.close(errorCode ? 1011 : 1001);
    if (mount) {
      await deps.endAgentProcesses();
      if (!errorCode) {
        const { confirmed, status } = await flushUploads();
        if (!confirmed) {
          errorCode = 'flush_failed';
          // The last count can be older than the last write, so it must not say that all is saved.
          lastStatus = { ...status, pendingUploads: Math.max(1, status.pendingUploads) };
          deps.log('flush_failed');
        }
      }
      // One SIGTERM only: a second makes the CLI exit without waiting for the unmount.
      mount.kill('SIGTERM');
      const force = setTimeout(() => mount.kill('SIGKILL'), UNMOUNT_TIMEOUT_MS);
      await mountExited;
      clearTimeout(force);
    }
    const { pendingUploads, conflicts } = lastStatus;
    const left = { pendingUploads, conflicts: capConflicts(conflicts) };
    try {
      // `idle-stopped` means a clean stop and takes no error code.
      if (reason === 'idle' && !errorCode) await api('POST', 'idle-stopped', left, 3);
      else
        await api(
          'POST',
          'heartbeat',
          { mountHealth: 'unmounted', ...left, ...(errorCode ? { errorCode } : {}) },
          3,
        );
    } catch {
      deps.log('final_report_failed');
    }
    server.close();
    return errorCode ? 1 : 0;
  }

  function startSession(req, socket) {
    let child;
    let exited = false; // The process that was started.
    let groupEnded = false; // Its whole group: background children can outlive it.
    let timedOut = false;
    let tty = false;
    let timer;
    let resumeInput; // Set while the client's input waits for the program to read.
    const signalGroup = (signal) => {
      if (!child?.pid || groupEnded) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // It ended meanwhile.
      }
      if (signal === 'SIGKILL') groupEnded = true;
    };

    const exec = (message) => {
      const { command } = message;
      if (child || (command !== undefined && (typeof command !== 'string' || !command)))
        return connection.close(1008);
      tty = command === undefined || message.tty === true;
      const fail = () => {
        connection.json({ type: 'error', code: 'exec_failed' });
        connection.close(1011);
      };
      try {
        const spawned = deps.spawnAgent({
          command,
          tty,
          cols: terminalSize(message.cols, 80),
          rows: terminalSize(message.rows, 24),
        });
        // First, because a failed spawn reports itself on the next tick, and an error that nobody
        // handles would end the daemon.
        spawned.on('error', fail);
        // Out of file descriptors (EMFILE), Node returns a child that has no streams at all.
        if (!spawned.stdin || !spawned.stdout || !spawned.stderr || (tty && !spawned.stdio?.[3]))
          throw new Error('The process has no streams.');
        child = spawned;
      } catch {
        return fail();
      }
      // Writing to a program that has ended is not an error worth reporting.
      for (const stream of [child.stdin, child.stdio[3]]) stream?.on('error', () => undefined);
      // ponytail: stdout and stderr share one stream; separating them needs a tagged frame.
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (data) => {
          if (connection.binary(data)) return;
          stream.pause();
          socket.once('drain', () => stream.resume());
        });
      child.on('exit', () => {
        exited = true;
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        // The command is done. A child that let go of its output was put in the background on
        // purpose, and stays.
        groupEnded = true;
        connection.json(
          timedOut
            ? { type: 'exit', code: null, signal: 'SIGKILL' }
            : { type: 'exit', code, signal },
        );
        connection.close(1000);
      });
      // Only an interactive shell runs without a limit.
      if (command !== undefined) {
        const asked = Number.isInteger(message.timeoutSec) ? message.timeoutSec : MAX_EXEC_SEC;
        const seconds = Math.min(Math.max(asked, 1), MAX_EXEC_SEC);
        timer = setTimeout(() => {
          timedOut = true;
          signalGroup('SIGKILL');
          child.stdout.destroy();
          child.stderr.destroy();
        }, seconds * 1000);
      }
    };

    const flush = async () => {
      try {
        const status = await flushForClient();
        connection.json({ type: 'flush', ...status });
      } catch {
        connection.json({ type: 'error', code: 'flush_failed' });
      }
    };

    const onText = (text) => {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return connection.close(1007);
      }
      if (message?.type === 'exec') exec(message);
      else if (message?.type === 'resize') {
        const cols = terminalSize(message.cols, 80);
        if (tty) child.stdio[3].write(`${cols} ${terminalSize(message.rows, 24)}\n`);
      } else if (message?.type === 'flush') void flush();
      else connection.close(message?.type === 'exit' ? 1000 : 1008);
    };
    const onBinary = (data) => {
      if (!child) return connection.close(1008);
      if (!data.length) {
        // On a terminal, end of input is the Ctrl-D byte.
        if (!tty) child.stdin.end();
      } else if (child.stdin.writable && !child.stdin.write(data)) {
        pauseInput();
      }
    };
    /**
     * Stops reading from the client until the program has read its input. After `stdinDrainMs` it
     * reads on anyway, because a paused socket hides whether the client is still there. The next
     * input pauses it again, so little can pile up.
     */
    const pauseInput = () => {
      // One chunk from the socket can hold several frames.
      if (resumeInput) return;
      const { stdin } = child;
      resumeInput = () => {
        clearTimeout(drainTimer);
        stdin.off('drain', resumeInput);
        stdin.off('close', resumeInput);
        resumeInput = undefined;
        socket.resume();
      };
      const drainTimer = setTimeout(resumeInput, deps.stdinDrainMs);
      stdin.on('drain', resumeInput);
      stdin.on('close', resumeInput);
      socket.pause();
    };
    const onClose = () => {
      sessions.delete(connection);
      lastActive = Date.now();
      // Hangs up a terminal; the tmux server behind a shell has its own session and lives on.
      if (!tty) signalGroup('SIGKILL');
      else if (!exited) signalGroup('SIGHUP');
      clearTimeout(timer);
      resumeInput?.();
    };
    const connection = acceptWebSocket(req, socket, { onText, onBinary, onClose });
    sessions.add(connection);
  }

  // Node checks `headersTimeout` only at this interval, which is 30 seconds by default.
  const server = createServer({ connectionsCheckingInterval: 5000 }, (_req, res) => {
    res.writeHead(running ? 200 : 503).end();
  });
  server.maxConnections = MAX_SESSIONS;
  server.headersTimeout = 10_000;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    // Destroyed once the reply is sent: a client that never hangs up must not hold a connection.
    const refuse = (status) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroySoon();
    };
    // Other machines may reach this port. Only the router knows the state, and it checks tickets.
    if (
      config.replayState !== undefined &&
      !replayStateMatches(req.headers['fly-replay-src'], config.replayState)
    )
      return refuse('403 Forbidden');
    // Fail closed: nothing runs before the drive is mounted or after it is lost.
    if (!running || sessions.size >= MAX_SESSIONS) return refuse('503 Service Unavailable');
    if (req.url.split('?')[0] !== '/ws') return refuse('404 Not Found');
    if (
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' ||
      !req.headers['sec-websocket-key']
    )
      return refuse('400 Bad Request');
    if (head.length) socket.unshift(head);
    startSession(req, socket);
  });

  /** Runs the sandbox until it stops, and resolves with the exit code. */
  async function run() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(deps.port, resolve);
    });
    // Accepting a connection can fail too, for example with EMFILE. That must not end the daemon.
    server.on('error', () => deps.log('server_error'));
    const ecdh = createECDH('prime256v1');
    let seal;
    try {
      await api('POST', 'boot', { bootPublicKey: ecdh.generateKeys('base64url') });
      seal = await pullSeal();
    } catch (error) {
      deps.log('boot_failed', { status: error instanceof Rejected ? error.status : undefined });
      server.close();
      return 1;
    }
    if (!seal) return shutDown(stopped ? 'signal' : 'idle');
    if (typeof seal.daemonToken === 'string' && seal.daemonToken) token = seal.daemonToken;

    let driveKey;
    try {
      if (!UUID.test(seal.driveId ?? '') || typeof seal.apiKey !== 'string' || !seal.apiKey)
        throw new Error('The seal reply is incomplete.');
      driveKey = unsealDriveKey(ecdh, seal.driveId, seal.sealedDriveKey);
    } catch {
      return shutDown('error', 'key_unseal_failed');
    }
    try {
      const { driveId, apiKey } = seal;
      const { apiOrigin, sandboxId } = config;
      mount = deps.spawnMount({ driveId, driveKey, apiKey, apiOrigin, sandboxId });
    } catch {
      return shutDown('error', 'mount_failed');
    }
    // From here only the mount process needs the keys.
    driveKey = undefined;
    seal = undefined;
    mountExited = new Promise((resolve) => {
      mount.once('exit', () => resolve('mount_exited'));
      mount.once('error', () => resolve('mount_exited'));
    });
    if (!(await mountReady()))
      return stopped ? shutDown('signal') : shutDown('error', 'mount_failed');

    running = true;
    lastActive = Date.now();
    deps.log('ready');
    const reason = await Promise.race([supervise(), mountExited, stopRequested]);
    return reason === 'mount_exited' ? shutDown('error', 'mount_failed') : shutDown(reason);
  }

  return { run, stop, server };
}

if (import.meta.main) {
  const config = readConfig(process.env);
  delete process.env.BOOT_TOKEN;
  delete process.env.REPLAY_STATE;
  const daemon = createDaemon(config);
  process.on('SIGTERM', daemon.stop);
  process.on('SIGINT', daemon.stop);
  process.exit(await daemon.run());
}
