import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createInstaboxLiveWorkspaceTransport,
  createLiveWorkspaceProvider,
  LIVE_WORKSPACE_HELPER_SOURCE,
} from './live-workspace.js';

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  closed = false;
  argsForTest: string[] = [];

  kill(signal: NodeJS.Signals = 'SIGTERM') {
    if (this.closed) return false;
    this.killed = true;
    this.signalCode = signal;
    this.stdin.end();
    this.stdout.end();
    queueMicrotask(() => {
      this.closed = true;
      this.emit('close', null, signal);
    });
    return true;
  }

  finish(output = '') {
    this.exitCode = 0;
    this.stdout.end(output);
    queueMicrotask(() => {
      this.closed = true;
      this.emit('close', 0, null);
    });
  }
}

function fakeInstabox(
  options: {
    malformedFirstList?: boolean;
    changedMachineOnSecondLookup?: boolean;
    changedRootOnReconnect?: boolean;
    failInit?: boolean;
    badHash?: boolean;
  } = {},
) {
  const children: FakeChild[] = [];
  const argsSeen: string[][] = [];
  const helperInitPayloads: Array<Record<string, unknown>> = [];
  const listPayloads: Array<Record<string, unknown>> = [];
  let machineLookups = 0;
  let helperSessions = 0;

  const spawnFake = ((_: string, args: readonly string[]) => {
    argsSeen.push([...args]);
    const child = new FakeChild();
    child.argsForTest = [...args];
    children.push(child);
    if (!args.includes('python3')) {
      let output = '';
      if (args[0] === 'get') {
        machineLookups += 1;
        const id =
          options.changedMachineOnSecondLookup && machineLookups > 1 ? 'm_other' : 'm_synthetic';
        output = JSON.stringify({ id, status: 'running' });
      } else if (args.includes('sha256sum')) {
        const hash = createHash('sha256').update(LIVE_WORKSPACE_HELPER_SOURCE).digest('hex');
        output = `${options.badHash ? '0'.repeat(64) : hash}  ${args.at(-1)}\n`;
      }
      setImmediate(() => child.finish(output));
      return child;
    }

    helperSessions += 1;
    const session = helperSessions;
    let buffered = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      for (;;) {
        const newline = buffered.indexOf('\n');
        if (newline < 0) return;
        const request = JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>;
        buffered = buffered.slice(newline + 1);
        if (request.op === 'init') helperInitPayloads.push(request);
        if (request.op === 'list') listPayloads.push(request);
        if (options.malformedFirstList && session === 1 && request.op === 'list') {
          child.stdout.write('{broken-json}\n');
          continue;
        }
        const response =
          request.op === 'init' && options.failInit
            ? { id: request.id, ok: false, errno: 'ENOENT' }
            : {
                id: request.id,
                ok: true,
                ...(request.op === 'init'
                  ? {
                      rootIdentity:
                        options.changedRootOnReconnect && session > 1
                          ? 'another-device:another-inode'
                          : 'root-device:root-inode',
                    }
                  : {}),
                ...(request.op === 'list'
                  ? {
                      entries: [
                        {
                          name: 'page-entry.txt',
                          kind: 'file',
                          size: 4,
                          mtimeMs: 10,
                          versionId: 'v1',
                        },
                      ],
                      nextCursor: null,
                    }
                  : {}),
              };
        child.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  return { spawnFake, children, argsSeen, helperInitPayloads, listPayloads };
}

describe('Instabox live workspace transport', () => {
  it('advertises helper-supported file and directory create, and maps page requests and replies', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const provider = await createLiveWorkspaceProvider({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      transport: {
        request: async (payload) => {
          requests.push(payload);
          return payload.op === 'list'
            ? { id: payload.id as string | number, ok: true, entries: [], nextCursor: 'next-page' }
            : { id: payload.id as string | number, ok: true, path: payload.path };
        },
        close: async () => undefined,
      },
    });
    try {
      const caps = await provider.dispatch({ id: 'caps', op: 'capabilities' });
      expect(caps).toMatchObject({
        capabilities: { write: true, ops: expect.arrayContaining(['openWrite', 'mkdir']) },
      });
      expect(
        await provider.dispatch({ id: 'page', op: 'list', path: '/docs', cursor: 'cursor-2' }),
      ).toMatchObject({ id: 'page', ok: true, entries: [], nextCursor: 'next-page' });
      expect(
        await provider.dispatch({ id: 'mkdir', op: 'mkdir', path: '/new-folder' }),
      ).toMatchObject({
        id: 'mkdir',
        ok: true,
        path: '/new-folder',
      });
      expect(requests).toEqual([
        { id: 'page', op: 'list', path: '/docs', cursor: 'cursor-2' },
        { id: 'mkdir', op: 'mkdir', path: '/new-folder' },
      ]);
    } finally {
      await provider.close();
    }
  });

  it('resolves a registered name once, pins the ID and root, and preserves bounded list cursors', async () => {
    const fake = fakeInstabox();
    const beforeIOIds: string[] = [];
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'registered-workspace',
      root: '/work/project',
      beforeIO: async (machineId) => {
        beforeIOIds.push(machineId);
      },
      spawnProcess: fake.spawnFake,
    });
    try {
      const response = await transport.request({
        id: 1,
        op: 'list',
        path: '/docs',
        cursor: 'c-12',
      });
      expect(response).toMatchObject({ id: 1, ok: true, entries: [{ name: 'page-entry.txt' }] });
      expect(fake.argsSeen[0]).toEqual(['get', 'registered-workspace', '--json']);
      expect(
        fake.argsSeen
          .filter((args) => args[0] === 'ssh')
          .every((args) => args[1] === 'm_synthetic'),
      ).toBe(true);
      expect(beforeIOIds).toEqual(['m_synthetic']);
      expect(fake.helperInitPayloads).toEqual([{ id: 'init', op: 'init', root: '/work/project' }]);
      expect(fake.listPayloads).toEqual([{ id: 1, op: 'list', path: '/docs', cursor: 'c-12' }]);
    } finally {
      await transport.close();
    }
  });

  it('rejects a malformed reply without hanging, resets the session, and pins root identity on reconnect', async () => {
    const fake = fakeInstabox({ malformedFirstList: true });
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      spawnProcess: fake.spawnFake,
    });
    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const response = await Promise.race([
        transport.request({ id: 7, op: 'list', path: '/', cursor: '0' }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('transport request hung')), 1500);
        }),
      ]);
      if (timeout) clearTimeout(timeout);
      expect(response).toMatchObject({ id: 7, ok: true, nextCursor: null });
      expect(fake.helperInitPayloads).toEqual([
        { id: 'init', op: 'init', root: '/work/project' },
        { id: 'init', op: 'init', root: '/work/project', rootIdentity: 'root-device:root-inode' },
      ]);
      expect(fake.argsSeen.filter((args) => args[0] === 'get')).toEqual([
        ['get', 'm_synthetic', '--json'],
        ['get', 'm_synthetic', '--json'],
      ]);
    } finally {
      await transport.close();
    }
    expect(
      fake.children
        .filter((child) => child.argsForTest.includes('python3'))
        .every((child) => child.closed),
    ).toBe(true);
  });

  it('stops and cleans an SSH attempt when the helper rejects root initialization', async () => {
    const fake = fakeInstabox({ failInit: true });
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/missing/root',
      spawnProcess: fake.spawnFake,
    });
    let helperPath = '';
    try {
      await expect(transport.request({ id: 1, op: 'list', path: '/' })).rejects.toThrow(
        'initialization failed (ENOENT)',
      );
      const copy = fake.argsSeen.find((args) => args[0] === 'cp');
      helperPath = copy?.[1] ?? '';
      expect(helperPath).not.toBe('');
    } finally {
      await transport.close();
    }
    expect(existsSync(helperPath)).toBe(false);
    expect(fake.children.some((child) => child.killed && child.closed)).toBe(true);
  });

  it('refuses reconnect if a registered machine name resolves to a different machine ID', async () => {
    const fake = fakeInstabox({ malformedFirstList: true, changedMachineOnSecondLookup: true });
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'registered-workspace',
      root: '/work/project',
      spawnProcess: fake.spawnFake,
    });
    try {
      await expect(transport.request({ id: 1, op: 'list', path: '/' })).rejects.toThrow(
        'different machine ID',
      );
      expect(fake.argsSeen.filter((args) => args.includes('python3'))).toHaveLength(1);
    } finally {
      await transport.close();
    }
  });

  it('refuses to serve a different root after reconnect', async () => {
    const fake = fakeInstabox({ malformedFirstList: true, changedRootOnReconnect: true });
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      spawnProcess: fake.spawnFake,
    });
    try {
      await expect(transport.request({ id: 1, op: 'list', path: '/' })).rejects.toThrow(
        'root identity changed',
      );
      expect(fake.helperInitPayloads[1]).toEqual({
        id: 'init',
        op: 'init',
        root: '/work/project',
        rootIdentity: 'root-device:root-inode',
      });
    } finally {
      await transport.close();
    }
  });

  it('has the helper remove its own upload directory at startup, so a killed CLI leaves nothing', async () => {
    const fake = fakeInstabox();
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      spawnProcess: fake.spawnFake,
    });
    try {
      await transport.request({ id: 1, op: 'list', path: '/' });
      const session = fake.argsSeen.find((args) => args.includes('python3'))!;
      expect(session.at(-1)).toBe('--self-clean');
      expect(session.at(-2)).toMatch(
        /^\/tmp\/agent-drive-live-[0-9a-f-]+\/agent-drive-live-workspace-v1\.py$/,
      );
      // No extra remote round trip on the happy path.
      expect(fake.argsSeen.some((args) => args.includes('rm'))).toBe(false);
    } finally {
      await transport.close();
    }
    expect(fake.argsSeen.some((args) => args.includes('rm'))).toBe(false);
  });

  it('removes the exact remote directory when startup fails before the helper runs', async () => {
    const fake = fakeInstabox({ badHash: true });
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      spawnProcess: fake.spawnFake,
    });
    try {
      await expect(transport.request({ id: 1, op: 'list', path: '/' })).rejects.toThrow(
        'integrity check failed',
      );
    } finally {
      await transport.close();
    }
    const mkdir = fake.argsSeen.find((args) => args.includes('mkdir'))!;
    const remoteDir = mkdir.at(-1)!;
    expect(remoteDir).toMatch(/^\/tmp\/agent-drive-live-[0-9a-f-]+$/);
    expect(fake.argsSeen.filter((args) => args.includes('rm'))).toEqual([
      ['ssh', 'm_synthetic', '--', 'rm', '-rf', '--', remoteDir],
    ]);
  });

  it('does not let a failing remote cleanup hide the startup error', async () => {
    const fake = fakeInstabox({ badHash: true });
    const failingRm = ((cmd: string, args: readonly string[]) => {
      if (args.includes('rm')) {
        const child = new FakeChild();
        setImmediate(() => {
          child.exitCode = 1;
          child.stdout.end();
          child.closed = true;
          child.emit('close', 1, null);
        });
        return child;
      }
      return (fake.spawnFake as unknown as (c: string, a: readonly string[]) => FakeChild)(
        cmd,
        args,
      );
    }) as unknown as typeof import('node:child_process').spawn;
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      spawnProcess: failingRm,
    });
    try {
      await expect(transport.request({ id: 1, op: 'list', path: '/' })).rejects.toThrow(
        'integrity check failed',
      );
    } finally {
      await transport.close();
    }
  });

  it('helper --self-clean deletes only its own agent-drive-live directory', () => {
    const base = mkdtempSync('/tmp/agent-drive-live-test-');
    // Not directly under /tmp with the expected prefix guard: must be left alone.
    const dir = `${base}/agent-drive-live-x`;
    mkdirSync(dir);
    writeFileSync(`${dir}/h.py`, LIVE_WORKSPACE_HELPER_SOURCE);
    execFileSync('python3', ['-I', `${dir}/h.py`, '--self-clean'], { input: '' });
    expect(existsSync(dir)).toBe(true);
    rmSync(base, { recursive: true, force: true });

    const own = `/tmp/agent-drive-live-${process.pid}-selfclean`;
    mkdirSync(own);
    writeFileSync(`${own}/h.py`, LIVE_WORKSPACE_HELPER_SOURCE);
    execFileSync('python3', ['-I', `${own}/h.py`, '--self-clean'], { input: '' });
    expect(existsSync(own)).toBe(false);
  });
});

describe('Instabox session whose SSH process dies', () => {
  it('fails the write instead of crashing the process with an unhandled EPIPE', async () => {
    const fake = fakeInstabox();
    const transport = createInstaboxLiveWorkspaceTransport({
      sandboxId: 'm_synthetic',
      root: '/work/project',
      spawnProcess: fake.spawnFake,
    });
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => void uncaught.push(error);
    const existing = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    try {
      await transport.ensureReady!();
      const session = fake.children.at(-1)!;
      session.stdin._write = (_chunk, _encoding, callback) =>
        callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      await expect(
        transport.request({ id: 1, op: 'write', handleId: 'h', offset: 0, data: 'AAAA' }),
      ).rejects.toThrow('EPIPE');
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncaught).toEqual([]);
      // The next request opens a new session.
      await expect(transport.request({ id: 2, op: 'list', path: '/' })).resolves.toMatchObject({
        id: 2,
        ok: true,
      });
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const listener of existing) process.on('uncaughtException', listener);
      await transport.close();
    }
  });
});
