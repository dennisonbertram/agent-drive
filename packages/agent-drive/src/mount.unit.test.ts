import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptedSize } from './crypto-format.js';
import { AgentDriveApiError, AgentDriveClient } from './client.js';
import {
  createMountBridge,
  resolveMountHelper,
  runLinuxMount,
  runLinuxMountBridge,
  type MountResponse,
} from './mount.js';
import { createMountWriteback } from './mount-writeback.js';

const DRIVE = '11111111-1111-4111-8111-111111111111';
const VERSION = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function entry(path: string, ciphertextSize: number, versionId = VERSION) {
  return {
    fileId: '33333333-3333-4333-8333-333333333333',
    versionId,
    path,
    ciphertextSize,
    agentId: 'agent',
    machineId: null,
    userId: null,
    tags: [],
    description: null,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

function mountedVersion(id: string, plaintextBytes: number) {
  return {
    id,
    path: '/file',
    ciphertextSize: encryptedSize(plaintextBytes),
    wrappedKey: 'synthetic-wrapped-key',
    agentId: 'synthetic-agent',
    machineId: null,
    userId: null,
    tags: [],
    description: null,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

async function scratch() {
  const path = await mkdtemp(join(tmpdir(), 'agent-drive-mount-test-'));
  dirs.push(path);
  return path;
}

describe('mount bridge', () => {
  it('lists one directory page with canonical single-component names and plaintext sizes', async () => {
    const client = {
      browse: vi.fn().mockResolvedValue({
        items: [
          {
            kind: 'folder' as const,
            path: '/notes/daily',
            items: 2,
            ciphertextSize: 0,
            createdAt: '',
          },
          entry('/notes/readme.txt', encryptedSize(5)),
        ],
        nextCursor: 'next-page',
      }),
      openRangeReader: vi.fn(),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(bridge.request({ id: 'a', op: 'list', path: '/notes' })).resolves.toEqual({
        id: 'a',
        ok: true,
        entries: [
          { name: 'daily', kind: 'directory', size: 0, mtimeMs: Date.parse('') || 0 },
          {
            name: 'readme.txt',
            kind: 'file',
            size: 5,
            mtimeMs: Date.parse('2026-01-02T03:04:05.000Z'),
            versionId: VERSION,
            fileId: '33333333-3333-4333-8333-333333333333',
          },
        ],
        nextCursor: 'next-page',
      });
      expect(client.browse).toHaveBeenCalledWith(DRIVE, { folder: '/notes' });
      expect(client.openRangeReader).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('uses delimiter listing at the root so nested files are not treated as direct children', async () => {
    const client = {
      browse: vi.fn().mockResolvedValue({
        items: [
          { kind: 'folder' as const, path: '/nested', items: 1, ciphertextSize: 0, createdAt: '' },
          entry('/root.txt', encryptedSize(1)),
        ],
        nextCursor: null,
      }),
      openRangeReader: vi.fn(),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(bridge.request({ id: 1, op: 'list', path: '/' })).resolves.toMatchObject({
        ok: true,
        entries: [
          { name: 'nested', kind: 'directory' },
          { name: 'root.txt', kind: 'file' },
        ],
      });
      expect(client.browse).toHaveBeenCalledWith(DRIVE, { folder: '/' });
      expect(client.openRangeReader).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('reads bounded ranges through one version-pinned reader and closes it on unmount', async () => {
    const payload = Buffer.from('binary\0payload');
    const reader = {
      plaintextBytes: payload.byteLength,
      version: mountedVersion(VERSION, payload.byteLength),
      read: vi.fn(async (offset: number, size: number) => payload.subarray(offset, offset + size)),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn().mockResolvedValue(reader),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'read',
          path: '/notes/data.bin',
          versionId: VERSION,
          offset: 2,
          size: 4,
        }),
      ).resolves.toEqual({ id: 1, ok: true, data: payload.subarray(2, 6).toString('base64') });
      await expect(
        bridge.request({
          id: 2,
          op: 'read',
          path: '/notes/data.bin',
          versionId: VERSION,
          offset: 5,
          size: 4,
        }),
      ).resolves.toEqual({ id: 2, ok: true, data: payload.subarray(5, 9).toString('base64') });
      expect(client.openRangeReader).toHaveBeenCalledWith(DRIVE, '/notes/data.bin', VERSION, {
        signal: expect.any(AbortSignal),
      });
      expect(client.openRangeReader).toHaveBeenCalledTimes(1);
      expect(reader.read).toHaveBeenNthCalledWith(1, 2, 4);
      expect(reader.read).toHaveBeenNthCalledWith(2, 5, 4);
    } finally {
      await bridge.close();
    }
    expect(reader.close).toHaveBeenCalledTimes(1);
  });

  it('logs why a read failed without the path or any URL', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const client = {
      browse: vi.fn(),
      openRangeReader: vi
        .fn()
        .mockRejectedValue(
          new TypeError(
            'fetch failed for https://storage.example/obj?X-Amz-Signature=secret\nnext',
          ),
        ),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'read',
          path: '/private/notes.md',
          versionId: VERSION,
          offset: 0,
          size: 4,
        }),
      ).resolves.toMatchObject({ id: 1, ok: false, errno: 'EIO' });
      const logged = stderr.mock.calls.map(([line]) => String(line)).join('');
      expect(logged).toBe(
        'Agent Drive mount: a read failed (EIO, TypeError: fetch failed for <url> next).\n',
      );
    } finally {
      stderr.mockRestore();
      await bridge.close();
    }
  });

  it('returns zero bytes for a pinned read at or past EOF without reading the range', async () => {
    const reader = {
      plaintextBytes: 3,
      version: mountedVersion(VERSION, 3),
      read: vi.fn(async (offset: number, size: number) => {
        if (offset >= 3) throw Object.assign(new Error('offset past EOF'), { code: 'EINVAL' });
        return new Uint8Array([1, 2, 3]).subarray(offset, offset + size);
      }),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn(async () => reader) },
      DRIVE,
    );
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'read',
          path: '/file',
          versionId: VERSION,
          offset: 3,
          size: 4,
        }),
      ).resolves.toEqual({ id: 1, ok: true, data: '' });
      await expect(
        bridge.request({
          id: 2,
          op: 'read',
          path: '/file',
          versionId: VERSION,
          offset: 8,
          size: 4,
        }),
      ).resolves.toEqual({ id: 2, ok: true, data: '' });
      expect(reader.read).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('lists a staged-only file once after all remote pages and keeps remote collisions authoritative', async () => {
    const staged = [
      {
        path: '/docs/first.txt',
        size: 8,
        handleId: 'first-1',
        recoveryPath: '/private/first',
        state: 'dirty',
        versionId: VERSION,
      },
      {
        path: '/docs/dirty',
        size: 9,
        handleId: 'dirty-1',
        recoveryPath: '/private/stage',
        state: 'dirty',
        versionId: VERSION,
      },
      {
        path: '/docs/new.txt',
        size: 3,
        handleId: 'new-1',
        recoveryPath: '/private/new',
        state: 'dirty',
      },
    ];
    const client = {
      browse: vi
        .fn()
        .mockResolvedValueOnce({
          items: [entry('/docs/a', encryptedSize(1)), entry('/docs/first.txt', encryptedSize(2))],
          nextCursor: 'p2',
        })
        .mockResolvedValueOnce({
          items: [
            entry('/docs/dirty', encryptedSize(2), '33333333-3333-4333-8333-333333333333'),
            entry('/docs/z', encryptedSize(1)),
          ],
          nextCursor: null,
        }),
      openRangeReader: vi.fn(),
    };
    const writeback = {
      listStaged: vi.fn(async () => staged),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: [],
        maxReadBytes: 1024,
        maxWriteBytes: 1024,
        ops: [],
      },
      writeback: writeback as never,
    });
    try {
      const first = await bridge.request({ id: 1, op: 'list', path: '/docs' });
      const second = await bridge.request({ id: 2, op: 'list', path: '/docs', cursor: 'p2' });
      expect(first).toMatchObject({
        entries: [{ name: 'a' }, { name: 'first.txt', size: 8, versionId: 'staged:first-1' }],
        nextCursor: 'p2',
      });
      expect(second).toMatchObject({
        entries: [
          { name: 'dirty', size: 2, versionId: '33333333-3333-4333-8333-333333333333' },
          { name: 'z' },
          { name: 'new.txt', size: 3, versionId: 'staged:new-1' },
        ],
        nextCursor: null,
      });
      const allNames = [
        ...(first as { entries: { name: string }[] }).entries,
        ...(second as { entries: { name: string }[] }).entries,
      ].map((item) => item.name);
      expect(allNames.filter((name) => name === 'dirty')).toHaveLength(1);
      expect(allNames.filter((name) => name === 'new.txt')).toHaveLength(1);
    } finally {
      await bridge.close();
    }
  });

  it('keeps staged candidates isolated across interleaved listing cursors', async () => {
    const client = {
      browse: vi
        .fn()
        .mockResolvedValueOnce({
          items: [entry('/docs/a', encryptedSize(1))],
          nextCursor: 'cursor-a',
        })
        .mockResolvedValueOnce({
          items: [entry('/docs/b', encryptedSize(1))],
          nextCursor: 'cursor-b',
        })
        .mockResolvedValueOnce({
          items: [entry('/docs/dirty', encryptedSize(2), '33333333-3333-4333-8333-333333333333')],
          nextCursor: null,
        })
        .mockResolvedValueOnce({
          items: [entry('/docs/dirty', encryptedSize(2), '33333333-3333-4333-8333-333333333333')],
          nextCursor: null,
        }),
      openRangeReader: vi.fn(),
    };
    const writeback = {
      listStaged: vi.fn(async () => [
        {
          path: '/docs/dirty',
          size: 9,
          handleId: 'dirty-1',
          recoveryPath: '/private/stage',
          state: 'dirty',
          versionId: VERSION,
        },
        {
          path: '/docs/local.txt',
          size: 3,
          handleId: 'local-1',
          recoveryPath: '/private/local',
          state: 'dirty',
        },
      ]),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: [],
        maxReadBytes: 1024,
        maxWriteBytes: 1024,
        ops: [],
      },
      writeback: writeback as never,
    });
    try {
      const firstA = await bridge.request({ id: 1, op: 'list', path: '/docs' });
      const firstB = await bridge.request({ id: 2, op: 'list', path: '/docs' });
      const lastA = await bridge.request({ id: 3, op: 'list', path: '/docs', cursor: 'cursor-a' });
      const lastB = await bridge.request({ id: 4, op: 'list', path: '/docs', cursor: 'cursor-b' });
      expect(firstA).toMatchObject({ entries: [{ name: 'a' }] });
      expect(firstB).toMatchObject({ entries: [{ name: 'b' }] });
      const lastAEntries = (
        lastA as { entries: { name: string; size: number; versionId?: string }[] }
      ).entries;
      const lastBEntries = (
        lastB as { entries: { name: string; size: number; versionId?: string }[] }
      ).entries;
      expect(lastAEntries.find((item) => item.name === 'dirty')).toMatchObject({
        size: 2,
        versionId: '33333333-3333-4333-8333-333333333333',
      });
      expect(lastBEntries.find((item) => item.name === 'dirty')).toMatchObject({
        size: 2,
        versionId: '33333333-3333-4333-8333-333333333333',
      });
      expect(lastAEntries.filter((item) => item.name === 'local.txt')).toHaveLength(1);
      expect(lastBEntries.filter((item) => item.name === 'local.txt')).toHaveLength(1);
      expect(writeback.listStaged).toHaveBeenCalledTimes(2);
    } finally {
      await bridge.close();
    }
  });

  it('reports unresolved startup recovery on stderr with remote and local paths', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const root = await scratch();
    const helper = join(root, 'exit-helper');
    await writeFile(helper, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o700 });
    await chmod(helper, 0o700);
    const writeback = {
      recover: vi.fn(async () => [
        { path: '/docs/report.txt', state: 'conflict', recoveryPath: '/private/local-stage' },
      ]),
      close: vi.fn(async () => {}),
    };
    try {
      await runLinuxMount(
        { browse: vi.fn(), openRangeReader: vi.fn() },
        DRIVE,
        join(root, 'mountpoint'),
        { helperPath: helper, writeback: writeback as never },
      );
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('/docs/report.txt'));
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('/private/local-stage'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('shows untrusted recovery paths on one escaped stderr line without changing them', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const remotePath =
      '/docs/Résumé — 東京 (v2)\u001bX\r\nAgent Drive mount recovery: x\u009b\u007f.txt';
    const localPath = '/private/stage\u{202E} #1, [draft].tmp';
    const result = { path: remotePath, state: 'pending', recoveryPath: localPath };
    const writeback = { recover: vi.fn(async () => [result]), close: vi.fn(async () => {}) };
    try {
      const bridge = await createMountBridge({ browse: vi.fn(), openRangeReader: vi.fn() }, DRIVE, {
        writeback: writeback as never,
      });
      await bridge.close();
      const lines = stderr.mock.calls.map(([chunk]) => String(chunk));
      expect(lines).toEqual([
        'Agent Drive mount recovery: pending for /docs/Résumé — 東京 (v2)\\u001bX\\r\\nAgent Drive mount recovery: x\\u009b\\u007f.txt; local recovery file: /private/stage\\u202e #1, [draft].tmp\n',
      ]);
      expect(result).toEqual({ path: remotePath, state: 'pending', recoveryPath: localPath });
    } finally {
      stderr.mockRestore();
    }
  });

  it('negotiates capabilities, stages bytes, and keeps a pinned read available after release', async () => {
    const payload = Buffer.from([0, 255, 17, 128]);
    let released = false;
    let writtenBytes: Uint8Array | undefined;
    const writeback = {
      openWrite: vi.fn(async () => ({
        handleId: 'handle-1',
        recoveryPath: '/private/stage',
        size: 0,
      })),
      write: vi.fn(async (_handleId: string, _offset: number, bytes: Uint8Array) => {
        writtenBytes = Uint8Array.from(bytes);
        return { bytesWritten: bytes.byteLength };
      }),
      truncate: vi.fn(async (_handleId: string, size: number) => ({ size })),
      readStaged: vi.fn(async (_handleId: string, offset: number, size: number) => {
        if (released) throw Object.assign(new Error('closed'), { code: 'EBADF' });
        return {
          data: payload.subarray(offset, offset + size),
          eof: offset + size >= payload.byteLength,
        };
      }),
      flush: vi.fn(async () => ({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        path: '/docs/new.bin',
      })),
      release: vi.fn(async () => {
        released = true;
        return {};
      }),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const reader = {
      version: mountedVersion('cccccccc-cccc-4ccc-8ccc-cccccccccccc', payload.byteLength),
      plaintextBytes: payload.byteLength,
      read: vi.fn(async (offset: number, size: number) => payload.subarray(offset, offset + size)),
      close: vi.fn(async () => {}),
    };
    const client = { browse: vi.fn(), openRangeReader: vi.fn(async () => reader) };
    const capabilities = {
      readOnly: false,
      write: true,
      delete: false,
      writePaths: ['/docs'],
      maxReadBytes: 1024 * 1024,
      maxWriteBytes: 1024 * 1024,
      ops: [
        'capabilities',
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'truncate',
        'readStaged',
        'flush',
        'release',
        'mkdir',
        'rename',
      ],
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities,
      writeback: writeback as never,
    });
    try {
      await expect(bridge.request({ id: 5, op: 'capabilities' })).resolves.toEqual({
        id: 5,
        ok: true,
        capabilities,
      });
      await expect(
        bridge.request({ id: 6, op: 'openWrite', path: '/outside/no.txt', baseVersionId: null }),
      ).resolves.toMatchObject({ id: 6, ok: false, errno: 'EACCES' });
      await expect(
        bridge.request({
          id: 7,
          op: 'openWrite',
          path: '/docs/new.bin',
          baseVersionId: null,
          truncateOnOpen: true,
        }),
      ).resolves.toMatchObject({ id: 7, ok: true, handleId: 'handle-1', size: 0 });
      expect(writeback.openWrite).toHaveBeenCalledWith(
        '/docs/new.bin',
        null,
        undefined,
        true,
        true,
        false,
      );
      await expect(
        bridge.request({
          id: 8,
          op: 'write',
          handleId: 'handle-1',
          offset: 0,
          data: payload.toString('base64'),
        }),
      ).resolves.toMatchObject({ id: 8, ok: true, bytesWritten: payload.byteLength });
      await expect(
        bridge.request({
          id: 9,
          op: 'read',
          path: '/docs/new.bin',
          versionId: 'staged:handle-1',
          offset: 1,
          size: 2,
        }),
      ).resolves.toEqual({ id: 9, ok: true, data: payload.subarray(1, 3).toString('base64') });
      await expect(
        bridge.request({ id: 10, op: 'flush', handleId: 'handle-1' }),
      ).resolves.toMatchObject({
        id: 10,
        ok: true,
        version: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', path: '/docs/new.bin' },
      });
      await expect(
        bridge.request({ id: 11, op: 'release', handleId: 'handle-1' }),
      ).resolves.toMatchObject({ id: 11, ok: true });
      await expect(
        bridge.request({
          id: 12,
          op: 'read',
          path: '/docs/new.bin',
          versionId: 'staged:handle-1',
          offset: 0,
          size: 4,
        }),
      ).resolves.toEqual({ id: 12, ok: true, data: payload.toString('base64') });
      expect(client.openRangeReader).toHaveBeenCalledWith(
        DRIVE,
        '/docs/new.bin',
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        {
          signal: expect.any(AbortSignal),
        },
      );
      expect(Array.from(writtenBytes ?? [])).toEqual(Array.from(payload));
    } finally {
      await bridge.close();
    }
  });

  it('lets immutable directory reads proceed during a flush while same-handle writes wait', async () => {
    let finishFlush!: (version: { id: string; path: string }) => void;
    let startFlush!: () => void;
    const flushStarted = new Promise<void>((resolve) => {
      startFlush = resolve;
    });
    const flushResult = new Promise<{ id: string; path: string }>((resolve) => {
      finishFlush = resolve;
    });
    const writeback = {
      openWrite: vi.fn(async () => ({
        handleId: 'handle-1',
        recoveryPath: '/private/stage',
        size: 0,
      })),
      write: vi.fn(async (_handleId: string, _offset: number, data: Uint8Array) => ({
        bytesWritten: data.byteLength,
      })),
      flush: vi.fn(async () => {
        startFlush();
        return await flushResult;
      }),
      release: vi.fn(async () => ({})),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(async () => ({
        items: [entry('/docs/readme.txt', encryptedSize(3))],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
    };
    const capabilities = {
      readOnly: false,
      write: true,
      delete: false,
      writePaths: ['/docs'],
      maxReadBytes: 1024 * 1024,
      maxWriteBytes: 1024 * 1024,
      ops: ['capabilities', 'stat', 'list', 'read', 'openWrite', 'write', 'flush', 'release'],
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities,
      writeback: writeback as never,
    });
    try {
      await bridge.request({
        id: 'open',
        op: 'openWrite',
        path: '/docs/new.txt',
        baseVersionId: null,
      });
      const flush = bridge.request({ id: 'flush', op: 'flush', handleId: 'handle-1' });
      await flushStarted;
      await expect(
        bridge.request({ id: 'list', op: 'list', path: '/docs' }),
      ).resolves.toMatchObject({
        id: 'list',
        ok: true,
      });
      const write = bridge.request({
        id: 'write',
        op: 'write',
        handleId: 'handle-1',
        offset: 0,
        data: Buffer.from('x').toString('base64'),
      });
      await Promise.resolve();
      expect(writeback.write).not.toHaveBeenCalled();
      finishFlush({ id: VERSION, path: '/docs/new.txt' });
      await expect(flush).resolves.toMatchObject({ ok: true, version: { id: VERSION } });
      await expect(write).resolves.toMatchObject({ ok: true, bytesWritten: 1 });
      expect(writeback.write).toHaveBeenCalledTimes(1);
      expect(client.browse).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.close();
    }
  });

  it('serializes pinned reads during a flush and drains them before closing the shared reader', async () => {
    const SECOND_VERSION = '44444444-4444-4444-8444-444444444444';
    const firstPayload = Buffer.from('first');
    const secondPayload = Buffer.from('second');
    const thirdPayload = Buffer.from('third');
    let finishFlush!: (version: { id: string; path: string }) => void;
    let startFlush!: () => void;
    const flushStarted = new Promise<void>((resolve) => (startFlush = resolve));
    const flushResult = new Promise<{ id: string; path: string }>((resolve) => {
      finishFlush = resolve;
    });
    let finishFirstRead!: () => void;
    let rejectFirstRead: ((error: Error) => void) | undefined;
    let markFirstReadStarted!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => (markFirstReadStarted = resolve));
    let finishThirdRead!: () => void;
    let markThirdReadStarted!: () => void;
    const thirdReadStarted = new Promise<void>((resolve) => (markThirdReadStarted = resolve));
    let thirdCloseResolved = false;
    const firstReader = {
      version: mountedVersion(VERSION, firstPayload.byteLength),
      plaintextBytes: firstPayload.byteLength,
      read: vi.fn(
        () =>
          new Promise<Uint8Array>((resolve, reject) => {
            rejectFirstRead = reject;
            finishFirstRead = () => {
              rejectFirstRead = undefined;
              resolve(firstPayload);
            };
            markFirstReadStarted();
          }),
      ),
      close: vi.fn(async () => {
        const reject = rejectFirstRead;
        rejectFirstRead = undefined;
        reject?.(Object.assign(new Error('reader closed during active read'), { code: 'EIO' }));
      }),
    };
    const secondReader = {
      version: mountedVersion(SECOND_VERSION, secondPayload.byteLength),
      plaintextBytes: secondPayload.byteLength,
      read: vi.fn(async () => secondPayload),
      close: vi.fn(async () => {}),
    };
    const thirdReader = {
      version: mountedVersion(SECOND_VERSION, thirdPayload.byteLength),
      plaintextBytes: thirdPayload.byteLength,
      read: vi.fn(
        () =>
          new Promise<Uint8Array>((resolve) => {
            finishThirdRead = () => resolve(thirdPayload);
            markThirdReadStarted();
          }),
      ),
      close: vi.fn(async () => {}),
    };
    const writeback = {
      openWrite: vi.fn(async () => ({
        handleId: 'flush-handle',
        recoveryPath: '/private/stage',
        size: 0,
      })),
      flush: vi.fn(async () => {
        startFlush();
        return await flushResult;
      }),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(async (_drive: string, path: string) => {
        if (path === '/docs/first') return firstReader;
        if (path === '/docs/second') return secondReader;
        return thirdReader;
      }),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024,
        maxWriteBytes: 1024,
        ops: ['openWrite', 'flush', 'read'],
      },
      writeback: writeback as never,
    });

    try {
      await bridge.request({
        id: 'open',
        op: 'openWrite',
        path: '/docs/save',
        baseVersionId: null,
      });
      const flush = bridge.request({ id: 'flush', op: 'flush', handleId: 'flush-handle' });
      await flushStarted;
      const first = bridge.request({
        id: 'read-first',
        op: 'read',
        path: '/docs/first',
        versionId: VERSION,
        offset: 0,
        size: firstPayload.byteLength,
      });
      await firstReadStarted;
      const second = bridge.request({
        id: 'read-second',
        op: 'read',
        path: '/docs/second',
        versionId: SECOND_VERSION,
        offset: 0,
        size: secondPayload.byteLength,
      });

      expect(firstReader.close).not.toHaveBeenCalled();
      expect(client.openRangeReader).toHaveBeenCalledTimes(1);
      finishFirstRead();
      await expect(first).resolves.toEqual({
        id: 'read-first',
        ok: true,
        data: firstPayload.toString('base64'),
      });
      await expect(second).resolves.toEqual({
        id: 'read-second',
        ok: true,
        data: secondPayload.toString('base64'),
      });
      expect(client.openRangeReader).toHaveBeenCalledTimes(2);

      const third = bridge.request({
        id: 'read-third',
        op: 'read',
        path: '/docs/third',
        versionId: SECOND_VERSION,
        offset: 0,
        size: thirdPayload.byteLength,
      });
      await thirdReadStarted;
      const closing = bridge.close().then(() => {
        thirdCloseResolved = true;
      });
      finishFlush({ id: VERSION, path: '/docs/save' });
      await expect(flush).resolves.toMatchObject({ ok: true });
      await Promise.resolve();
      expect(thirdCloseResolved).toBe(false);
      expect(thirdReader.close).not.toHaveBeenCalled();
      finishThirdRead();
      await expect(third).resolves.toMatchObject({
        ok: true,
        data: thirdPayload.toString('base64'),
      });
      await closing;
      expect(thirdReader.close).toHaveBeenCalledTimes(1);
    } finally {
      finishFlush({ id: VERSION, path: '/docs/save' });
      rejectFirstRead?.(new Error('test cleanup'));
      finishThirdRead?.();
      await bridge.close();
    }
  });

  it('overlays only direct staged files and keeps remote directories on a name collision', async () => {
    const client = {
      browse: vi.fn().mockResolvedValue({
        items: [
          {
            kind: 'folder' as const,
            path: '/docs/collision',
            items: 1,
            ciphertextSize: 0,
            createdAt: '',
          },
        ],
        nextCursor: null,
      }),
      openRangeReader: vi.fn(),
    };
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
      listStaged: vi.fn(async (folder?: string) =>
        folder === '/docs'
          ? [
              {
                path: '/docs/collision',
                size: 4,
                handleId: 'stage-1',
                recoveryPath: '/private/a',
                state: 'dirty',
              },
              {
                path: '/docs/new.txt',
                size: 2,
                handleId: 'stage-2',
                recoveryPath: '/private/b',
                state: 'dirty',
              },
            ]
          : [],
      ),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: [],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: [],
      },
      writeback,
    });
    try {
      await expect(
        bridge.request({ id: 'overlay', op: 'list', path: '/docs' }),
      ).resolves.toMatchObject({
        ok: true,
        entries: [
          { name: 'collision', kind: 'directory' },
          { name: 'new.txt', kind: 'file', size: 2, versionId: 'staged:stage-2' },
        ],
      });
      await expect(
        bridge.request({ id: 'collision-stat', op: 'stat', path: '/docs/collision' }),
      ).resolves.toMatchObject({
        ok: true,
        entry: { name: 'collision', kind: 'directory' },
      });
      expect(writeback.listStaged).toHaveBeenCalledWith('/docs');
    } finally {
      await bridge.close();
    }
  });

  it('retires a staged handle when the writeback cannot close without flushing', async () => {
    const client = { browse: vi.fn(), openRangeReader: vi.fn() };
    const writeback = {
      openWrite: vi.fn(async () => ({
        handleId: 'stage-x',
        recoveryPath: '/private/stage-x',
        size: 0,
      })),
      write: vi.fn(async (_handleId: string, _offset: number, data: Uint8Array) => ({
        bytesWritten: data.byteLength,
      })),
      // No closeWithoutFlush: an injected writeback without no-flush support.
      flush: vi.fn(),
      release: vi.fn(async () => ({})),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: ['openWrite', 'write', 'closeWrite'],
      },
      writeback: writeback as never,
    });
    try {
      await expect(
        bridge.request({
          id: 'open',
          op: 'openWrite',
          path: '/docs/new.txt',
          baseVersionId: null,
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        bridge.request({ id: 'close', op: 'closeWrite', handleId: 'stage-x' }),
      ).resolves.toMatchObject({ ok: false, errno: 'EIO' });
      // The staged handle was retired: later operations fail instead of
      // reaching the session, and nothing falls back to a flushing release.
      await expect(
        bridge.request({
          id: 'write',
          op: 'write',
          handleId: 'stage-x',
          offset: 0,
          data: Buffer.from('x').toString('base64'),
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(writeback.flush).not.toHaveBeenCalled();
      expect(writeback.release).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('passes only an explicit automatic recovery disposition through closeWrite', async () => {
    const client = { browse: vi.fn(), openRangeReader: vi.fn() };
    let opened = 0;
    const writeback = {
      openWrite: vi.fn(async () => {
        opened += 1;
        return {
          handleId: `stage-${opened}`,
          recoveryPath: `/private/stage-${opened}`,
          size: 0,
        };
      }),
      closeWithoutFlush: vi.fn(async (handleId: string) => ({
        recoveryPath: `/private/${handleId}`,
      })),
      flush: vi.fn(),
      release: vi.fn(async () => ({})),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: ['openWrite', 'write', 'closeWrite', 'ackWrite'],
      },
      writeback: writeback as never,
    });
    try {
      for (const [index, recovery] of [
        ['1', 'automatic'],
        ['2', undefined],
        ['3', 'bogus'],
      ]) {
        await expect(
          bridge.request({
            id: `open-${index}`,
            op: 'openWrite',
            path: `/docs/file-${index}.txt`,
            baseVersionId: null,
          }),
        ).resolves.toMatchObject({ ok: true });
        await expect(
          bridge.request({
            id: `close-${index}`,
            op: 'closeWrite',
            handleId: `stage-${index}`,
            ...(recovery === undefined ? {} : { recovery }),
          }),
        ).resolves.toMatchObject({ ok: true, recoveryPath: `/private/stage-${index}` });
      }
      // Anything but the explicit disposition keeps the default manual
      // quarantine, so an old or malformed request can never widen it.
      expect(writeback.closeWithoutFlush.mock.calls).toEqual([
        ['stage-1', 'automatic'],
        ['stage-2'],
        ['stage-3'],
      ]);
      expect(writeback.flush).not.toHaveBeenCalled();
      expect(writeback.release).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('retries the failed upload of a closed file and leaves open files alone', async () => {
    let failure: Error | undefined = Object.assign(new Error('offline'), { status: 503 });
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => {
        if (failure) throw failure;
        return { ...mountedVersion(VERSION, 3), path };
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: await scratch(),
      writeAcknowledgement: true,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: ['openWrite', 'write', 'flush', 'release', 'closeWrite', 'ackWrite'],
      },
      writeback,
    });
    const save = async (path: string) => {
      const opened = await bridge.request({ id: 1, op: 'openWrite', path, baseVersionId: null });
      const { handleId } = opened as { handleId: string };
      await bridge.request({
        id: 2,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('new').toString('base64'),
      });
      await bridge.request({ id: 3, op: 'ackWrite', handleId });
      return handleId;
    };
    const recover = () => bridge.request({ id: 4, op: 'recoverWriteback' });
    try {
      await expect(bridge.request({ id: 0, op: 'capabilities' })).resolves.toMatchObject({
        capabilities: { ops: expect.arrayContaining(['recoverWriteback']) },
      });
      for (const path of ['/docs/closed.txt', '/docs/changed.txt'])
        await expect(
          bridge.request({ id: 5, op: 'release', handleId: await save(path) }),
        ).resolves.toMatchObject({ ok: false });
      await save('/docs/open.txt');
      const none = { id: 4, ok: true, committed: [], pending: [], conflicts: [], more: false };
      await expect(recover()).resolves.toEqual({
        ...none,
        pending: expect.arrayContaining(['/docs/closed.txt', '/docs/changed.txt']),
      });

      failure = undefined;
      client.putStream.mockClear();
      client.putStream.mockImplementation(async (_driveId, path) => {
        if (path === '/docs/changed.txt')
          throw Object.assign(new Error('changed'), {
            status: 409,
            code: 'conflict',
            state: 'live',
          });
        return { ...mountedVersion(VERSION, 3), path };
      });
      await expect(recover()).resolves.toEqual({
        ...none,
        committed: ['/docs/closed.txt'],
        conflicts: ['/docs/changed.txt'],
      });
      expect(client.putStream.mock.calls.map(([, path]) => path).sort()).toEqual([
        '/docs/changed.txt',
        '/docs/closed.txt',
      ]);
    } finally {
      await bridge.close().catch(() => undefined);
    }
  });

  it('splits a long recovery result into replies the helper accepts', async () => {
    const paths = Array.from({ length: 100 }, (_, i) => `/docs/${i}-${'\u00e9'.repeat(900)}`);
    const recover = vi.fn(async (options?: { closedOnly?: boolean }) =>
      options?.closedOnly ? paths.map((path) => ({ path, state: 'committed' })) : [],
    );
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn() } as never,
      DRIVE,
      {
        capabilities: {
          readOnly: false,
          write: true,
          delete: false,
          writePaths: [],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: ['ackWrite'],
        },
        writeback: { recover, close: vi.fn(async () => {}) } as never,
      },
    );
    try {
      const seen: string[] = [];
      for (let more = true; more; ) {
        const reply = (await bridge.request({ id: 1, op: 'recoverWriteback' })) as {
          committed: string[];
          more: boolean;
        };
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(64 * 1024);
        expect(reply.committed.length).toBeGreaterThan(0);
        seen.push(...reply.committed);
        more = reply.more;
      }
      expect(seen).toEqual(paths);
      // Startup recovery, then one recovery for all the replies.
      expect(recover).toHaveBeenCalledTimes(2);
    } finally {
      await bridge.close();
    }
  });

  it('keeps the journal scope across API keys only inside a valid namespace', () => {
    const scope = (apiKey: string, driveId = DRIVE) =>
      new AgentDriveClient({
        apiUrl: 'http://localhost:3000',
        apiKey,
        driveKey: Buffer.alloc(32).toString('base64url'),
      }).writebackScopeId(driveId);
    const unscoped = scope('first');
    expect(scope('second')).not.toBe(unscoped);

    vi.stubEnv('AGENT_DRIVE_WRITEBACK_NAMESPACE', DRIVE);
    const scoped = scope('first');
    expect(scoped).toMatch(/^[a-f0-9]{64}$/u);
    expect(scoped).not.toBe(unscoped);
    expect(scope('second')).toBe(scoped);
    expect(scope('first', VERSION)).not.toBe(scoped);
    vi.stubEnv('AGENT_DRIVE_WRITEBACK_NAMESPACE', VERSION);
    expect(scope('first')).not.toBe(scoped);

    for (const bad of ['', '../x', 'a/b', '-a', 'a b', 'a\n', 'a'.repeat(65)]) {
      vi.stubEnv('AGENT_DRIVE_WRITEBACK_NAMESPACE', bad);
      expect(() => scope('first'), JSON.stringify(bad)).toThrow('AGENT_DRIVE_WRITEBACK_NAMESPACE');
    }
  });

  it('reports an unacknowledged flush as EINPROGRESS on the wire', async () => {
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: await scratch(),
      writeAcknowledgement: true,
    });
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: ['openWrite', 'write', 'flush', 'release', 'closeWrite', 'ackWrite'],
      },
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 'open',
        op: 'openWrite',
        path: '/docs/new.txt',
        baseVersionId: null,
      });
      expect(opened).toMatchObject({ ok: true });
      const handleId = (opened as { handleId: string }).handleId;
      // The create's reply was never acknowledged, so the writeback must
      // refuse to publish; the helper needs the real errno to tell this
      // apart from an I/O failure.
      await expect(bridge.request({ id: 'flush', op: 'flush', handleId })).resolves.toEqual(
        expect.objectContaining({ ok: false, errno: 'EINPROGRESS' }),
      );
      await expect(
        bridge.request({ id: 'close', op: 'closeWrite', handleId }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await bridge.close();
    }
  });

  describe('a staged overlay after its handle closes', () => {
    const stagedEntry = {
      path: '/docs/new.txt',
      size: 5,
      handleId: 'stage-1',
      recoveryPath: '/private/stage-1',
      state: 'dirty',
    };

    async function overlayBridge(options: {
      firstNextCursor: string | null;
      listStaged?: () => Promise<unknown[]>;
    }) {
      let live = false;
      const writeback = {
        openWrite: vi.fn(async () => {
          live = true;
          return { handleId: 'stage-1', recoveryPath: '/private/stage-1', size: 0 };
        }),
        closeWithoutFlush: vi.fn(async () => {
          live = false;
          return { recoveryPath: '/private/stage-1' };
        }),
        listStaged: vi.fn(options.listStaged ?? (async () => (live ? [stagedEntry] : []))),
        flush: vi.fn(),
        release: vi.fn(),
        recover: vi.fn(async () => []),
        close: vi.fn(async () => {}),
      };
      const client = {
        browse: vi.fn(async (_drive: string, query: { cursor?: string }) =>
          query.cursor === undefined
            ? { items: [], nextCursor: options.firstNextCursor }
            : { items: [], nextCursor: null },
        ),
        openRangeReader: vi.fn(),
      };
      const bridge = await createMountBridge(client as never, DRIVE, {
        capabilities: {
          readOnly: false,
          write: true,
          delete: false,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: ['stat', 'list', 'openWrite', 'write', 'closeWrite'],
        },
        writeback: writeback as never,
      });
      await expect(
        bridge.request({ id: 'open', op: 'openWrite', path: '/docs/new.txt', baseVersionId: null }),
      ).resolves.toMatchObject({ ok: true });
      return { bridge, writeback };
    }

    const names = (response: unknown) =>
      ((response as { entries?: { name: string }[] }).entries ?? []).map((entry) => entry.name);

    it('is not served from the metadata cache after list then close', async () => {
      const { bridge } = await overlayBridge({ firstNextCursor: null });
      try {
        expect(names(await bridge.request({ id: 'l', op: 'list', path: '/docs' }))).toEqual([
          'new.txt',
        ]);
        await expect(
          bridge.request({ id: 'c', op: 'closeWrite', handleId: 'stage-1' }),
        ).resolves.toMatchObject({ ok: true });
        await expect(
          bridge.request({ id: 's', op: 'stat', path: '/docs/new.txt' }),
        ).resolves.toMatchObject({ ok: false, errno: 'ENOENT' });
      } finally {
        await bridge.close();
      }
    });

    it('is not appended by a listing continuation that spans the close', async () => {
      const { bridge } = await overlayBridge({ firstNextCursor: 'c1' });
      try {
        expect(names(await bridge.request({ id: 'l1', op: 'list', path: '/docs' }))).toEqual([]);
        await bridge.request({ id: 'c', op: 'closeWrite', handleId: 'stage-1' });
        const last = await bridge.request({ id: 'l2', op: 'list', path: '/docs', cursor: 'c1' });
        expect(last).toMatchObject({ ok: true, nextCursor: null });
        expect(names(last)).toEqual([]);
      } finally {
        await bridge.close();
      }
    });

    it('is not left behind by an abandoned listing once the file is published', async () => {
      let staged: unknown[] = [stagedEntry];
      const { bridge } = await overlayBridge({
        firstNextCursor: 'c1',
        listStaged: async () => staged,
      });
      try {
        // The reader stops after the first page. An fsync then publishes the
        // file, which stays open, and the next listing runs to its end.
        await bridge.request({ id: 'l1', op: 'list', path: '/docs' });
        staged = [];
        await bridge.request({ id: 'l2', op: 'list', path: '/docs' });
        const last = await bridge.request({ id: 'l3', op: 'list', path: '/docs', cursor: 'c1' });
        expect(last).toMatchObject({ ok: true, nextCursor: null });
        expect(names(last)).toEqual([]);
      } finally {
        await bridge.close();
      }
    });

    it('is not cached by a page whose staged lookup was in flight during the close', async () => {
      let finishLookup!: (entries: unknown[]) => void;
      let calls = 0;
      const { bridge, writeback } = await overlayBridge({
        firstNextCursor: null,
        listStaged: () => {
          calls += 1;
          if (calls > 1) return Promise.resolve([]);
          return new Promise<unknown[]>((resolveLookup) => {
            finishLookup = resolveLookup;
          });
        },
      });
      try {
        const page = bridge.request({ id: 'l', op: 'list', path: '/docs' });
        await vi.waitFor(() => expect(writeback.listStaged).toHaveBeenCalledTimes(1));
        await expect(
          bridge.request({ id: 'c', op: 'closeWrite', handleId: 'stage-1' }),
        ).resolves.toMatchObject({ ok: true });
        // The lookup started while the handle was live and finishes after
        // the close: its stale answer must not reach the page or the cache.
        finishLookup([stagedEntry]);
        expect(names(await page)).toEqual([]);
        await expect(
          bridge.request({ id: 's', op: 'stat', path: '/docs/new.txt' }),
        ).resolves.toMatchObject({ ok: false, errno: 'ENOENT' });
      } finally {
        await bridge.close();
      }
    });

    it.each([
      {
        op: 'list',
        request: { op: 'list', path: '/docs' },
        stale: (response: unknown) => expect(names(response)).toEqual([]),
      },
      {
        op: 'stat',
        request: { op: 'stat', path: '/docs/new.txt' },
        stale: (response: unknown) =>
          expect(response).toMatchObject({ ok: false, errno: 'ENOENT' }),
      },
    ])(
      'is not revived by a delayed $op however many other handles close meanwhile',
      async ({ request, stale }) => {
        let finishLookup!: (entries: unknown[]) => void;
        let calls = 0;
        const { bridge, writeback } = await overlayBridge({
          firstNextCursor: null,
          listStaged: () => {
            calls += 1;
            if (calls === 1)
              return new Promise<unknown[]>((resolveLookup) => {
                finishLookup = resolveLookup;
              });
            return Promise.resolve([stagedEntry]);
          },
        });
        try {
          const delayed = bridge.request({ id: 'delayed', ...request });
          await vi.waitFor(() => expect(writeback.listStaged).toHaveBeenCalledTimes(1));
          await bridge.request({ id: 'c', op: 'closeWrite', handleId: 'stage-1' });
          // More closes than the earlier fixed-size retirement memory held.
          for (let index = 0; index < 1100; index += 1) {
            await expect(
              bridge.request({ id: `c${index}`, op: 'closeWrite', handleId: `other-${index}` }),
            ).resolves.toMatchObject({ ok: true });
          }
          finishLookup([stagedEntry]);
          stale(await delayed);
          // With no earlier read still running, the settled retirement is
          // forgotten: the writeback no longer reports a closed handle, so
          // a later report of the id is a live stage again.
          expect(names(await bridge.request({ id: 'l', op: 'list', path: '/docs' }))).toEqual([
            'new.txt',
          ]);
        } finally {
          await bridge.close();
        }
      },
    );
  });

  it('requires delete capability for unlink, rmdir, and replacement rename', async () => {
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(),
      unlink: vi.fn(),
      rmdir: vi.fn(),
      rename: vi.fn(),
    };
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: [],
      },
      writeback,
    });
    try {
      await expect(
        bridge.request({ id: 1, op: 'unlink', path: '/docs/a', ifVersionId: VERSION }),
      ).resolves.toMatchObject({ errno: 'EACCES' });
      await expect(
        bridge.request({ id: 2, op: 'rmdir', path: '/docs/sub' }),
      ).resolves.toMatchObject({ errno: 'EACCES' });
      await expect(
        bridge.request({
          id: 3,
          op: 'rename',
          path: '/docs/a',
          destinationPath: '/docs/b',
          ifSourceVersionId: VERSION,
          ifDestinationVersionId: 'v2',
          operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        }),
      ).resolves.toMatchObject({ errno: 'EACCES' });
      expect(client.unlink).not.toHaveBeenCalled();
      expect(client.rmdir).not.toHaveBeenCalled();
      expect(client.rename).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  describe('Finder Trash RPCs', () => {
    const FILE = '33333333-3333-4333-8333-333333333333';
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const trashCapabilities = (overrides: Record<string, unknown> = {}) => ({
      readOnly: false,
      write: true,
      delete: true,
      trash: true,
      writePaths: ['/docs'],
      maxReadBytes: 1024 * 1024,
      maxWriteBytes: 1024 * 1024,
      ops: [],
      ...overrides,
    });
    const writeback = () => ({
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    });
    const trashClient = () => ({
      browse: vi.fn(),
      openRangeReader: vi.fn(),
      listTrash: vi.fn(async (_driveId: string, _limit?: number, cursor?: string) => ({
        items: [
          {
            id: FILE,
            path: '/docs/old.txt',
            deletedAt: '2026-12-01T00:00:00.000Z',
            versionId: VERSION,
            ciphertextSize: 100,
            size: 12,
          },
          // Outside the key's write paths: it could never be put back, so it is not offered.
          {
            id: OTHER,
            path: '/private/x.txt',
            deletedAt: '2026-12-01T00:00:00.000Z',
            versionId: VERSION,
            ciphertextSize: 100,
            size: 12,
          },
          // An older server without the version id cannot be pinned, so it is skipped.
          {
            id: OTHER,
            path: '/docs/legacy.txt',
            deletedAt: '2026-12-01T00:00:00.000Z',
            versionId: null,
            ciphertextSize: null,
            size: null,
          },
        ],
        // The upstream cursor encodes the last row's path, which may be outside writePaths.
        nextCursor: cursor ? null : 'cursor-encoding-/private/x.txt',
      })),
      restoreFromTrash: vi.fn(async (_driveId: string, path: string, versionId: string) => {
        if (path === '/docs/live.txt')
          throw new AgentDriveApiError(
            'conflict',
            409,
            'The file is no longer in the trash at that version.',
          );
        return { version: { id: versionId, path } };
      }),
    });

    it('lists restorable trashed files as mount entries with their stable ids', async () => {
      const client = trashClient();
      const bridge = await createMountBridge(client as never, DRIVE, {
        capabilities: trashCapabilities() as never,
        writeback: writeback() as never,
      });
      try {
        await expect(bridge.request({ id: 1, op: 'trash' })).resolves.toEqual({
          id: 1,
          ok: true,
          entries: [
            {
              name: 'old.txt',
              path: '/docs/old.txt',
              kind: 'file',
              size: 12,
              mtimeMs: Date.parse('2026-12-01T00:00:00.000Z'),
              versionId: VERSION,
              fileId: FILE,
            },
          ],
          nextCursor: expect.any(String),
        });
        // Finder gets a short opaque token, never the upstream cursor (it can name a path).
        const first = (await bridge.request({ id: 2, op: 'trash' })) as { nextCursor: string };
        expect(first.nextCursor).not.toContain('private');
        expect(first.nextCursor.length).toBeLessThanOrEqual(64);
        await expect(
          bridge.request({ id: 3, op: 'trash', cursor: first.nextCursor }),
        ).resolves.toMatchObject({ ok: true, nextCursor: null });
        expect(client.listTrash).toHaveBeenLastCalledWith(
          DRIVE,
          undefined,
          'cursor-encoding-/private/x.txt',
        );
        // An unknown or forged token is a stale page, never forwarded upstream.
        await expect(
          bridge.request({ id: 4, op: 'trash', cursor: 'cursor-encoding-/docs/x' }),
        ).resolves.toMatchObject({ ok: false, errno: 'ESTALE' });
        expect(client.listTrash).toHaveBeenCalledTimes(3);
      } finally {
        await bridge.close();
      }
    });

    it('restores a trashed file pinned to its version', async () => {
      const client = trashClient();
      const bridge = await createMountBridge(client as never, DRIVE, {
        capabilities: trashCapabilities() as never,
        writeback: writeback() as never,
      });
      try {
        await expect(
          bridge.request({ id: 1, op: 'restore', path: '/docs/old.txt', versionId: VERSION }),
        ).resolves.toEqual({
          id: 1,
          ok: true,
          entry: { path: '/docs/old.txt', versionId: VERSION },
        });
        expect(client.restoreFromTrash).toHaveBeenCalledWith(DRIVE, '/docs/old.txt', VERSION);
        // A file restored (or edited) elsewhere is a conflict, not a rollback.
        await expect(
          bridge.request({ id: 2, op: 'restore', path: '/docs/live.txt', versionId: VERSION }),
        ).resolves.toMatchObject({ ok: false, errno: 'ESTALE' });
      } finally {
        await bridge.close();
      }
    });

    it('fails closed without the trash capability, write access or a pinned version', async () => {
      const client = trashClient();
      const noTrash = await createMountBridge(client as never, DRIVE, {
        capabilities: trashCapabilities({ trash: false }) as never,
        writeback: writeback() as never,
      });
      const readOnly = await createMountBridge(client as never, DRIVE, {
        capabilities: trashCapabilities({ readOnly: true, write: false, delete: false }) as never,
      });
      const scoped = await createMountBridge(client as never, DRIVE, {
        capabilities: trashCapabilities() as never,
        writeback: writeback() as never,
      });
      try {
        await expect(noTrash.request({ id: 1, op: 'trash' })).resolves.toMatchObject({
          ok: false,
          errno: 'EACCES',
        });
        await expect(
          noTrash.request({ id: 2, op: 'restore', path: '/docs/old.txt', versionId: VERSION }),
        ).resolves.toMatchObject({ ok: false, errno: 'EACCES' });
        await expect(
          readOnly.request({ id: 3, op: 'restore', path: '/docs/old.txt', versionId: VERSION }),
        ).resolves.toMatchObject({ ok: false, errno: 'EROFS' });
        await expect(
          scoped.request({ id: 4, op: 'restore', path: '/private/x.txt', versionId: VERSION }),
        ).resolves.toMatchObject({ ok: false, errno: 'EACCES' });
        await expect(
          scoped.request({ id: 5, op: 'restore', path: '/docs/old.txt' }),
        ).resolves.toMatchObject({ ok: false, errno: 'EINVAL' });
        await expect(
          scoped.request({ id: 6, op: 'restore', path: '/docs/old.txt', versionId: 'not-a-uuid' }),
        ).resolves.toMatchObject({ ok: false, errno: 'EINVAL' });
        expect(client.listTrash).not.toHaveBeenCalled();
        expect(client.restoreFromTrash).not.toHaveBeenCalled();
      } finally {
        await noTrash.close();
        await readOnly.close();
        await scoped.close();
      }
    });
  });

  it('forwards the canonical mkdir, rmdir, unlink, and no-replace rename RPCs', async () => {
    const sourceVersion = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const mutations = {
      mkdir: vi.fn(async (_driveId: string, path: string) => ({
        path,
        directory_id: 'directory-1',
        created_at: '2026-11-26T00:00:00.000Z',
      })),
      rmdir: vi.fn(async (_driveId: string, path: string) => ({ path })),
      unlink: vi.fn(async (_driveId: string, path: string, ifVersionId: string) => ({
        id: 'file-1',
        path,
        deleted_at: '2026-11-26T00:00:00.000Z',
        ifVersionId,
      })),
      rename: vi.fn(
        async (
          _driveId: string,
          _path: string,
          destinationPath: string,
          options: {
            ifSourceVersionId: string;
            ifDestinationVersionId: string | null;
            operationId: string;
          },
        ) => ({ id: 'file-2', path: destinationPath, versionId: options.ifSourceVersionId }),
      ),
    };
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn(), ...mutations },
      DRIVE,
      {
        capabilities: {
          readOnly: false,
          write: true,
          delete: true,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: [],
        },
        writeback,
      },
    );
    try {
      await expect(
        bridge.request({ id: 1, op: 'mkdir', path: '/docs/new-folder' }),
      ).resolves.toEqual({
        id: 1,
        ok: true,
        entry: {
          path: '/docs/new-folder',
          directory_id: 'directory-1',
          created_at: '2026-11-26T00:00:00.000Z',
        },
      });
      await expect(
        bridge.request({ id: 2, op: 'rmdir', path: '/docs/old-folder' }),
      ).resolves.toEqual({
        id: 2,
        ok: true,
        entry: { path: '/docs/old-folder' },
      });
      await expect(
        bridge.request({ id: 3, op: 'unlink', path: '/docs/old.txt', ifVersionId: sourceVersion }),
      ).resolves.toMatchObject({
        id: 3,
        ok: true,
        entry: { path: '/docs/old.txt', ifVersionId: sourceVersion },
      });
      await expect(
        bridge.request({
          id: 4,
          op: 'rename',
          path: '/docs/source.txt',
          destinationPath: '/docs/target.txt',
          ifSourceVersionId: sourceVersion,
          ifDestinationVersionId: null,
          operationId,
        }),
      ).resolves.toEqual({
        id: 4,
        ok: true,
        entry: { id: 'file-2', path: '/docs/target.txt', versionId: sourceVersion },
      });
      expect(mutations.mkdir).toHaveBeenCalledWith(DRIVE, '/docs/new-folder');
      expect(mutations.rmdir).toHaveBeenCalledWith(DRIVE, '/docs/old-folder');
      expect(mutations.unlink).toHaveBeenCalledWith(DRIVE, '/docs/old.txt', sourceVersion);
      expect(mutations.rename).toHaveBeenCalledWith(DRIVE, '/docs/source.txt', '/docs/target.txt', {
        ifSourceVersionId: sourceVersion,
        ifDestinationVersionId: null,
        operationId,
      });
    } finally {
      await bridge.close();
    }
  });

  it('does not flush a newer staged edit for an unlink pinned to an older version', async () => {
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      release: vi.fn(),
      listStaged: vi.fn(async () => [
        {
          path: '/docs/file.txt',
          size: 12,
          handleId: 'newer-edit',
          recoveryPath: '/private/newer-edit',
          state: 'dirty',
        },
      ]),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const unlink = vi.fn();
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn(), unlink },
      DRIVE,
      {
        capabilities: {
          readOnly: false,
          write: true,
          delete: true,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: [],
        },
        writeback,
      },
    );

    try {
      await expect(
        bridge.request({ id: 1, op: 'unlink', path: '/docs/file.txt', ifVersionId: VERSION }),
      ).resolves.toMatchObject({ id: 1, ok: false, errno: 'ESTALE' });
      expect(writeback.flush).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('rejects rename while the source has an active staged writer', async () => {
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(async () => ({
        handleId: 'active-writer',
        recoveryPath: '/private/stage',
        size: 0,
      })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/temp.txt' })),
      release: vi.fn(async () => ({})),
      listStaged: vi.fn(async () => [
        {
          path: '/docs/temp.txt',
          size: 0,
          handleId: 'active-writer',
          recoveryPath: '/private/stage',
          state: 'dirty',
        },
      ]),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const rename = vi.fn();
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn(), rename },
      DRIVE,
      {
        capabilities: {
          readOnly: false,
          write: true,
          delete: false,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: [],
        },
        writeback,
      },
    );

    try {
      await bridge.request({ id: 1, op: 'openWrite', path: '/docs/temp.txt', baseVersionId: null });
      await expect(
        bridge.request({
          id: 2,
          op: 'rename',
          path: '/docs/temp.txt',
          destinationPath: '/docs/final.txt',
          ifSourceVersionId: 'staged:active-writer',
          ifDestinationVersionId: null,
          operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      ).resolves.toMatchObject({ id: 2, ok: false, errno: 'EBUSY' });
      expect(writeback.flush).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('does not execute a destructive RPC that was canceled while waiting in the queue', async () => {
    let finishMkdir!: () => void;
    const mkdir = vi.fn(
      () =>
        new Promise<void>((resolveMkdir) => {
          finishMkdir = resolveMkdir;
        }),
    );
    const unlink = vi.fn(async () => ({ id: 'file', path: '/docs/file.txt' }));
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn(), mkdir, unlink },
      DRIVE,
      {
        capabilities: {
          readOnly: false,
          write: true,
          delete: true,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: [],
        },
        writeback,
      },
    );
    const controller = new AbortController();

    try {
      const first = bridge.request({ id: 1, op: 'mkdir', path: '/docs/first' });
      await vi.waitFor(() => expect(mkdir).toHaveBeenCalledTimes(1));
      const queued = bridge.request(
        { id: 2, op: 'unlink', path: '/docs/file.txt', ifVersionId: VERSION },
        controller.signal,
      );
      controller.abort();
      await expect(queued).resolves.toMatchObject({
        id: 2,
        ok: false,
        errno: 'EIO',
        mutationOutcome: 'notSubmitted',
      });
      expect(unlink).not.toHaveBeenCalled();
      finishMkdir();
      await first;
    } finally {
      await bridge.close();
    }
  });

  it('marks a canceled in-flight mutation as having an unknown outcome', async () => {
    let failUnlink!: (error: Error) => void;
    const unlink = vi.fn(
      () =>
        new Promise<never>((_resolveUnlink, rejectUnlink) => {
          failUnlink = rejectUnlink;
        }),
    );
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge(
      { browse: vi.fn(), openRangeReader: vi.fn(), unlink },
      DRIVE,
      {
        capabilities: {
          readOnly: false,
          write: true,
          delete: true,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: [],
        },
        writeback,
      },
    );
    const controller = new AbortController();

    try {
      const request = bridge.request(
        { id: 1, op: 'unlink', path: '/docs/file.txt', ifVersionId: VERSION },
        controller.signal,
      );
      await vi.waitFor(() => expect(unlink).toHaveBeenCalledTimes(1));
      controller.abort();
      failUnlink(new Error('synthetic lost mutation response'));
      await expect(request).resolves.toMatchObject({
        id: 1,
        ok: false,
        errno: 'EIO',
        mutationOutcome: 'unknown',
      });
    } finally {
      await bridge.close();
    }
  });

  it('returns metadata for the requested historical version from pinned stat', async () => {
    const getVersionMetadata = vi.fn(async () => ({
      ...mountedVersion(VERSION, 7),
      path: '/docs/file.txt',
    }));
    const bridge = await createMountBridge(
      {
        browse: vi.fn().mockResolvedValue({
          items: [
            entry('/docs/file.txt', encryptedSize(100), '33333333-3333-4333-8333-333333333333'),
          ],
          nextCursor: null,
        }),
        getVersionMetadata,
        openRangeReader: vi.fn(),
      },
      DRIVE,
    );

    try {
      await expect(
        bridge.request({ id: 1, op: 'stat', path: '/docs/file.txt', versionId: VERSION }),
      ).resolves.toMatchObject({
        id: 1,
        ok: true,
        entry: { name: 'file.txt', kind: 'file', size: 7, versionId: VERSION },
      });
      expect(getVersionMetadata).toHaveBeenCalledWith(DRIVE, '/docs/file.txt', {
        versionId: VERSION,
        signal: expect.any(AbortSignal),
      });
    } finally {
      await bridge.close();
    }
  });

  it('flushes a saved temporary file before guarded replacement rename and preserves conflicts', async () => {
    let released = false;
    let destination = 'original destination bytes';
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(async () => ({
        handleId: 'temp-handle',
        recoveryPath: '/private/temp',
        size: 0,
      })),
      write: vi.fn(async (_handleId: string, _offset: number, data: Uint8Array) => ({
        bytesWritten: data.byteLength,
      })),
      truncate: vi.fn(async (_handleId: string, size: number) => ({ size })),
      readStaged: vi.fn(async () => ({ data: new Uint8Array(), eof: true })),
      flush: vi.fn(async () => ({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        path: '/docs/.temp123',
      })),
      release: vi.fn(async () => {
        released = true;
        return {};
      }),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const rename = vi.fn(
      async (
        _drive: string,
        _source: string,
        _destination: string,
        options: { ifSourceVersionId: string; ifDestinationVersionId: string | null },
      ) => {
        expect(options.ifSourceVersionId).toBe('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        expect(options.ifDestinationVersionId).toBe('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
        throw new AgentDriveApiError('conflict', 409, 'The destination changed.');
      },
    );
    const client = { browse: vi.fn(), openRangeReader: vi.fn(), rename };
    const bridge = await createMountBridge(client, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: true,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: [],
      },
      writeback,
    });
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'openWrite',
          path: '/docs/.temp123',
          baseVersionId: null,
          truncateOnOpen: true,
        }),
      ).resolves.toMatchObject({ ok: true, handleId: 'temp-handle' });
      await bridge.request({
        id: 2,
        op: 'write',
        handleId: 'temp-handle',
        offset: 0,
        data: Buffer.from('new file bytes').toString('base64'),
      });
      await expect(
        bridge.request({ id: 3, op: 'release', handleId: 'temp-handle' }),
      ).resolves.toMatchObject({ ok: true });
      expect(released).toBe(true);
      await expect(
        bridge.request({
          id: 4,
          op: 'rename',
          path: '/docs/.temp123',
          destinationPath: '/docs/document.txt',
          ifSourceVersionId: 'staged:temp-handle',
          ifDestinationVersionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      ).resolves.toMatchObject({ id: 4, ok: false, errno: 'ESTALE' });
      expect(rename).toHaveBeenCalledTimes(1);
      expect(writeback.flush).toHaveBeenCalledTimes(1);
      expect(destination).toBe('original destination bytes');
    } finally {
      destination = 'original destination bytes';
      await bridge.close();
    }
  });

  it('returns conflict version and durable recovery path after a failed flush', async () => {
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(async () => ({
        handleId: 'conflict-handle',
        recoveryPath: '/private/recovery.bin',
        size: 1,
      })),
      write: vi.fn(async () => ({ bytesWritten: 0 })),
      truncate: vi.fn(async (_handleId: string, size: number) => ({ size })),
      readStaged: vi.fn(async () => ({ data: new Uint8Array([1]), eof: true })),
      flush: vi.fn(async () => {
        throw Object.assign(new Error('stale'), {
          code: 'ESTALE',
          recoveryPath: '/private/recovery.bin',
          currentVersionId: 'remote-v2',
        });
      }),
      release: vi.fn(async () => ({ recoveryPath: '/private/recovery.bin' })),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge({ browse: vi.fn(), openRangeReader: vi.fn() }, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: [],
      },
      writeback,
    });
    try {
      await bridge.request({
        id: 'open',
        op: 'openWrite',
        path: '/docs/file',
        baseVersionId: null,
      });
      await expect(
        bridge.request({ id: 'flush', op: 'flush', handleId: 'conflict-handle' }),
      ).resolves.toEqual({
        id: 'flush',
        ok: false,
        errno: 'ESTALE',
        recoveryPath: '/private/recovery.bin',
        currentVersionId: 'remote-v2',
      });
    } finally {
      await bridge.close();
    }
  });

  it('maps structured billing and storage limits to quota errors while keeping recovery paths', async () => {
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(async () => ({
        handleId: 'limit-handle',
        recoveryPath: '/private/recovery.bin',
        size: 1,
      })),
      write: vi.fn(async () => ({ bytesWritten: 0 })),
      truncate: vi.fn(async (_handleId: string, size: number) => ({ size })),
      readStaged: vi.fn(async () => ({ data: new Uint8Array([1]), eof: true })),
      flush: vi.fn(),
      release: vi.fn(async () => ({ recoveryPath: '/private/recovery.bin' })),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const bridge = await createMountBridge({ browse: vi.fn(), openRangeReader: vi.fn() }, DRIVE, {
      capabilities: {
        readOnly: false,
        write: true,
        delete: false,
        writePaths: ['/docs'],
        maxReadBytes: 1024 * 1024,
        maxWriteBytes: 1024 * 1024,
        ops: [],
      },
      writeback,
    });
    try {
      await bridge.request({
        id: 'open',
        op: 'openWrite',
        path: '/docs/file',
        baseVersionId: null,
      });

      const failures = [
        { error: new AgentDriveApiError('payment_required', 402, 'spend cap'), errno: 'EDQUOT' },
        { error: new AgentDriveApiError('quota_exceeded', 413, 'drive quota'), errno: 'ENOSPC' },
        { error: new AgentDriveApiError('unauthorized', 401, 'unauthorized'), errno: 'EACCES' },
        { error: new AgentDriveApiError('permission_denied', 403, 'denied'), errno: 'EACCES' },
        { error: new AgentDriveApiError('conflict', 409, 'changed'), errno: 'ESTALE' },
        { error: new AgentDriveApiError('internal_error', 500, 'temporary failure'), errno: 'EIO' },
        { error: Object.assign(new Error('file too large'), { code: 'EFBIG' }), errno: 'EFBIG' },
      ];

      for (const [index, failure] of failures.entries()) {
        writeback.flush.mockRejectedValueOnce(
          Object.assign(failure.error, { recoveryPath: '/private/recovery.bin' }),
        );
        await expect(
          bridge.request({ id: `flush-${index}`, op: 'flush', handleId: 'limit-handle' }),
        ).resolves.toEqual({
          id: `flush-${index}`,
          ok: false,
          errno: failure.errno,
          recoveryPath: '/private/recovery.bin',
        });
      }
    } finally {
      await bridge.close();
    }
  });

  it('closes the active reader before replacing it with another pinned file', async () => {
    const firstReader = {
      plaintextBytes: 1,
      version: mountedVersion(VERSION, 1),
      read: vi.fn(async () => new Uint8Array([1])),
      close: vi.fn(async () => {}),
    };
    const secondVersion = '44444444-4444-4444-8444-444444444444';
    const secondReader = {
      plaintextBytes: 1,
      version: mountedVersion(secondVersion, 1),
      read: vi.fn(async () => new Uint8Array([2])),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi
        .fn()
        .mockResolvedValueOnce(firstReader)
        .mockResolvedValueOnce(secondReader),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await bridge.request({
        id: 1,
        op: 'read',
        path: '/first',
        versionId: VERSION,
        offset: 0,
        size: 1,
      });
      await bridge.request({
        id: 2,
        op: 'read',
        path: '/second',
        versionId: secondVersion,
        offset: 0,
        size: 1,
      });
      expect(firstReader.close).toHaveBeenCalledTimes(1);
      expect(secondReader.close).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
    expect(secondReader.close).toHaveBeenCalledTimes(1);
  });

  it('rejects a reader for another version and maps missing pinned versions', async () => {
    const wrongReader = {
      plaintextBytes: 1,
      version: mountedVersion('55555555-5555-4555-8555-555555555555', 1),
      read: vi.fn(async () => new Uint8Array([9])),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi
        .fn()
        .mockResolvedValueOnce(wrongReader)
        .mockRejectedValueOnce(new AgentDriveApiError('file_not_found', 404, 'missing')),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'read',
          path: '/file',
          versionId: VERSION,
          offset: 0,
          size: 1,
        }),
      ).resolves.toEqual({ id: 1, ok: false, errno: 'ESTALE' });
      expect(wrongReader.close).toHaveBeenCalledTimes(1);
      expect(wrongReader.read).not.toHaveBeenCalled();
      await expect(
        bridge.request({
          id: 2,
          op: 'read',
          path: '/missing',
          versionId: VERSION,
          offset: 0,
          size: 1,
        }),
      ).resolves.toEqual({ id: 2, ok: false, errno: 'ENOENT' });
    } finally {
      await bridge.close();
    }
  });

  it('passes abort through to the pinned reader and waits for an active read to cancel', async () => {
    const controller = new AbortController();
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => (markReadStarted = resolve));
    let readerSignal: AbortSignal | undefined;
    const reader = {
      plaintextBytes: 8,
      version: mountedVersion(VERSION, 8),
      read: vi.fn(
        () =>
          new Promise<Uint8Array>((_resolve, reject) => {
            markReadStarted();
            readerSignal?.addEventListener('abort', () => reject(readerSignal?.reason), {
              once: true,
            });
          }),
      ),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(
        async (
          _drive: string,
          _path: string,
          _version: string,
          options?: { signal?: AbortSignal },
        ) => {
          readerSignal = options?.signal;
          return reader;
        },
      ),
    };
    const bridge = await createMountBridge(client, DRIVE, { signal: controller.signal });
    const pending = bridge.request({
      id: 1,
      op: 'read',
      path: '/file',
      versionId: VERSION,
      offset: 0,
      size: 1,
    });
    await readStarted;
    controller.abort(new Error('synthetic interruption'));
    await expect(pending).resolves.toEqual({ id: 1, ok: false, errno: 'EIO' });
    await bridge.close();
    expect(readerSignal).toBeInstanceOf(AbortSignal);
    expect(readerSignal?.aborted).toBe(true);
    expect(reader.close).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight range read when the bridge closes', async () => {
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => (readStarted = resolve));
    let readerSignal: AbortSignal | undefined;
    const reader = {
      plaintextBytes: 1,
      version: mountedVersion(VERSION, 1),
      read: vi.fn(
        () =>
          new Promise<Uint8Array>((_resolve, reject) => {
            readStarted();
            readerSignal?.addEventListener('abort', () => reject(readerSignal?.reason), {
              once: true,
            });
          }),
      ),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(
        async (
          _drive: string,
          _path: string,
          _version: string,
          options?: { signal?: AbortSignal },
        ) => {
          readerSignal = options?.signal;
          return reader;
        },
      ),
    };
    const bridge = await createMountBridge(client, DRIVE);
    const pending = bridge.request({
      id: 1,
      op: 'read',
      path: '/file',
      versionId: VERSION,
      offset: 0,
      size: 1,
    });
    await started;
    await bridge.close();
    await expect(pending).resolves.toEqual({ id: 1, ok: false, errno: 'EIO' });
    expect(readerSignal?.aborted).toBe(true);
    expect(reader.close).toHaveBeenCalledTimes(1);
  });

  it('stats through partial pages and preserves numeric native request IDs', async () => {
    const target = entry('/target.txt', encryptedSize(2));
    const client = {
      browse: vi
        .fn()
        .mockResolvedValueOnce({ items: [], nextCursor: 'page-2' })
        .mockResolvedValueOnce({ items: [target], nextCursor: null }),
      openRangeReader: vi.fn(),
    };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(bridge.request({ id: 41, op: 'stat', path: '/target.txt' })).resolves.toEqual({
        id: 41,
        ok: true,
        entry: {
          name: 'target.txt',
          kind: 'file',
          size: 2,
          mtimeMs: Date.parse(target.createdAt),
          versionId: VERSION,
          fileId: '33333333-3333-4333-8333-333333333333',
        },
      });
      expect(client.browse).toHaveBeenNthCalledWith(1, DRIVE, { folder: '/' });
      expect(client.browse).toHaveBeenNthCalledWith(2, DRIVE, {
        folder: '/',
        cursor: 'page-2',
      });
    } finally {
      await bridge.close();
    }
  });

  it('rejects unsafe paths, invalid ranges, and stale versions without reading', async () => {
    const client = { browse: vi.fn(), openRangeReader: vi.fn() };
    const bridge = await createMountBridge(client, DRIVE);
    try {
      await expect(
        bridge.request({ id: 'x', op: 'list', path: '/../secret' }),
      ).resolves.toMatchObject({
        id: 'x',
        ok: false,
        errno: 'EINVAL',
      });
      await expect(
        bridge.request({
          id: 'y',
          op: 'read',
          path: '/file',
          versionId: VERSION,
          offset: -1,
          size: 1,
        }),
      ).resolves.toMatchObject({ id: 'y', ok: false, errno: 'EINVAL' });
      await expect(
        bridge.request({
          id: 'z',
          op: 'read',
          path: '/file',
          versionId: VERSION,
          offset: 0,
          size: 1024 * 1024 + 1,
        }),
      ).resolves.toMatchObject({ id: 'z', ok: false, errno: 'EINVAL' });
      expect(client.openRangeReader).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('runs only the configured absolute helper and removes Agent Drive credentials from its env', async () => {
    const root = await scratch();
    const helper = join(root, 'mount-helper');
    await writeFile(
      helper,
      `#!/usr/bin/env node
const fs = require('node:fs');
if ((fs.statSync(process.argv[2]).mode & 0o777) !== 0o700) process.exit(92);
if (process.env.AGENT_DRIVE_API_KEY) process.exit(90);
process.stdout.write(JSON.stringify({ id: 8, op: 'list', path: '/' }) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.includes('\\n')) {
    const response = JSON.parse(input.slice(0, input.indexOf('\\n')));
    if (response.id !== 8 || response.ok !== true || response.entries.length !== 0) process.exit(91);
    process.exit(0);
  }
});
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    vi.stubEnv('AGENT_DRIVE_API_KEY', 'synthetic-secret');
    const client = {
      browse: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      openRangeReader: vi.fn(),
    };
    await expect(
      runLinuxMount(client, DRIVE, join(root, 'mountpoint'), { helperPath: helper }),
    ).resolves.toBeUndefined();
    expect(client.browse).toHaveBeenCalledWith(DRIVE, { folder: '/' });
    await expect(stat(join(root, 'mountpoint'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('gives the helper access flags only when they are set', async () => {
    const root = await scratch();
    const helper = join(root, 'argv-helper');
    const seen = join(root, 'argv.json');
    await writeFile(
      helper,
      `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(3)));
`,
      { mode: 0o700 },
    );
    const client = { browse: vi.fn(), openRangeReader: vi.fn() };
    const argv = async (options: Parameters<typeof runLinuxMount>[3]) => {
      await runLinuxMount(client, DRIVE, join(root, 'mountpoint'), {
        helperPath: helper,
        ...options,
      });
      return JSON.parse(await readFile(seen, 'utf8')) as string[];
    };
    expect(await argv({})).toEqual([]);
    const socket = '/run/a/status.sock';
    expect(await argv({ allowOther: true, uid: 1000, gid: 0, statusSocket: socket })).toEqual([
      ...['--allow-other', '--uid', '1000', '--gid', '0', '--status-socket', socket],
    ]);
  });

  it('round-trips maximum read and write payloads over Linux NDJSON pipes', async () => {
    const root = await scratch();
    const helper = join(root, 'large-payload-helper');
    await writeFile(
      helper,
      `#!/usr/bin/env node
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin });
const responses = input[Symbol.asyncIterator]();
async function request(value) {
  process.stdout.write(JSON.stringify(value) + '\\n');
  const line = await responses.next();
  if (line.done) process.exit(70);
  return JSON.parse(line.value);
}
(async () => {
  if (process.argv[3] !== '--read-write') process.exit(71);
  const negotiated = await request({ id: 0, op: 'capabilities', revision: 2 });
  if (!negotiated.ok) process.exit(76);
  const opened = await request({ id: 1, op: 'openWrite', path: '/docs/file.bin', baseVersionId: null });
  if (!opened.ok || opened.handleId !== 'large-handle') process.exit(72);
  const write = await request({ id: 2, op: 'write', handleId: 'large-handle', offset: 0, data: Buffer.alloc(1048576, 165).toString('base64') });
  if (!write.ok || write.bytesWritten !== 1048576) process.exit(73);
  const read = await request({ id: 3, op: 'read', path: '/docs/file.bin', versionId: 'v1', offset: 0, size: 1048576 });
  if (!read.ok || Buffer.from(read.data, 'base64').length !== 1048576 || !Buffer.from(read.data, 'base64').equals(Buffer.alloc(1048576, 165))) process.exit(74);
  process.exit(0);
})().catch(() => process.exit(75));
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const expected = Buffer.alloc(1024 * 1024, 0xa5);
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(async () => ({
        handleId: 'large-handle',
        recoveryPath: '/private/stage',
        size: 0,
      })),
      write: vi.fn(async (_id: string, _offset: number, bytes: Uint8Array) => ({
        bytesWritten: bytes.byteLength,
      })),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(async () => ({
        version: mountedVersion('v1', expected.byteLength),
        plaintextBytes: expected.byteLength,
        read: vi.fn(async (offset: number, size: number) =>
          expected.subarray(offset, offset + size),
        ),
        close: vi.fn(async () => {}),
      })),
    };
    await expect(
      runLinuxMount(client, DRIVE, join(root, 'mountpoint'), {
        helperPath: helper,
        readWrite: true,
        writeback,
        capabilities: {
          readOnly: false,
          write: true,
          delete: false,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: ['read', 'openWrite', 'write'],
        },
      }),
    ).resolves.toBeUndefined();
    expect(writeback.write).toHaveBeenCalledTimes(1);
    expect(writeback.write.mock.calls[0]?.[2]).toHaveLength(1024 * 1024);
  });

  describe('helper revision negotiation', () => {
    // A live-workspace backend: writable, without write acknowledgement.
    const LIVE_OPS = ['stat', 'list', 'read', 'openWrite', 'write', 'truncate', 'flush', 'release'];
    const OPEN = { op: 'openWrite', path: '/docs/file.txt', baseVersionId: null };

    /**
     * A helper configured through AGENT_DRIVE_MOUNT_HELPER that sends each
     * request after the previous reply, stops after a refused capabilities
     * reply unless told to continue, and records every reply as soon as it
     * arrives.
     */
    async function configuredHelper(requests: object[], { stopOnRefusal = true } = {}) {
      const root = await scratch();
      const helper = join(root, 'scripted-helper');
      const replies = join(root, 'replies.json');
      await writeFile(
        helper,
        `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const lines = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const requests = JSON.parse(${JSON.stringify(JSON.stringify(requests))});
const replies = [];
(async () => {
  for (const request of requests) {
    process.stdout.write(JSON.stringify(request) + '\\n');
    const line = await lines.next();
    if (line.done) break;
    const reply = JSON.parse(line.value);
    replies.push(reply);
    fs.writeFileSync(${JSON.stringify(replies)}, JSON.stringify(replies));
    if (${stopOnRefusal} && request.op === 'capabilities' && !reply.ok) process.exit(1);
  }
  fs.writeFileSync(${JSON.stringify(replies)}, JSON.stringify(replies));
  process.exit(0);
})().catch(() => process.exit(75));
`,
        { mode: 0o700 },
      );
      await chmod(helper, 0o700);
      vi.stubEnv('AGENT_DRIVE_MOUNT_HELPER', helper);
      return {
        mountPoint: join(root, 'mountpoint'),
        replies: async () => JSON.parse(await readFile(replies, 'utf8')) as unknown[],
        repliesSoFar: async () => {
          try {
            return JSON.parse(await readFile(replies, 'utf8')) as unknown[];
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
          }
        },
      };
    }

    /** A writeback whose recovery and openWrite record when they ran. */
    function recordingWriteback(recover: () => Promise<unknown[]>) {
      const events: string[] = [];
      return {
        events,
        writeback: {
          closeWithoutFlush: vi.fn(async () => ({})),
          openWrite: vi.fn(async () => {
            events.push('openWrite');
            return { handleId: 'recovered-handle', recoveryPath: '/private/stage', size: 0 };
          }),
          write: vi.fn(),
          truncate: vi.fn(),
          readStaged: vi.fn(),
          flush: vi.fn(),
          release: vi.fn(),
          listStaged: vi.fn(async () => []),
          recover: vi.fn(recover),
          close: vi.fn(async () => {}),
        },
      };
    }

    const WRITABLE = {
      readOnly: false,
      write: true,
      delete: false,
      writePaths: ['/docs'],
      maxReadBytes: 1024 * 1024,
      maxWriteBytes: 1024 * 1024,
      ops: [
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'truncate',
        'flush',
        'release',
        'ackWrite',
      ],
    };
    const browsingClient = () => ({
      browse: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      openRangeReader: vi.fn(),
    });

    it('recovers once, after an accepted handshake and before its capabilities reply', async () => {
      const { mountPoint, replies, repliesSoFar } = await configuredHelper([
        { id: 1, op: 'list', path: '/docs' },
        { id: 2, op: 'capabilities', revision: 2 },
        { id: 3, op: 'capabilities', revision: 2 },
        { id: 4, ...OPEN },
      ]);
      const { events, writeback } = recordingWriteback(async () => {
        events.push(`recover after ${(await repliesSoFar()).length} replies`);
        return [];
      });
      await expect(
        runLinuxMount(browsingClient(), DRIVE, mountPoint, {
          readWrite: true,
          writeback,
          capabilities: WRITABLE,
        }),
      ).resolves.toBeUndefined();
      // Only the pre-handshake listing had been answered when recovery ran,
      // and the repeated capabilities probe did not run it again.
      expect(events).toEqual(['recover after 1 replies', 'openWrite']);
      expect(writeback.recover).toHaveBeenCalledTimes(1);
      expect(await replies()).toMatchObject([
        { id: 1, ok: true },
        { id: 2, ok: true },
        { id: 3, ok: true },
        { id: 4, ok: true, handleId: 'recovered-handle' },
      ]);
    });

    it.each([
      {
        name: 'sends no revision',
        requests: [
          { id: 1, op: 'capabilities' },
          { id: 2, ...OPEN },
        ],
        refused: true,
      },
      { name: 'skips the handshake', requests: [{ id: 1, ...OPEN }], refused: false },
      { name: 'exits before its handshake', requests: [], refused: false },
    ])(
      'does not run startup recovery when a writable helper $name',
      async ({ requests, refused }) => {
        const { mountPoint } = await configuredHelper(requests);
        const { writeback } = recordingWriteback(async () => []);
        const mounting = runLinuxMount(browsingClient(), DRIVE, mountPoint, {
          readWrite: true,
          writeback,
          capabilities: WRITABLE,
        });
        if (refused) await expect(mounting).rejects.toThrow('older than this CLI');
        else await expect(mounting).resolves.toBeUndefined();
        expect(writeback.recover).not.toHaveBeenCalled();
        expect(writeback.openWrite).not.toHaveBeenCalled();
        expect(writeback.close).toHaveBeenCalledTimes(1);
      },
    );

    it('fails a writable mount without a capabilities reply when startup recovery fails', async () => {
      const { mountPoint } = await configuredHelper([
        { id: 1, op: 'capabilities', revision: 2 },
        { id: 2, ...OPEN },
      ]);
      const { writeback } = recordingWriteback(async () => {
        throw new Error('synthetic recovery failure');
      });
      await expect(
        runLinuxMount(browsingClient(), DRIVE, mountPoint, {
          readWrite: true,
          writeback,
          capabilities: WRITABLE,
        }),
      ).rejects.toThrow('synthetic recovery failure');
      expect(writeback.recover).toHaveBeenCalledTimes(1);
      expect(writeback.openWrite).not.toHaveBeenCalled();
      expect(writeback.close).toHaveBeenCalledTimes(1);
    });

    it.each([
      { name: 'no id', request: { op: 'capabilities', revision: 2 } },
      { name: 'an empty id', request: { id: '', op: 'capabilities', revision: 2 } },
      { name: 'a negative id', request: { id: -1, op: 'capabilities', revision: 2 } },
      { name: 'a fractional id', request: { id: 1.5, op: 'capabilities', revision: 2 } },
      { name: 'its op in a list', request: { id: 1, op: ['capabilities'], revision: 2 } },
    ])(
      'does not recover or forward writes after a capabilities request with $name',
      async ({ request }) => {
        const { mountPoint, replies } = await configuredHelper([request, { id: 2, ...OPEN }], {
          stopOnRefusal: false,
        });
        const { writeback } = recordingWriteback(async () => []);
        await expect(
          runLinuxMount(browsingClient(), DRIVE, mountPoint, {
            readWrite: true,
            writeback,
            capabilities: WRITABLE,
          }),
        ).resolves.toBeUndefined();
        expect(writeback.recover).not.toHaveBeenCalled();
        expect(writeback.openWrite).not.toHaveBeenCalled();
        expect(writeback.close).toHaveBeenCalledTimes(1);
        expect(await replies()).toEqual([
          expect.objectContaining({ ok: false }),
          { id: 2, ok: false, errno: 'EPROTO' },
        ]);
      },
    );

    function recordingBackend(ops: string[]) {
      const request = vi.fn(async (input: unknown): Promise<MountResponse> => {
        const { id, op } = input as { id: number; op: string };
        if (op === 'capabilities')
          return {
            id,
            ok: true,
            capabilities: {
              readOnly: false,
              write: true,
              delete: true,
              writePaths: ['/'],
              maxReadBytes: 1024 * 1024,
              maxWriteBytes: 1024 * 1024,
              ops,
            },
          } as MountResponse;
        if (op === 'openWrite')
          return { id, ok: true, handleId: 'live-handle', size: 0 } as MountResponse;
        return { id, ok: true, entries: [], nextCursor: null } as MountResponse;
      });
      return {
        request,
        ops: () => request.mock.calls.map(([input]) => (input as { op: string }).op),
      };
    }

    it.each([
      { name: 'no revision', revision: undefined, ops: LIVE_OPS },
      {
        name: 'no revision on an acknowledged backend',
        revision: undefined,
        ops: [...LIVE_OPS, 'ackWrite'],
      },
      { name: 'revision 1', revision: 1, ops: LIVE_OPS },
      { name: 'a string revision', revision: '2', ops: LIVE_OPS },
      { name: 'a fractional revision', revision: 2.5, ops: LIVE_OPS },
      { name: 'a null revision', revision: null, ops: LIVE_OPS },
    ])(
      'refuses a writable helper sending $name before the backend sees any request',
      async ({ revision, ops }) => {
        const { mountPoint } = await configuredHelper([
          { id: 1, op: 'capabilities', ...(revision === undefined ? {} : { revision }) },
          { id: 2, ...OPEN },
        ]);
        const backend = recordingBackend(ops);
        await expect(
          runLinuxMountBridge(mountPoint, () => backend, { readWrite: true }),
        ).rejects.toThrow('older than this CLI');
        expect(backend.ops()).toEqual([]);
      },
    );

    it.each([
      { name: 'a live backend without write acknowledgement', ops: LIVE_OPS },
      { name: 'an acknowledged backend', ops: [...LIVE_OPS, 'ackWrite'] },
    ])('runs a current writable helper on $name', async ({ ops }) => {
      const { mountPoint, replies } = await configuredHelper([
        { id: 1, op: 'capabilities', revision: 2 },
        { id: 2, ...OPEN },
      ]);
      const backend = recordingBackend(ops);
      await expect(
        runLinuxMountBridge(mountPoint, () => backend, { readWrite: true }),
      ).resolves.toEqual({ code: 0, signal: null });
      expect(backend.ops()).toEqual(['capabilities', 'openWrite']);
      expect(await replies()).toMatchObject([
        { id: 1, ok: true },
        { id: 2, ok: true, handleId: 'live-handle' },
      ]);
    });

    it.each([
      {
        outcome: 'accepts',
        events: ['capabilities', 'prepareWrites after 0 replies', 'openWrite'],
        replies: [
          { id: 1, ok: true },
          { id: 2, ok: true, handleId: 'live-handle' },
        ],
      },
      {
        outcome: 'denies',
        events: ['capabilities'],
        replies: [
          { id: 1, ok: false, errno: 'EACCES' },
          { id: 2, ok: false, errno: 'EPROTO' },
        ],
      },
      { outcome: 'throws on', events: ['capabilities'], replies: [] },
    ])(
      'prepares writes only after the backend $outcome a current capabilities request',
      async ({ outcome, events: expected, replies: expectedReplies }) => {
        const { mountPoint, repliesSoFar } = await configuredHelper(
          [
            { id: 1, op: 'capabilities', revision: 2 },
            { id: 2, ...OPEN },
          ],
          { stopOnRefusal: false },
        );
        const events: string[] = [];
        const bridge = {
          request: vi.fn(async (input: unknown): Promise<MountResponse> => {
            const { id, op } = input as { id: number; op: string };
            events.push(op);
            if (op !== 'capabilities')
              return { id, ok: true, handleId: 'live-handle', size: 0 } as MountResponse;
            if (outcome === 'throws on') throw new Error('synthetic capabilities failure');
            return (
              outcome === 'denies'
                ? { id, ok: false, errno: 'EACCES' }
                : { id, ok: true, capabilities: WRITABLE }
            ) as MountResponse;
          }),
          prepareWrites: vi.fn(async () => {
            events.push(`prepareWrites after ${(await repliesSoFar()).length} replies`);
          }),
        };
        const running = runLinuxMountBridge(mountPoint, () => bridge, { readWrite: true });
        if (outcome === 'throws on')
          await expect(running).rejects.toThrow('synthetic capabilities failure');
        else await expect(running).resolves.toEqual({ code: 0, signal: null });
        expect(events).toEqual(expected);
        expect(await repliesSoFar()).toMatchObject(expectedReplies);
      },
    );

    it('keeps a read-only session read-only when a legacy helper sends mutations', async () => {
      const mutations = [
        OPEN,
        { op: 'write', handleId: 'h', offset: 0, data: 'AA==' },
        { op: 'truncate', handleId: 'h', size: 0 },
        { op: 'flush', handleId: 'h' },
        { op: 'release', handleId: 'h' },
        { op: 'ackWrite', handleId: 'h' },
        { op: 'closeWrite', handleId: 'h' },
        { op: 'mkdir', path: '/docs/new' },
        { op: 'unlink', path: '/docs/file.txt', ifVersionId: VERSION },
      ];
      const { mountPoint, replies } = await configuredHelper([
        { id: 1, op: 'capabilities' },
        { id: 2, op: 'list', path: '/' },
        ...mutations.map((mutation, index) => ({ id: index + 3, ...mutation })),
      ]);
      // The backend advertises writes; the session still must not forward one.
      const backend = recordingBackend([...LIVE_OPS, 'ackWrite', 'mkdir', 'unlink']);
      await expect(runLinuxMountBridge(mountPoint, () => backend)).resolves.toEqual({
        code: 0,
        signal: null,
      });
      expect(backend.ops()).toEqual(['capabilities', 'list']);
      expect(await replies()).toEqual([
        expect.objectContaining({ id: 1, ok: true }),
        expect.objectContaining({ id: 2, ok: true }),
        ...mutations.map((_, index) => ({ id: index + 3, ok: false, errno: 'EROFS' })),
      ]);
    });
  });

  it('refuses writable mutations that skip the capabilities handshake', async () => {
    const root = await scratch();
    const helper = join(root, 'skipped-handshake-helper');
    await writeFile(
      helper,
      `#!/usr/bin/env node
const readline = require('node:readline');
const responses = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function request(value) {
  process.stdout.write(JSON.stringify(value) + '\\n');
  const line = await responses.next();
  if (line.done) process.exit(70);
  return JSON.parse(line.value);
}
const open = { op: 'openWrite', path: '/docs/file.txt', baseVersionId: null };
(async () => {
  const early = await request({ id: 1, ...open });
  if (early.id !== 1 || early.ok !== false || early.errno !== 'EPROTO') process.exit(71);
  const negotiated = await request({ id: 2, op: 'capabilities', revision: 2 });
  if (!negotiated.ok) process.exit(72);
  const opened = await request({ id: 3, ...open });
  if (!opened.ok || opened.handleId !== 'negotiated-handle') process.exit(73);
  process.exit(0);
})().catch(() => process.exit(74));
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      openWrite: vi.fn(async () => ({
        handleId: 'negotiated-handle',
        recoveryPath: '/private/negotiated-stage',
        size: 0,
      })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    await expect(
      runLinuxMount(
        { browse: vi.fn(), openRangeReader: vi.fn() },
        DRIVE,
        join(root, 'mountpoint'),
        {
          helperPath: helper,
          readWrite: true,
          writeback,
          capabilities: {
            readOnly: false,
            write: true,
            delete: false,
            writePaths: ['/docs'],
            maxReadBytes: 1024 * 1024,
            maxWriteBytes: 1024 * 1024,
            ops: ['read', 'openWrite', 'write', 'truncate', 'flush', 'release', 'ackWrite'],
          },
        },
      ),
    ).resolves.toBeUndefined();
    // The early openWrite never reached the writeback; only the one sent
    // after the handshake did.
    expect(writeback.openWrite).toHaveBeenCalledTimes(1);
  });

  it('requires an absolute configured helper and reports a missing executable before mounting', async () => {
    expect(() =>
      resolveMountHelper(import.meta.url, { AGENT_DRIVE_MOUNT_HELPER: 'mount-helper' }),
    ).toThrow('AGENT_DRIVE_MOUNT_HELPER must be an absolute path.');
    const root = await scratch();
    const client = { browse: vi.fn(), openRangeReader: vi.fn() };
    await expect(
      runLinuxMount(client, DRIVE, join(root, 'mountpoint'), {
        helperPath: join(root, 'missing-helper'),
      }),
    ).rejects.toThrow('The Agent Drive mount helper is missing or not executable.');
    expect(client.browse).not.toHaveBeenCalled();
  });

  it('reports a helper startup error without waiting for the shutdown grace period', async () => {
    const root = await scratch();
    const helper = join(root, 'unavailable-interpreter-helper');
    await writeFile(helper, '#!/agent-drive-test/missing-interpreter\n', { mode: 0o700 });
    await chmod(helper, 0o700);
    const startedAt = Date.now();

    await expect(
      runLinuxMount(
        { browse: vi.fn(), openRangeReader: vi.fn() },
        DRIVE,
        join(root, 'mountpoint'),
        { helperPath: helper },
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('does not start a helper when cancellation was already requested', async () => {
    const root = await scratch();
    const helper = join(root, 'must-not-start-helper');
    const started = join(root, 'started');
    await writeFile(
      helper,
      `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started');
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const controller = new AbortController();
    controller.abort();
    const mountPoint = join(root, 'mountpoint');

    await expect(
      runLinuxMount({ browse: vi.fn(), openRangeReader: vi.fn() }, DRIVE, mountPoint, {
        helperPath: helper,
        signal: controller.signal,
      }),
    ).resolves.toBeUndefined();
    await expect(readFile(started, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(mountPoint)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans an owned mountpoint even when writeback shutdown reports preserved recovery data', async () => {
    const root = await scratch();
    const helper = join(root, 'exit-helper');
    await writeFile(helper, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o700 });
    await chmod(helper, 0o700);
    const mountPoint = join(root, 'created-mountpoint');
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {
        throw new Error('Uncommitted local edits remain at /private/recovery.bin');
      }),
    };
    await expect(
      runLinuxMount({ browse: vi.fn(), openRangeReader: vi.fn() }, DRIVE, mountPoint, {
        helperPath: helper,
        writeback,
      }),
    ).rejects.toThrow('Uncommitted local edits remain');
    await expect(stat(mountPoint)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('terminates and reaps a helper that sends malformed protocol data', async () => {
    const root = await scratch();
    const helper = join(root, 'malformed-helper');
    await writeFile(
      helper,
      `#!/usr/bin/env node
process.stdout.write('not-json\\n');
setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    await expect(
      runLinuxMount(
        { browse: vi.fn(), openRangeReader: vi.fn() },
        DRIVE,
        join(root, 'mountpoint'),
        {
          helperPath: helper,
        },
      ),
    ).rejects.toThrow('Mount helper sent malformed protocol data.');
  });

  it('keeps a healthy helper alive until abort and then allows graceful shutdown', async () => {
    const root = await scratch();
    const helper = join(root, 'healthy-long-lived-helper');
    const started = join(root, 'started');
    const terminated = join(root, 'terminated');
    await writeFile(
      helper,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(started)}, 'ready');
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(terminated)}, 'graceful');
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const controller = new AbortController();
    const mounting = runLinuxMount(
      { browse: vi.fn(), openRangeReader: vi.fn() },
      DRIVE,
      join(root, 'mountpoint'),
      { helperPath: helper, signal: controller.signal },
    );
    const result = mounting.then(
      () => 'resolved',
      () => 'rejected',
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const startupDeadline = Date.now() + 5000;
      while (Date.now() < startupDeadline) {
        try {
          await readFile(started, 'utf8');
          break;
        } catch {
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
      }
      await expect(readFile(started, 'utf8')).resolves.toBe('ready');
      await new Promise((resolveWait) => setTimeout(resolveWait, 2200));
      expect(
        await Promise.race([
          result,
          new Promise((resolveWait) => setTimeout(() => resolveWait('running'), 0)),
        ]),
      ).toBe('running');
      await expect(readFile(terminated, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      controller.abort();
      await expect(mounting).resolves.toBeUndefined();
      await expect(readFile(terminated, 'utf8')).resolves.toBe('graceful');
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await mounting.catch(() => undefined);
      stderr.mockRestore();
    }
  });

  it('force-kills a helper that ignores SIGTERM after an internal protocol failure', async () => {
    const root = await scratch();
    const helper = join(root, 'stubborn-helper');
    const pidFile = join(root, 'pid');
    await writeFile(
      helper,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
process.stdout.write('not-json\\n');
setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const mounting = runLinuxMount(
      { browse: vi.fn(), openRangeReader: vi.fn() },
      DRIVE,
      join(root, 'mountpoint'),
      { helperPath: helper },
    );
    const result = mounting.then(
      () => 'resolved',
      () => 'rejected',
    );
    let helperPid: number | undefined;

    try {
      const startupDeadline = Date.now() + 5000;
      while (Date.now() < startupDeadline) {
        try {
          helperPid = Number(await readFile(pidFile, 'utf8'));
          break;
        } catch {
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
      }
      expect(Number.isInteger(helperPid)).toBe(true);
      await expect(mounting).rejects.toThrow('Mount helper sent malformed protocol data.');
      expect(await result).toBe('rejected');
      expect(() => process.kill(helperPid!, 0)).toThrow();
    } finally {
      await mounting.catch(() => undefined);
    }
  });

  it('keeps the bridge available to flush open handles during a user-signal unmount', async () => {
    const root = await scratch();
    const helper = join(root, 'busy-unmount-helper');
    const started = join(root, 'started');
    const released = join(root, 'released');
    await writeFile(
      helper,
      `#!/usr/bin/env node
const fs = require('node:fs');
let input = '';
let nextId = 1;
const waiters = new Map();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  for (;;) {
    const newline = input.indexOf('\\n');
    if (newline < 0) break;
    const response = JSON.parse(input.slice(0, newline));
    input = input.slice(newline + 1);
    waiters.get(response.id)?.(response);
    waiters.delete(response.id);
  }
});
function rpc(request) {
  return new Promise((resolve) => {
    waiters.set(request.id, resolve);
    process.stdout.write(JSON.stringify(request) + '\\n');
  });
}
(async () => {
  const negotiated = await rpc({ id: nextId++, op: 'capabilities', revision: 2 });
  if (!negotiated.ok) process.exit(84);
  const opened = await rpc({ id: nextId++, op: 'openWrite', path: '/docs/file.txt', baseVersionId: null, truncateOnOpen: true });
  if (!opened.ok || !opened.handleId) process.exit(81);
  fs.writeFileSync(${JSON.stringify(started)}, 'ready');
  process.on('SIGTERM', () => {
    setTimeout(async () => {
      const response = await rpc({ id: nextId++, op: 'release', handleId: opened.handleId });
      if (!response.ok) process.exit(82);
      fs.writeFileSync(${JSON.stringify(released)}, 'flushed');
      process.exit(0);
    }, 2300);
  });
})().catch(() => process.exit(83));
setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const writeback = {
      closeWithoutFlush: vi.fn(async () => ({})),
      finalize: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      openWrite: vi.fn(async () => ({
        handleId: 'busy-handle',
        recoveryPath: '/private/busy-stage',
        size: 0,
      })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/file.txt' })),
      release: vi.fn(async () => ({})),
      listStaged: vi.fn(async () => []),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const controller = new AbortController();
    const mounting = runLinuxMount(
      { browse: vi.fn(), openRangeReader: vi.fn() },
      DRIVE,
      join(root, 'mountpoint'),
      {
        helperPath: helper,
        signal: controller.signal,
        readWrite: true,
        capabilities: {
          readOnly: false,
          write: true,
          delete: false,
          writePaths: ['/docs'],
          maxReadBytes: 1024 * 1024,
          maxWriteBytes: 1024 * 1024,
          ops: ['openWrite', 'flush', 'release'],
        },
        writeback,
      },
    );
    const result = mounting.then(
      () => 'resolved',
      () => 'rejected',
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const startupDeadline = Date.now() + 5000;
      while (Date.now() < startupDeadline) {
        try {
          await readFile(started, 'utf8');
          break;
        } catch {
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
      }
      await expect(readFile(started, 'utf8')).resolves.toBe('ready');
      controller.abort('SIGTERM');
      await new Promise((resolveWait) => setTimeout(resolveWait, 2100));
      expect(
        await Promise.race([
          result,
          new Promise((resolveWait) => setTimeout(() => resolveWait('running'), 0)),
        ]),
      ).toBe('running');
      await expect(mounting).resolves.toBeUndefined();
      await expect(readFile(released, 'utf8')).resolves.toBe('flushed');
      expect(writeback.flush).toHaveBeenCalledWith('busy-handle');
      expect(writeback.release).toHaveBeenCalledWith('busy-handle');
      expect(stderr).toHaveBeenCalledWith(
        'Agent Drive mount shutdown is waiting for open files. Close files and leave the mounted directory to finish unmounting.\n',
      );
    } finally {
      controller.abort('SIGTERM');
      await mounting.catch(() => undefined);
      stderr.mockRestore();
    }
  });

  it('preserves existing mountpoints and rejects nonempty directories and symlinks', async () => {
    const root = await scratch();
    const helper = join(root, 'exit-helper');
    await writeFile(helper, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o700 });
    await chmod(helper, 0o700);
    const client = { browse: vi.fn(), openRangeReader: vi.fn() };

    const existing = join(root, 'existing');
    await mkdir(existing, { mode: 0o750 });
    await chmod(existing, 0o750);
    await runLinuxMount(client, DRIVE, existing, { helperPath: helper });
    expect((await stat(existing)).mode & 0o777).toBe(0o750);
    expect(await readdir(existing)).toEqual([]);

    const nonempty = join(root, 'nonempty');
    await mkdir(nonempty);
    await writeFile(join(nonempty, 'keep.txt'), 'keep');
    await expect(runLinuxMount(client, DRIVE, nonempty, { helperPath: helper })).rejects.toThrow(
      'Mountpoint must be empty.',
    );
    expect(await readFile(join(nonempty, 'keep.txt'), 'utf8')).toBe('keep');

    const target = join(root, 'target');
    const link = join(root, 'mount-link');
    await mkdir(target);
    await symlink(target, link);
    await expect(runLinuxMount(client, DRIVE, link, { helperPath: helper })).rejects.toThrow(
      'Mountpoint must be a real directory, not a symlink.',
    );
  });

  it('runs the same helper lifecycle against a provided bridge factory and dispatch', async () => {
    const root = await scratch();
    const helper = join(root, 'dispatch-helper');
    await writeFile(
      helper,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ id: 'ws-list', op: 'list', path: '/' }) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (!input.includes('\\n')) return;
  const response = JSON.parse(input.slice(0, input.indexOf('\\n')));
  process.exit(response.ok === true && response.id === 'ws-list' ? 0 : 66);
});
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const dispatched: unknown[] = [];
    const close = vi.fn(async () => {});
    let factorySignal: AbortSignal | undefined;
    const factory = vi.fn((signal: AbortSignal) => {
      factorySignal = signal;
      return {
        request: async (input: unknown) => {
          dispatched.push(input);
          const request = input as { id: string };
          return { id: request.id, ok: true as const, entries: [], nextCursor: null };
        },
        close,
      };
    });

    await expect(
      runLinuxMountBridge(join(root, 'mountpoint'), factory, { helperPath: helper }),
    ).resolves.toEqual({ code: 0, signal: null });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factorySignal).toBeInstanceOf(AbortSignal);
    expect(dispatched).toEqual([{ id: 'ws-list', op: 'list', path: '/' }]);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(stat(join(root, 'mountpoint'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks the helper before invoking a provided bridge factory', async () => {
    const root = await scratch();
    const factory = vi.fn(() => ({ request: vi.fn(), close: vi.fn(async () => {}) }));
    await expect(
      runLinuxMountBridge(join(root, 'mountpoint'), factory, {
        helperPath: join(root, 'missing-helper'),
      }),
    ).rejects.toThrow('The Agent Drive mount helper is missing or not executable.');
    expect(factory).not.toHaveBeenCalled();
  });

  it('forwards native helper stderr diagnostics to the parent process', async () => {
    const root = await scratch();
    const helper = join(root, 'stderr-helper');
    await writeFile(
      helper,
      `#!/usr/bin/env node
process.stderr.write('helper diagnostic line\\n');
process.stdout.write(JSON.stringify({ id: 'ws-list', op: 'list', path: '/' }) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (!input.includes('\\n')) return;
  const response = JSON.parse(input.slice(0, input.indexOf('\\n')));
  process.exit(response.ok === true && response.id === 'ws-list' ? 0 : 66);
});
`,
      { mode: 0o700 },
    );
    await chmod(helper, 0o700);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(
        runLinuxMountBridge(
          join(root, 'mountpoint'),
          () => ({
            request: async (input: unknown) => ({
              id: (input as { id: string }).id,
              ok: true as const,
              entries: [],
              nextCursor: null,
            }),
            close: async () => {},
          }),
          { helperPath: helper },
        ),
      ).resolves.toEqual({ code: 0, signal: null });
      await vi.waitFor(() => {
        expect(
          stderr.mock.calls.some(([chunk]) => String(chunk).includes('helper diagnostic line')),
        ).toBe(true);
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('persists a detach intent before a staged unlink and detaches after it', async () => {
    const calls: string[] = [];
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 0 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/f.txt' })),
      release: vi.fn(),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => [
        {
          path: '/docs/f.txt',
          handleId: 'h1',
          size: 0,
          recoveryPath: '/private/s',
          state: 'dirty',
        },
      ]),
      detachIntent: vi.fn(async () => {
        calls.push('intent');
      }),
      cancelDetachIntent: vi.fn(),
      detach: vi.fn(async () => {
        calls.push('detach');
      }),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => {
        calls.push('unlink');
        return { path: '/docs/f.txt' };
      }),
    };
    const capabilities = {
      readOnly: false,
      write: true,
      delete: true,
      writePaths: ['/docs'],
      maxReadBytes: 1048576,
      maxWriteBytes: 1048576,
      ops: [
        'capabilities',
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'flush',
        'release',
        'unlink',
      ],
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities,
      writeback: writeback as never,
    });
    await expect(
      bridge.request({ id: 1, op: 'unlink', path: '/docs/f.txt', ifVersionId: 'staged:h1' }),
    ).resolves.toMatchObject({ id: 1, ok: true });
    expect(calls).toEqual(['intent', 'unlink', 'detach']);
    await bridge.close();
  });

  it('clears a detach intent when the unlink is rejected and keeps the edits', async () => {
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 0 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/f.txt' })),
      release: vi.fn(),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => [
        {
          path: '/docs/f.txt',
          handleId: 'h1',
          size: 0,
          recoveryPath: '/private/s',
          state: 'dirty',
        },
      ]),
      detachIntent: vi.fn(async () => {}),
      cancelDetachIntent: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(async () => ({
        items: [
          {
            path: '/docs/f.txt',
            versionId: VERSION,
            ciphertextSize: encryptedSize(1),
            createdAt: '2026-01-02T03:04:05.000Z',
          },
        ],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('conflict', 409, 'version changed');
      }),
    };
    const capabilities = {
      readOnly: false,
      write: true,
      delete: true,
      writePaths: ['/docs'],
      maxReadBytes: 1048576,
      maxWriteBytes: 1048576,
      ops: [
        'capabilities',
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'flush',
        'release',
        'unlink',
      ],
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities,
      writeback: writeback as never,
    });
    await expect(
      bridge.request({ id: 1, op: 'unlink', path: '/docs/f.txt', ifVersionId: 'staged:h1' }),
    ).resolves.toMatchObject({ id: 1, ok: false });
    expect(writeback.cancelDetachIntent).toHaveBeenCalledWith('h1');
    expect(writeback.detach).not.toHaveBeenCalled();
    await bridge.close();
  });

  it('unlinks a file opened for writing before its first write', async () => {
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 3 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(),
      release: vi.fn(),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => []),
      detachIntent: vi.fn(async () => true),
      cancelDetachIntent: vi.fn(),
      detach: vi.fn(async () => {}),
      // The live session resolves its clean state to the base version
      // without publishing anything.
      resolveUnlinkVersion: vi.fn(async () => ({ versionId: VERSION })),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => ({ path: '/docs/f.txt' })),
    };
    const capabilities = {
      readOnly: false,
      write: true,
      delete: true,
      writePaths: ['/docs'],
      maxReadBytes: 1048576,
      maxWriteBytes: 1048576,
      ops: [
        'capabilities',
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'flush',
        'release',
        'unlink',
      ],
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities,
      writeback: writeback as never,
    });
    await expect(
      bridge.request({ id: 1, op: 'openWrite', path: '/docs/f.txt', baseVersionId: VERSION }),
    ).resolves.toMatchObject({ id: 1, ok: true, handleId: 'h1' });
    await expect(
      bridge.request({ id: 2, op: 'unlink', path: '/docs/f.txt', ifVersionId: 'staged:h1' }),
    ).resolves.toMatchObject({ id: 2, ok: true });
    expect(client.unlink).toHaveBeenCalledWith(DRIVE, '/docs/f.txt', VERSION);
    expect(writeback.flush).not.toHaveBeenCalled();
    await bridge.close();
  });
  it('unlinks a staged token after its session was released', async () => {
    const root = await scratch();
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 1),
        path,
      })),
      unlink: vi.fn(async () => ({ path: '/docs/new.txt' })),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const capabilities = {
      readOnly: false,
      write: true,
      delete: true,
      writePaths: ['/docs'],
      maxReadBytes: 1048576,
      maxWriteBytes: 1048576,
      ops: [
        'capabilities',
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'flush',
        'release',
        'unlink',
      ],
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/new.txt',
        baseVersionId: null,
      });
      expect(opened).toMatchObject({ ok: true });
      const handleId = (opened as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'write',
          handleId,
          offset: 0,
          data: Buffer.from('x').toString('base64'),
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(bridge.request({ id: 3, op: 'release', handleId })).resolves.toMatchObject({
        ok: true,
      });
      await expect(
        bridge.request({
          id: 4,
          op: 'unlink',
          path: '/docs/new.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ id: 4, ok: true });
      expect(client.putStream).toHaveBeenCalled();
    } finally {
      await bridge.close();
      await writeback.close();
    }
  });
  it('keeps the detach intent when the unlink may have been applied', async () => {
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 0 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/f.txt' })),
      release: vi.fn(),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => [
        {
          path: '/docs/f.txt',
          handleId: 'h1',
          size: 0,
          recoveryPath: '/private/s',
          state: 'dirty',
        },
      ]),
      detachIntent: vi.fn(async () => {}),
      cancelDetachIntent: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('storage_error', 503, 'unlink failed');
      }),
    };
    const capabilities = {
      readOnly: false,
      write: true,
      delete: true,
      writePaths: ['/docs'],
      maxReadBytes: 1048576,
      maxWriteBytes: 1048576,
      ops: [
        'capabilities',
        'stat',
        'list',
        'read',
        'openWrite',
        'write',
        'flush',
        'release',
        'unlink',
      ],
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities,
      writeback: writeback as never,
    });
    await expect(
      bridge.request({ id: 1, op: 'unlink', path: '/docs/f.txt', ifVersionId: 'staged:h1' }),
    ).resolves.toMatchObject({ id: 1, ok: false });
    expect(writeback.detachIntent).toHaveBeenCalledWith('h1');
    expect(writeback.cancelDetachIntent).not.toHaveBeenCalled();
    expect(writeback.detach).not.toHaveBeenCalled();
    await bridge.close();
  });

  const unlinkCapabilities = {
    readOnly: false,
    write: true,
    delete: true,
    writePaths: ['/docs'],
    maxReadBytes: 1048576,
    maxWriteBytes: 1048576,
    ops: [
      'capabilities',
      'stat',
      'list',
      'read',
      'openWrite',
      'write',
      'flush',
      'release',
      'closeWrite',
      'unlink',
    ],
  };

  it('treats a lost unlink reply as deleted when a fresh lookup finds nothing', async () => {
    const root = await scratch();
    const client = {
      // The lookup after the failure sees the parent folder without the file.
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 1),
        path,
      })),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('storage_error', 503, 'unlink reply lost');
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await bridge.request({
        id: 2,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('AB').toString('base64'),
      });
      // The reply is lost, but the lookup proves the delete landed.
      await expect(
        bridge.request({
          id: 3,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ id: 3, ok: true });
      // A restore then lands at the old version; later writes through the
      // still-open descriptor must never be published over it.
      const uploads = client.putStream.mock.calls.length;
      await bridge.request({
        id: 4,
        op: 'write',
        handleId,
        offset: 2,
        data: Buffer.from('CD').toString('base64'),
      });
      await expect(bridge.request({ id: 5, op: 'flush', handleId })).resolves.toMatchObject({
        ok: false,
      });
      expect(client.putStream.mock.calls.length).toBe(uploads);
      // A close that cannot prove it is the normal last close keeps the copy.
      const retired = await bridge.request({ id: 6, op: 'closeWrite', handleId });
      expect(retired).toMatchObject({ ok: true, recoveryPath: expect.any(String) });
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('clears the intent and serves the file when the lookup still finds it', async () => {
    const root = await scratch();
    let deleted = false;
    const client = {
      // The file is still present at the version the unlink pinned.
      browse: vi.fn(async () => ({
        items: deleted
          ? []
          : [
              {
                path: '/docs/f.txt',
                versionId: VERSION,
                ciphertextSize: encryptedSize(2),
                createdAt: '2026-01-02T03:04:05.000Z',
              },
            ],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 2),
        path,
      })),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('conflict', 409, 'not deleted');
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: false, errno: 'ESTALE' });
      // The intent was cleared, so edits before the failed unlink still land.
      await bridge.request({
        id: 3,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('ok').toString('base64'),
      });
      await expect(bridge.request({ id: 4, op: 'flush', handleId })).resolves.toMatchObject({
        ok: true,
      });
      expect(client.putStream).toHaveBeenCalledTimes(1);
      deleted = true;
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('settles an unresolved unlink on a later flush once the lookup answers', async () => {
    const root = await scratch();
    let listCalls = 0;
    const client = {
      // The first lookup after the failed unlink has no answer; the second
      // one (during the save) finds the file at the pinned version.
      browse: vi.fn(async () => {
        listCalls += 1;
        if (listCalls === 1) throw new AgentDriveApiError('network', 503, 'offline');
        return {
          items: [
            {
              path: '/docs/f.txt',
              versionId: VERSION,
              ciphertextSize: encryptedSize(2),
              createdAt: '2026-01-02T03:04:05.000Z',
            },
          ],
          nextCursor: null,
        };
      }),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 2),
        path,
      })),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('network', 503, 'unlink reply lost');
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: false });
      await bridge.request({
        id: 3,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('ok').toString('base64'),
      });
      // The network is back and the file was never deleted: the save must go
      // through instead of staying wedged behind the stale intent.
      await expect(bridge.request({ id: 4, op: 'flush', handleId })).resolves.toMatchObject({
        ok: true,
      });
      expect(client.putStream).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('detaches and keeps the bytes local when a later save finds the file gone', async () => {
    const root = await scratch();
    let listCalls = 0;
    const client = {
      browse: vi.fn(async () => {
        listCalls += 1;
        if (listCalls === 1) throw new AgentDriveApiError('network', 503, 'offline');
        return { items: [], nextCursor: null };
      }),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 2),
        path,
      })),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('network', 503, 'unlink reply lost');
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: false });
      await bridge.request({
        id: 3,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('ok').toString('base64'),
      });
      const saved = await bridge.request({ id: 4, op: 'flush', handleId });
      expect(saved).toMatchObject({ ok: false, errno: 'EIO' });
      // Only the pre-unlink flush may have published; the late bytes stay
      // local and never recreate the deleted name.
      expect(client.putStream).not.toHaveBeenCalled();
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('keeps the intent when the lookup finds another version', async () => {
    const root = await scratch();
    const client = {
      browse: vi.fn(async () => ({
        items: [
          {
            path: '/docs/f.txt',
            versionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            ciphertextSize: encryptedSize(2),
            createdAt: '2026-01-02T03:04:05.000Z',
          },
        ],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('conflict', 409, 'version changed');
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: false });
      await expect(bridge.request({ id: 3, op: 'flush', handleId })).resolves.toMatchObject({
        ok: false,
      });
      expect(client.putStream).not.toHaveBeenCalled();
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('retains late bytes when a retried unlink confirms the delete landed', async () => {
    const root = await scratch();
    let listCalls = 0;
    const client = {
      browse: vi.fn(async () => {
        listCalls += 1;
        if (listCalls === 1) throw new AgentDriveApiError('network', 503, 'offline');
        return { items: [], nextCursor: null };
      }),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 2),
        path,
      })),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('storage_error', 503, 'unlink reply lost');
      }),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: false });
      await expect(
        bridge.request({
          id: 3,
          op: 'write',
          handleId,
          offset: 0,
          data: Buffer.from('LATE').toString('base64'),
        }),
      ).resolves.toMatchObject({ ok: true });
      // The retry proves the name is gone, but the program was told the
      // unlink failed and its late bytes exist only locally.
      await expect(
        bridge.request({
          id: 4,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: true });
      const closed = await bridge.request({
        id: 5,
        op: 'closeWrite',
        handleId,
        recovery: 'detached',
      });
      expect(closed).toMatchObject({ ok: true, recoveryPath: expect.any(String) });
      expect(client.putStream).not.toHaveBeenCalled();
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('does not remember an unlink for a released staged token', async () => {
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 0 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/f.txt' })),
      release: vi.fn(),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => []),
      resolveUnlinkVersion: vi.fn(async () => ({ versionId: VERSION })),
      detachIntent: vi.fn(async () => {
        throw Object.assign(new Error('no live session'), { code: 'EBADF' });
      }),
      cancelDetachIntent: vi.fn(),
      detach: vi.fn(),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('storage_error', 503, 'unlink failed');
      }),
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback: writeback as never,
    });
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: 'staged:h1',
        }),
      ).resolves.toMatchObject({ ok: false });
      // No live session means there are no later bytes to protect: no
      // evidence lookup and no remembered intent.
      expect(client.browse).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('refuses instead of using a cached version when the unlink evidence is other', async () => {
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 0 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/f.txt' })),
      release: vi.fn(),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => []),
      resolveUnlinkVersion: vi.fn(async () => ({ versionId: VERSION })),
      detachIntent: vi.fn(async () => true),
      cancelDetachIntent: vi.fn(),
      detach: vi.fn(),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(async () => ({
        items: [
          {
            fileId: 'f',
            path: '/docs/f.txt',
            versionId: '44444444-4444-4444-8444-444444444444',
            ciphertextSize: encryptedSize(2),
            createdAt: '2026-01-02T03:04:05.000Z',
          },
        ],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('storage_error', 503, 'unlink reply lost');
      }),
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback: writeback as never,
    });
    try {
      await expect(
        bridge.request({
          id: 1,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: 'staged:h1',
        }),
      ).resolves.toMatchObject({ ok: false });
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: 'staged:h1',
        }),
      ).resolves.toMatchObject({ ok: false, errno: 'EIO' });
      expect(client.unlink).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.close();
    }
  });

  it.each(['release', 'finalizeWrite'])('retires the handle when %s cannot settle', async (op) => {
    const writeback = {
      openWrite: vi.fn(async () => ({ handleId: 'h1', recoveryPath: '/private/s', size: 0 })),
      write: vi.fn(),
      truncate: vi.fn(),
      readStaged: vi.fn(),
      flush: vi.fn(async () => ({ id: VERSION, path: '/docs/f.txt' })),
      release: vi.fn(),
      finalize: vi.fn(async () => {
        throw Object.assign(new Error('intent still set'), { code: 'EIO' });
      }),
      closeWithoutFlush: vi.fn(),
      listStaged: vi.fn(async () => []),
      resolveUnlinkVersion: vi.fn(async () => ({ versionId: VERSION })),
      detachIntent: vi.fn(async () => true),
      cancelDetachIntent: vi.fn(async () => {
        throw Object.assign(new Error('cannot clear'), { code: 'EIO' });
      }),
      detach: vi.fn(),
      recover: vi.fn(async () => []),
      close: vi.fn(async () => {}),
    };
    const client = {
      browse: vi.fn(async () => ({
        items: [
          {
            fileId: 'f',
            path: '/docs/f.txt',
            versionId: VERSION,
            ciphertextSize: encryptedSize(2),
            createdAt: '2026-01-02T03:04:05.000Z',
          },
        ],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
      unlink: vi.fn(async () => {
        throw new AgentDriveApiError('storage_error', 503, 'unlink failed');
      }),
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: {
        ...unlinkCapabilities,
        ops: [...unlinkCapabilities.ops, 'finalizeWrite'],
      },
      writeback: writeback as never,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await bridge.request({
        id: 2,
        op: 'unlink',
        path: '/docs/f.txt',
        ifVersionId: `staged:${handleId}`,
      });
      const flushesBeforeRelease = writeback.flush.mock.calls.length;
      await expect(
        bridge.request({ id: 3, op, handleId, operationId: VERSION }),
      ).resolves.toMatchObject({
        ok: false,
      });
      // The failed settle must not leak the session: the closing call still ran and
      // nothing was published.
      expect(op === 'release' ? writeback.release : writeback.finalize).toHaveBeenCalledTimes(1);
      expect(writeback.flush.mock.calls.length).toBe(flushesBeforeRelease);
    } finally {
      await bridge.close();
    }
  });

  it('does not send a canceled unlink and undoes only its own intent', async () => {
    const root = await scratch();
    const controller = new AbortController();
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(),
      unlink: vi.fn(),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    // Pause the unlink after its durable intent landed, so aborting really
    // exercises the cancellation path rather than the pre-dispatch check.
    let intentDurable!: () => void;
    const durable = new Promise<void>((resolve) => (intentDurable = resolve));
    let resumeIntent!: () => void;
    const resume = new Promise<void>((resolve) => (resumeIntent = resolve));
    const persistIntent = writeback.detachIntent.bind(writeback);
    writeback.detachIntent = async (handleId) => {
      const created = await persistIntent(handleId);
      intentDurable();
      await resume;
      return created;
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      const pending = bridge.request(
        { id: 2, op: 'unlink', path: '/docs/f.txt', ifVersionId: `staged:${handleId}` },
        controller.signal,
      );
      await durable;
      controller.abort();
      resumeIntent();
      await expect(pending).resolves.toMatchObject({ ok: false, mutationOutcome: 'notSubmitted' });
      expect(client.unlink).not.toHaveBeenCalled();
      // The canceled attempt left no durable marker behind: the file still
      // flushes instead of being refused forever.
      await expect(bridge.request({ id: 3, op: 'flush', handleId })).resolves.toMatchObject({
        ok: true,
      });
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('remembers a canceled unlink whose intent could not be cleared', async () => {
    const root = await scratch();
    const controller = new AbortController();
    const client = {
      browse: vi.fn(async () => ({
        items: [
          {
            fileId: 'f',
            path: '/docs/f.txt',
            versionId: VERSION,
            ciphertextSize: encryptedSize(2),
            createdAt: '2026-01-02T03:04:05.000Z',
          },
        ],
        nextCursor: null,
      })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 2),
        path,
      })),
      unlink: vi.fn(),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    let intentDurable!: () => void;
    const durable = new Promise<void>((resolve) => (intentDurable = resolve));
    let resumeIntent!: () => void;
    const resume = new Promise<void>((resolve) => (resumeIntent = resolve));
    const persistIntent = writeback.detachIntent.bind(writeback);
    writeback.detachIntent = async (handleId) => {
      const created = await persistIntent(handleId);
      intentDurable();
      await resume;
      return created;
    };
    const clearIntent = writeback.cancelDetachIntent.bind(writeback);
    let clearCalls = 0;
    writeback.cancelDetachIntent = async (handleId) => {
      clearCalls += 1;
      if (clearCalls === 1) throw Object.assign(new Error('cannot clear'), { code: 'EIO' });
      await clearIntent(handleId);
    };
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      const pending = bridge.request(
        { id: 2, op: 'unlink', path: '/docs/f.txt', ifVersionId: `staged:${handleId}` },
        controller.signal,
      );
      await durable;
      controller.abort();
      resumeIntent();
      await expect(pending).resolves.toMatchObject({ ok: false });
      expect(client.unlink).not.toHaveBeenCalled();
      // The failed clear is remembered, so the next save looks the path up
      // again, clears the stale intent and publishes instead of refusing.
      await expect(bridge.request({ id: 3, op: 'flush', handleId })).resolves.toMatchObject({
        ok: true,
      });
      expect(clearCalls).toBe(2);
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('resolves a live handle through its session when its journal is unreadable', async () => {
    const root = await scratch();
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 2),
        path,
      })),
      unlink: vi.fn(async () => ({ path: '/docs/f.txt' })),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await bridge.request({
        id: 2,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('edits').toString('base64'),
      });
      // Corrupt the journal so listStaged silently skips it.
      await writeFile(join(writeback.scopePath, `${handleId}.json`), 'not a journal');
      await expect(
        bridge.request({
          id: 3,
          op: 'unlink',
          path: '/docs/f.txt',
          ifVersionId: `staged:${handleId}`,
        }),
      ).resolves.toMatchObject({ ok: true });
      // The session itself resolved the version: the pre-unlink edits were
      // uploaded before the delete instead of being skipped and discarded.
      expect(client.putStream).toHaveBeenCalledTimes(1);
      expect(client.unlink).toHaveBeenCalledWith(DRIVE, '/docs/f.txt', VERSION);
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('never serves old contents for a staged token after a failed save', async () => {
    const root = await scratch();
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn().mockImplementation(async () => ({
        version: mountedVersion(VERSION, 2),
        plaintextBytes: 2,
        read: async () => new TextEncoder().encode('ol'),
        close: async () => {},
      })),
      writebackScopeId: () => 'a'.repeat(64),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new TextEncoder().encode('old');
        })(),
        plaintextBytes: 3,
        version: { ...mountedVersion(VERSION, 3), path },
      })),
      putStream: vi.fn(async () => {
        throw Object.assign(new Error('upload failed'), { status: 503 });
      }),
      unlink: vi.fn(),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: unlinkCapabilities,
      writeback,
    });
    try {
      const opened = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/f.txt',
        baseVersionId: VERSION,
      });
      const handleId = (opened as { handleId: string }).handleId;
      await bridge.request({
        id: 2,
        op: 'write',
        handleId,
        offset: 0,
        data: Buffer.from('new').toString('base64'),
      });
      // The save fails and the session is released, but its edits stay local.
      await expect(bridge.request({ id: 3, op: 'release', handleId })).resolves.toMatchObject({
        ok: false,
      });
      const read = await bridge.request({
        id: 4,
        op: 'read',
        path: '/docs/f.txt',
        versionId: `staged:${handleId}`,
        offset: 0,
        size: 3,
      });
      expect(read).toMatchObject({ ok: false });
      expect(client.openRangeReader).not.toHaveBeenCalled();
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });

  it('lets a new file at a detached path be renamed', async () => {
    const root = await scratch();
    const client = {
      browse: vi.fn(async () => ({ items: [], nextCursor: null })),
      openRangeReader: vi.fn(),
      getStream: vi.fn(async (_driveId: string, path: string) => ({
        plaintext: (async function* () {
          yield new Uint8Array();
        })(),
        plaintextBytes: 0,
        version: { ...mountedVersion(VERSION, 0), path },
      })),
      writebackScopeId: () => 'a'.repeat(64),
      putStream: vi.fn(async (_driveId: string, path: string) => ({
        ...mountedVersion(VERSION, 1),
        path,
      })),
      unlink: vi.fn(async () => ({ path: '/docs/old.txt' })),
      rename: vi.fn(async () => ({ path: '/docs/new.txt' })),
    };
    const writeback = await createMountWriteback({
      client: client as never,
      driveId: DRIVE,
      journalRoot: root,
    });
    const bridge = await createMountBridge(client as never, DRIVE, {
      capabilities: { ...unlinkCapabilities, ops: [...unlinkCapabilities.ops, 'rename'] },
      writeback,
    });
    try {
      const old = await bridge.request({
        id: 1,
        op: 'openWrite',
        path: '/docs/old.txt',
        baseVersionId: VERSION,
      });
      const oldHandle = (old as { handleId: string }).handleId;
      await expect(
        bridge.request({
          id: 2,
          op: 'unlink',
          path: '/docs/old.txt',
          ifVersionId: `staged:${oldHandle}`,
        }),
      ).resolves.toMatchObject({ ok: true });
      const fresh = await bridge.request({
        id: 3,
        op: 'openWrite',
        path: '/docs/old.txt',
        baseVersionId: null,
      });
      const freshHandle = (fresh as { handleId: string }).handleId;
      await expect(
        bridge.request({ id: 4, op: 'release', handleId: freshHandle }),
      ).resolves.toMatchObject({
        ok: true,
      });
      await expect(
        bridge.request({
          id: 5,
          op: 'rename',
          path: '/docs/old.txt',
          destinationPath: '/docs/new.txt',
          ifSourceVersionId: VERSION,
          ifDestinationVersionId: null,
          operationId: '11111111-1111-4111-8111-111111111111',
        }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await bridge.close().catch(() => undefined);
      await writeback.close().catch(() => undefined);
    }
  });
});

describe('Linux mount helper that dies with a reply in flight', () => {
  it('ends the mount with an error and closes the bridge', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-drive-mount-epipe-'));
    const helper = join(root, 'helper');
    // Asks for one large reply, then stops reading and exits while it is being written.
    await writeFile(
      helper,
      '#!/bin/sh\nprintf \'{"id":1,"op":"list","path":"/"}\\n\'\nexec 0<&-\nsleep 0.3\nexit 3\n',
      { mode: 0o755 },
    );
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => void uncaught.push(error);
    const existing = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    let closed = false;
    try {
      await expect(
        runLinuxMountBridge(
          join(root, 'mountpoint'),
          () => ({
            request: async () => {
              await new Promise((resolve) => setTimeout(resolve, 50));
              return { id: 1, ok: true, data: 'x'.repeat(500_000) } as never;
            },
            close: async () => {
              closed = true;
            },
          }),
          { helperPath: helper },
        ),
      ).rejects.toThrow();
      expect(uncaught).toEqual([]);
      expect(closed).toBe(true);
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const listener of existing) process.on('uncaughtException', listener);
      await rm(root, { recursive: true, force: true });
    }
  });
});
