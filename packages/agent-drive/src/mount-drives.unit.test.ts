import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assignDriveFolderNames,
  createDriveRouter,
  describeTidyReport,
  formatMountedLine,
  pendingWriteback,
  loadMountDrives,
  readDriveFolderNames,
  sanitizeDriveFolderName,
  tidyLegacyFinderLocations,
  writeDriveFolderNames,
  type MountDrive,
} from './mount-drives.js';
import type { MountCapabilities } from './mount.js';
import { offlineRevision } from './offline.js';

describe('createDriveRouter offline folders', () => {
  const A2 = 'aaaaaaaa-1111-4111-8111-111111111111';
  const B2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  const C2 = 'cccccccc-3333-4333-8333-333333333333';
  const caps: MountCapabilities = {
    readOnly: false,
    write: true,
    delete: true,
    writePaths: [],
    maxReadBytes: 1024,
    maxWriteBytes: 1024,
    ops: ['capabilities', 'stat', 'list', 'read'],
  };
  function offlineRouter(lists: Record<string, string[]>, fail = { now: false }) {
    return createDriveRouter({
      loadDrives: async () => [
        { id: A2, name: 'A' },
        { id: B2, name: 'B' },
      ],
      openBridge: async () => ({ request: async () => ({}), close: async () => {} }),
      capabilities: caps,
      offlinePaths: async (driveId) => {
        if (fail.now) throw new Error('config busy');
        return lists[driveId] ?? [];
      },
    });
  }

  it('serves the mounted drives offline paths prefixed with the drive id, revision only in capabilities', async () => {
    const router = offlineRouter({ [A2]: ['/Projects'], [B2]: ['/'], [C2]: ['/not-mounted'] });
    const merged = [`/${A2}/Projects`, `/${B2}`];
    const capabilities = await router.request({ id: 1, op: 'capabilities' });
    expect(capabilities).toMatchObject({
      capabilities: { offlineRevision: offlineRevision(merged) },
    });
    expect(JSON.stringify(capabilities)).not.toContain('Projects');
    expect(await router.request({ id: 2, op: 'offline' })).toEqual({
      id: 2,
      ok: true,
      offlinePaths: merged,
    });
  });

  it('keeps the last list when the config cannot be read and stays within the merged budget', async () => {
    const fail = { now: false };
    const long = Array.from({ length: 64 }, (_, index) => `/${String(index)}${'x'.repeat(400)}`);
    const router = offlineRouter({ [A2]: long, [B2]: long }, fail);
    const first = (await router.request({ id: 1, op: 'offline' })) as { offlinePaths: string[] };
    expect(Buffer.byteLength(JSON.stringify(first.offlinePaths))).toBeLessThanOrEqual(48 * 1024);
    expect(first.offlinePaths.length).toBeLessThan(128);
    fail.now = true;
    expect(await router.request({ id: 2, op: 'offline' })).toMatchObject({
      offlinePaths: first.offlinePaths,
    });
  });

  it('leaves offline folders out entirely without an offline source', async () => {
    const router = createDriveRouter({
      loadDrives: async () => [{ id: A2, name: 'A' }],
      openBridge: async () => ({ request: async () => ({}), close: async () => {} }),
      capabilities: caps,
    });
    const reply = (await router.request({ id: 1, op: 'capabilities' })) as {
      capabilities: Record<string, unknown>;
    };
    expect(reply.capabilities.offlineRevision).toBeUndefined();
  });
});

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ad-drives-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('drive folder names', () => {
  it('keeps folders visible when spaces separate leading dots', () => {
    expect(sanitizeDriveFolderName('. .Notes')).toBe('Notes');
  });

  it('makes a drive name safe for Finder', () => {
    expect(sanitizeDriveFolderName('  free-pi Claude Code  ')).toBe('free-pi Claude Code');
    expect(sanitizeDriveFolderName('a/b:c')).toBe('a-b-c');
    expect(sanitizeDriveFolderName('..hidden\u0007')).toBe('hidden');
    expect(sanitizeDriveFolderName('x'.repeat(300))).toHaveLength(100);
    expect(sanitizeDriveFolderName('   ')).toBe('');
    // The Finder extension rejects a backslash in a name.
    expect(sanitizeDriveFolderName('Research\\Archive')).toBe('Research-Archive');
    expect(Buffer.byteLength(sanitizeDriveFolderName('é'.repeat(100)))).toBeLessThanOrEqual(255);
  });

  it('reserves space for collision suffixes within Finder name limits', () => {
    for (const stem of ['駅'.repeat(83), 'x'.repeat(99)]) {
      const names = assignDriveFolderNames([
        { id: A, name: stem + 'a' },
        { id: B, name: stem + 'A' },
      ]);
      expect(names[A]).toBe(stem + 'a');
      expect(names[B]).toMatch(/ \(bbbb\)$/u);
      expect(Buffer.byteLength(names[B]!)).toBeLessThanOrEqual(255);
      expect(Array.from(names[B]!)).toHaveLength(stem.length === 83 ? 89 : 100);
    }
  });

  it('treats names APFS considers equal as a collision', () => {
    expect(
      assignDriveFolderNames([
        { id: A, name: 'Straße' },
        { id: B, name: 'STRASSE' },
        { id: C, name: 'Cafe\u0301' },
        { id: 'dddddddd-4444-4444-8444-444444444444', name: 'café' },
      ]),
    ).toEqual({
      [A]: 'Straße',
      [B]: 'STRASSE (bbbb)',
      [C]: 'Café',
      ['dddddddd-4444-4444-8444-444444444444']: 'café (dddd)',
    });
  });

  it('suffixes collisions and empty names with the first 4 characters of the id', () => {
    const names = assignDriveFolderNames([
      { id: A, name: 'Notes' },
      { id: B, name: 'notes' },
      { id: C, name: '' },
    ]);
    expect(names).toEqual({ [A]: 'Notes', [B]: 'notes (bbbb)', [C]: 'Drive (cccc)' });
  });

  it('assigns a stable folder even when literal names occupy every UUID suffix', () => {
    const drive = { id: C, name: 'notes' };
    const others = ['Notes', 'Notes (cccc)', 'Notes (cccccccc)', `Notes (${C})`].map((name, i) => ({
      id: A.slice(0, -1) + i,
      name,
    }));
    const names = assignDriveFolderNames([...others, drive]);
    expect(new Set(Object.values(names).map((name) => name.toLowerCase())).size).toBe(5);
    expect(assignDriveFolderNames([drive], names)[C]).toBe(names[C]);
  });

  it('keeps a longer collision suffix when another drive disappears', () => {
    const drive = { id: C, name: 'notes' };
    const previous = assignDriveFolderNames([
      { id: A, name: 'Notes' },
      { id: B, name: 'Notes (cccc)' },
      drive,
    ]);
    expect(previous[C]).toBe('notes (cccccccc)');
    expect(assignDriveFolderNames([drive], previous)[C]).toBe(previous[C]);
  });

  it('keeps chosen names stable across runs and picks up renames', () => {
    // B kept its suffixed name last run; a new drive A with the same name must not take it over.
    const previous = { [B]: 'Notes (bbbb)', [C]: 'Old name' };
    const names = assignDriveFolderNames(
      [
        { id: A, name: 'Notes' },
        { id: B, name: 'Notes' },
        { id: C, name: 'Renamed' },
      ],
      previous,
    );
    expect(names).toEqual({ [A]: 'Notes', [B]: 'Notes (bbbb)', [C]: 'Renamed' });
  });

  it('saves and reads names privately', async () => {
    const path = join(await tempDir(), 'config', 'mount-drive-names.json');
    expect(await readDriveFolderNames(path)).toEqual({});
    await writeDriveFolderNames(path, { [A]: 'Notes' });
    expect(await readDriveFolderNames(path)).toEqual({ [A]: 'Notes' });
  });
});

describe('formatMountedLine', () => {
  it('names every drive', () => {
    expect(formatMountedLine(['free-pi Claude Code', 'Notes', 'Backups'], '~/AgentDrive')).toBe(
      'Mounted 3 drives at ~/AgentDrive: free-pi Claude Code, Notes, Backups.',
    );
    expect(formatMountedLine(['Notes'], '~/AgentDrive')).toBe(
      'Mounted 1 drive at ~/AgentDrive: Notes.',
    );
  });

  it('caps a long list', () => {
    const names = Array.from({ length: 20 }, (_, index) => `Drive number ${index}`);
    const line = formatMountedLine(names, '~/AgentDrive');
    expect(line).toMatch(
      /^Mounted 20 drives at ~\/AgentDrive: Drive number 0, .*, and \d+ more\.$/,
    );
    expect(line.length).toBeLessThan(200);
  });
});

const capabilities: MountCapabilities = {
  readOnly: false,
  write: true,
  delete: true,
  writePaths: [],
  maxReadBytes: 1024,
  maxWriteBytes: 1024,
  ops: ['capabilities', 'stat', 'list', 'read', 'openWrite', 'rename'],
};

function setup(initial: MountDrive[]) {
  let drives = initial;
  let clock = 0;
  const requests: Array<{ driveId: string; rpc: Record<string, unknown> }> = [];
  const closed: string[] = [];
  const onChange = vi.fn();
  const onDropped = vi.fn();
  const router = createDriveRouter({
    loadDrives: async () => drives,
    openBridge: async (driveId) => ({
      async request(input) {
        const rpc = input as Record<string, unknown>;
        requests.push({ driveId, rpc });
        if (rpc.op === 'openWrite')
          return { id: rpc.id, ok: true, handleId: 'h1', recoveryPath: '/r', size: 0 };
        if (rpc.op === 'rename')
          return {
            id: rpc.id,
            ok: true,
            entry: { id: 'f', path: rpc.destinationPath, versionId: 'v' },
          };
        if (rpc.op === 'finalizeWrite')
          return { id: rpc.id, ok: true, version: { id: 'v', path: '/a.txt' } };
        return { id: rpc.id, ok: true, entries: [], nextCursor: null };
      },
      async close() {
        closed.push(driveId);
      },
    }),
    capabilities,
    refreshMs: 30_000,
    now: () => clock,
    onChange,
    onDropped,
  });
  router.activate();
  return {
    router,
    requests,
    closed,
    onChange,
    onDropped,
    setDrives: (next: MountDrive[]) => (drives = next),
    advance: (ms: number) => (clock += ms),
  };
}

describe('createDriveRouter', () => {
  it('lists one folder per drive at the root', async () => {
    const { router } = setup([
      { id: A, name: 'free-pi Claude Code' },
      { id: B, name: 'Notes' },
    ]);
    expect(await router.request({ id: 1, op: 'list', path: '/' })).toEqual({
      id: 1,
      ok: true,
      entries: [
        {
          name: 'free-pi Claude Code',
          kind: 'directory',
          size: 0,
          mtimeMs: expect.any(Number),
          driveId: A,
        },
        { name: 'Notes', kind: 'directory', size: 0, mtimeMs: expect.any(Number), driveId: B },
      ],
      nextCursor: null,
    });
    expect(await router.request({ id: 2, op: 'stat', path: `/${B}` })).toMatchObject({
      ok: true,
      entry: { name: 'Notes', kind: 'directory', driveId: B },
    });
  });

  it('dispatches by drive and strips the drive from the path', async () => {
    const { router, requests } = setup([
      { id: A, name: 'A' },
      { id: B, name: 'B' },
    ]);
    await router.request({ id: 1, op: 'list', path: `/${B}` });
    await router.request({ id: 2, op: 'read', path: `/${A}/docs/a.txt`, versionId: 'v' });
    expect(requests.map(({ driveId, rpc }) => [driveId, rpc.path])).toEqual([
      [B, '/'],
      [A, '/docs/a.txt'],
    ]);
  });

  it('carries the drive in write handles and reply paths', async () => {
    const { router, requests } = setup([{ id: A, name: 'A' }]);
    const opened = (await router.request({ id: 1, op: 'openWrite', path: `/${A}/a.txt` })) as {
      handleId: string;
    };
    expect(opened.handleId).toBe(`${A}.h1`);
    const flushed = await router.request({ id: 2, op: 'finalizeWrite', handleId: opened.handleId });
    expect(flushed).toMatchObject({ version: { path: `/${A}/a.txt` } });
    expect(requests.at(-1)!.rpc.handleId).toBe('h1');
    expect(await router.request({ id: 3, op: 'write', handleId: `${B}.h1` })).toMatchObject({
      ok: false,
      errno: 'EBADF',
    });
    const renamed = await router.request({
      id: 4,
      op: 'rename',
      path: `/${A}/a.txt`,
      destinationPath: `/${A}/b.txt`,
    });
    expect(renamed).toMatchObject({ entry: { path: `/${A}/b.txt` } });
    expect(requests.at(-1)!.rpc).toMatchObject({ path: '/a.txt', destinationPath: '/b.txt' });
  });

  it('keeps the root and the drive folders read-only and refuses moves between drives', async () => {
    const { router, requests } = setup([
      { id: A, name: 'A' },
      { id: B, name: 'B' },
    ]);
    await router.request({ id: 0, op: 'list', path: '/' });
    for (const rpc of [
      { op: 'mkdir', path: '/new' },
      { op: 'openWrite', path: '/new.txt' },
      { op: 'rmdir', path: `/${A}` },
      { op: 'rename', path: `/${A}/a.txt`, destinationPath: '/a.txt' },
    ])
      expect(await router.request({ id: 1, ...rpc })).toMatchObject({ ok: false, errno: 'EROFS' });
    expect(
      await router.request({
        id: 2,
        op: 'rename',
        path: `/${A}/a.txt`,
        destinationPath: `/${B}/a.txt`,
      }),
    ).toMatchObject({ ok: false, errno: 'EXDEV' });
    expect(await router.request({ id: 3, op: 'stat', path: `/${C}/x` })).toMatchObject({
      ok: false,
      errno: 'ENOENT',
    });
    expect(requests).toEqual([]);
  });

  it('reports each drive with its own capabilities and a read-only root', async () => {
    const { router } = setup([{ id: A, name: 'A' }]);
    expect(await router.request({ id: 1, op: 'capabilities' })).toMatchObject({
      ok: true,
      capabilities: {
        readOnly: true,
        write: false,
        driveIds: [A],
        driveCapabilities: capabilities,
      },
    });
  });

  it('keeps the capability reply under the Finder limit for many drives with many write paths', async () => {
    const many = Array.from({ length: 25 }, (_, index) => ({
      id: `${String(index + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
      name: `Drive ${index}`,
    }));
    const writePaths = Array.from({ length: 16 }, (_, index) => `/${'p'.repeat(195)}${index}`);
    const router = createDriveRouter({
      loadDrives: async () => many,
      openBridge: async () => ({ request: async () => ({}), close: async () => {} }),
      capabilities: { ...capabilities, writePaths },
    });
    const reply = await router.request({ id: 1, op: 'capabilities' });
    expect(JSON.stringify(reply).length).toBeLessThan(64_000);
  });

  it('routes any characters after the drive id, including a newline and a long path', async () => {
    const { router, requests } = setup([{ id: A, name: 'A' }]);
    const long = `/${'n'.repeat(1_019)}`;
    await router.request({ id: 1, op: 'stat', path: `/${A}/line\nbreak.txt` });
    await router.request({ id: 2, op: 'stat', path: `/${A}${long}` });
    expect(requests.map(({ rpc }) => rpc.path)).toEqual(['/line\nbreak.txt', long]);
  });

  it('starts no drive bridge, and so no journal recovery, before the helper accepted the mount', async () => {
    const opened: string[] = [];
    const router = createDriveRouter({
      loadDrives: async () => [
        { id: A, name: 'A' },
        { id: B, name: 'B' },
      ],
      openBridge: async (driveId) => {
        opened.push(driveId);
        return { request: async () => ({}), close: async () => {} };
      },
      capabilities,
    });
    await router.drives();
    expect(opened).toEqual([]);
    router.activate();
    await new Promise((resolveTick) => setImmediate(resolveTick));
    expect(opened).toEqual([A, B]);
  });

  it('hides every drive and reports access revoked on 401, unlike a network error', async () => {
    let error: unknown;
    let clock = 0;
    const onRevoked = vi.fn();
    const router = createDriveRouter({
      loadDrives: async () => {
        if (error) throw error;
        return [{ id: A, name: 'A' }];
      },
      openBridge: async () => ({ request: async () => ({}), close: async () => {} }),
      capabilities,
      now: () => clock,
      onRevoked,
    });
    await router.drives();
    error = new TypeError('fetch failed');
    clock += 60_000;
    expect(await router.drives()).toHaveLength(1);
    expect(onRevoked).not.toHaveBeenCalled();
    error = Object.assign(new Error('API key revoked.'), { status: 401 });
    clock += 60_000;
    expect(await router.drives()).toEqual([]);
    expect(onRevoked).toHaveBeenCalledOnce();
  });

  it('shows drives that appear and hides drives that disappear on refresh', async () => {
    const { router, setDrives, advance, onChange, closed, onDropped } = setup([
      { id: A, name: 'A' },
      { id: B, name: 'B' },
    ]);
    await router.request({ id: 1, op: 'list', path: '/' });
    await router.request({ id: 2, op: 'openWrite', path: `/${B}/a.txt` });
    setDrives([
      { id: A, name: 'A' },
      { id: C, name: 'C' },
    ]);
    // Cached until the refresh interval passes.
    expect(
      ((await router.request({ id: 3, op: 'list', path: '/' })) as { entries: unknown[] }).entries,
    ).toHaveLength(2);
    advance(30_000);
    const listed = (await router.request({ id: 4, op: 'list', path: '/' })) as {
      entries: Array<{ driveId: string }>;
    };
    expect(listed.entries.map((entry) => entry.driveId)).toEqual([A, C]);
    expect(onChange).toHaveBeenCalledOnce();
    expect(await router.request({ id: 5, op: 'stat', path: `/${B}/a.txt` })).toMatchObject({
      errno: 'ENOENT',
    });
    // B's open upload can still finish; then B's bridge, key and caches are let go.
    expect(closed).toEqual([]);
    expect(await router.request({ id: 6, op: 'finalizeWrite', handleId: `${B}.h1` })).toMatchObject(
      { ok: true },
    );
    await new Promise((resolveTick) => setImmediate(resolveTick));
    expect(closed).toEqual([B]);
    expect(onDropped).toHaveBeenCalledWith(B);
    await router.close();
    expect(closed.sort()).toEqual([A, B, C]);
  });

  it('waits for a hidden drive to close before opening it again, and then keeps its key', async () => {
    let drives: MountDrive[] = [{ id: A, name: 'A' }];
    let clock = 0;
    let finishClose = () => {};
    const log: string[] = [];
    const router = createDriveRouter({
      loadDrives: async () => drives,
      openBridge: async () => {
        log.push('open');
        return {
          request: async (input) => ({ id: (input as { id: number }).id, ok: true }),
          close: () =>
            new Promise<void>((resolveClose) => {
              log.push('closing');
              finishClose = () => {
                log.push('closed');
                resolveClose();
              };
            }),
        };
      },
      capabilities,
      now: () => clock,
      onDropped: () => log.push('dropped'),
    });
    const refresh = async () => {
      clock += 60_000;
      await router.drives();
      await new Promise((resolveTick) => setImmediate(resolveTick));
    };
    router.activate();
    await refresh();
    drives = [];
    await refresh();
    drives = [{ id: A, name: 'A' }];
    await refresh();
    // Two bridges for one drive would both recover and upload the same journal.
    expect(log).toEqual(['open', 'closing']);
    finishClose();
    expect(await router.request({ id: 1, op: 'list', path: `/${A}` })).toMatchObject({ ok: true });
    // The drive is shown again, so its key must not be forgotten.
    expect(log).toEqual(['open', 'closing', 'closed', 'open']);
  });

  it('closes a hidden drive even when an open finished after it was first hidden', async () => {
    let drives: MountDrive[] = [{ id: A, name: 'A' }];
    let clock = 0;
    let finishOpen = () => {};
    const closed: string[] = [];
    const router = createDriveRouter({
      loadDrives: async () => drives,
      openBridge: async (driveId) => ({
        request: async (input) => {
          await new Promise<void>((resolveOpen) => (finishOpen = resolveOpen));
          return { id: (input as { id: number }).id, ok: true, handleId: 'h1' };
        },
        close: async () => void closed.push(driveId),
      }),
      capabilities,
      now: () => clock,
    });
    const show = async (next: MountDrive[]) => {
      drives = next;
      clock += 60_000;
      await router.drives();
      await new Promise((resolveTick) => setImmediate(resolveTick));
    };
    router.activate();
    await show(drives);
    const opening = router.request({ id: 1, op: 'openWrite', path: `/${A}/a.txt` });
    await new Promise((resolveTick) => setImmediate(resolveTick));
    await show([]);
    finishOpen();
    await opening;
    expect(closed).toEqual([A]);
    await show([{ id: A, name: 'A' }]);
    await show([]);
    // The handle of the first bridge must not keep the second one, with its key, open forever.
    expect(closed).toEqual([A, A]);
  });

  it('keeps the last drive list when a refresh fails', async () => {
    let fail = false;
    let clock = 0;
    const router = createDriveRouter({
      loadDrives: async () => {
        if (fail) throw new Error('offline');
        return [{ id: A, name: 'A' }];
      },
      openBridge: async () => ({ request: async () => ({}), close: async () => {} }),
      capabilities,
      now: () => clock,
    });
    await router.request({ id: 1, op: 'list', path: '/' });
    fail = true;
    clock += 60_000;
    expect(await router.request({ id: 2, op: 'list', path: '/' })).toMatchObject({
      entries: [{ driveId: A }],
    });
  });
});

describe('Finder Trash across drives', () => {
  const withTrash = {
    ...capabilities,
    trash: true,
    ops: [...capabilities.ops, 'trash', 'restore'],
  };

  function trashRouter() {
    const requests: Array<{ driveId: string; rpc: Record<string, unknown> }> = [];
    const opened: Array<{ driveId: string; trash: unknown }> = [];
    const pages: Record<string, Record<string, { paths: string[]; next: string | null }>> = {
      [A]: {
        start: { paths: ['/a1.txt'], next: 'a-secret-2' },
        'a-secret-2': { paths: ['/docs/a2.txt'], next: null },
      },
      [B]: { start: { paths: ['/b1.txt'], next: null } },
    };
    const router = createDriveRouter({
      loadDrives: async () => [
        { id: A, name: 'A' },
        { id: B, name: 'B' },
        { id: C, name: 'C' },
      ],
      openBridge: async (driveId, driveCaps) => {
        opened.push({ driveId, trash: driveCaps.trash });
        return {
          async request(input) {
            const rpc = input as Record<string, unknown>;
            requests.push({ driveId, rpc });
            if (rpc.op === 'trash') {
              const page = pages[driveId]![(rpc.cursor as string | undefined) ?? 'start']!;
              return {
                id: rpc.id,
                ok: true,
                entries: page.paths.map((path) => ({
                  name: path.split('/').pop(),
                  path,
                  kind: 'file',
                })),
                nextCursor: page.next,
              };
            }
            if (rpc.op === 'restore')
              return { id: rpc.id, ok: true, entry: { path: rpc.path, versionId: rpc.versionId } };
            return { id: rpc.id, ok: true };
          },
          close: async () => {},
        };
      },
      capabilities,
      // C's server cannot restore a pinned version: Trash stays off for C only.
      driveCapabilities: async (driveId) => (driveId === C ? capabilities : withTrash),
    });
    router.activate();
    return { router, requests, opened };
  }

  it('reports Trash per drive, off only where the probe failed', async () => {
    const { router, opened } = trashRouter();
    expect(await router.request({ id: 1, op: 'capabilities' })).toMatchObject({
      capabilities: { trash: true, driveCapabilities: withTrash, trashOffDriveIds: [C] },
    });
    await new Promise((resolveTick) => setImmediate(resolveTick));
    expect(opened).toEqual([
      { driveId: A, trash: true },
      { driveId: B, trash: true },
      { driveId: C, trash: undefined },
    ]);
  });

  it('merges the trash of every drive under /<driveId> with opaque page tokens', async () => {
    const { router, requests } = trashRouter();
    const paths: string[] = [];
    const tokens: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = (await router.request({
        id: page,
        op: 'trash',
        ...(cursor ? { cursor } : {}),
      })) as {
        entries: Array<{ path: string }>;
        nextCursor: string | null;
      };
      paths.push(...result.entries.map((entry) => entry.path));
      if (!result.nextCursor) break;
      tokens.push(result.nextCursor);
      cursor = result.nextCursor;
    }
    expect(paths).toEqual([`/${A}/a1.txt`, `/${A}/docs/a2.txt`, `/${B}/b1.txt`]);
    expect(tokens.some((token) => token.includes('secret'))).toBe(false);
    expect(
      requests.filter(({ rpc }) => rpc.op === 'trash').map(({ driveId }) => driveId),
    ).not.toContain(C);
    expect(await router.request({ id: 9, op: 'trash', cursor: 'a-secret-2' })).toMatchObject({
      ok: false,
      errno: 'ESTALE',
    });
  });

  it('puts a file back in its own drive with the pinned version', async () => {
    const { router, requests } = trashRouter();
    const version = '22222222-2222-4222-8222-222222222222';
    expect(
      await router.request({ id: 1, op: 'restore', path: `/${B}/docs/b.txt`, versionId: version }),
    ).toMatchObject({ ok: true, entry: { path: `/${B}/docs/b.txt`, versionId: version } });
    expect(requests.at(-1)).toMatchObject({
      driveId: B,
      rpc: { op: 'restore', path: '/docs/b.txt', versionId: version },
    });
    expect(
      await router.request({ id: 2, op: 'restore', path: '/b.txt', versionId: version }),
    ).toMatchObject({
      errno: 'EROFS',
    });
  });
});

describe('legacy location cleanup', () => {
  const scope = (credential: string) => (driveId: string) => `${credential}-${driveId}`;
  async function journal(root: string, folder: string) {
    await mkdir(join(root, folder, '.locks'), { recursive: true });
    await writeFile(join(root, folder, `${C}.json`), '{}');
  }

  it('finds pending uploads of the current credential and keeps nothing else back', async () => {
    const root = await tempDir();
    expect(await pendingWriteback(join(root, 'missing'), scope('now'), [A])).toEqual({
      pendingDriveIds: [],
      keepAll: false,
    });
    await mkdir(join(root, 'now-' + B, '.locks'), { recursive: true });
    await journal(root, `now-${A}`);
    expect(await pendingWriteback(root, scope('now'), [A, B])).toEqual({
      pendingDriveIds: [A],
      keepAll: false,
    });
  });

  it.each([
    ['a rotated API credential', `old-${A}`, [A]],
    ['a drive whose key was removed', `now-${B}`, [A]],
    ['another account or origin', 'elsewhere', [A, B]],
  ])('keeps every old location for a journal from %s', async (_label, folder, known) => {
    const root = await tempDir();
    await journal(root, folder);
    expect(await pendingWriteback(root, scope('now'), known)).toEqual({
      pendingDriveIds: [],
      keepAll: true,
    });
  });

  async function fakeHelper(script: string) {
    const path = join(await tempDir(), 'helper');
    await writeFile(path, `#!/bin/sh\n${script}\n`);
    await chmod(path, 0o755);
    return path;
  }

  it('returns undefined with the released 0.3.1 helper, which only knows connect', async () => {
    const helper = await fakeHelper(
      `echo "Agent Drive Finder could not connect (unsupported-command [bootstrap:1])." >&2; exit 1`,
    );
    expect(await tidyLegacyFinderLocations({ helper, pendingDriveIds: [] })).toBeUndefined();
  });

  it('passes pending drives to the helper and reads its report line by line', async () => {
    const dir = await tempDir();
    const helper = await fakeHelper(
      [
        `[ "$1" = tidy ] || exit 2; cat > "${dir}/input"`,
        `echo '{"event":"kept","driveId":"${A}"}'`,
        `echo '{"event":"removed","driveId":"${B}","preservedPath":"/p"}'`,
        `echo '{"event":"removed","driveId":"${C}"}'`,
        `echo '{"event":"busy","driveId":"${C}"}'`,
        `echo '{"event":"done"}'`,
      ].join('\n'),
    );
    const report = await tidyLegacyFinderLocations({ helper, pendingDriveIds: [A] });
    expect(report).toEqual({
      removed: 2,
      failed: 0,
      busy: 1,
      preservedPaths: ['/p'],
      keptForPendingUploads: [A],
      incomplete: false,
    });
    const { readFile } = await import('node:fs/promises');
    expect(JSON.parse(await readFile(join(dir, 'input'), 'utf8'))).toEqual({
      pendingDriveIds: [A],
      keepAll: false,
    });
    expect(describeTidyReport(report!, new Map([[A, 'Notes']]))).toEqual([
      'Tidied up 2 old Agent Drive locations.',
      'macOS kept changes from an old location that had not synced yet in /p.',
      'Kept the old location for Notes until its pending uploads finish; run `agent-drive mount` again later.',
    ]);
    expect(
      describeTidyReport({
        removed: 0,
        failed: 0,
        busy: 0,
        preservedPaths: [],
        keptForPendingUploads: [],
        incomplete: false,
      }),
    ).toEqual([]);
  });

  it('keeps preserved locations reported before the helper stalled', async () => {
    const helper = await fakeHelper(
      `echo '{"event":"removed","driveId":"${B}","preservedPath":"/kept"}'; exec sleep 30`,
    );
    const report = await tidyLegacyFinderLocations({
      helper,
      pendingDriveIds: [],
      // Must outlast helper startup: a new script can take about 1 s to start on a busy Mac.
      idleTimeoutMs: 3_000,
    });
    expect(report).toMatchObject({ removed: 1, preservedPaths: ['/kept'], incomplete: true });
    expect(describeTidyReport(report!).at(-1)).toContain('stopped before it finished');
  }, 10_000);
});

describe('drive folder dates', () => {
  it('uses the drive creation time and never 0', async () => {
    const created = Date.parse('2026-03-04T05:06:07.000Z');
    const before = Date.now();
    const router = createDriveRouter({
      loadDrives: async () => [
        { id: A, name: 'A', mtimeMs: created },
        { id: B, name: 'B' },
      ],
      openBridge: async () => ({ request: async () => ({}), close: async () => {} }),
      capabilities,
    });
    const listed = (await router.request({ id: 1, op: 'list', path: '/' })) as {
      entries: Array<{ driveId: string; mtimeMs: number }>;
    };
    expect(listed.entries.find((entry) => entry.driveId === A)?.mtimeMs).toBe(created);
    expect(listed.entries.find((entry) => entry.driveId === B)?.mtimeMs).toBeGreaterThanOrEqual(
      before,
    );
    const stat = (await router.request({ id: 2, op: 'stat', path: `/${B}` })) as {
      entry: { mtimeMs: number };
    };
    expect(stat.entry.mtimeMs).toBeGreaterThanOrEqual(before);
    const root = (await router.request({ id: 3, op: 'stat', path: '/' })) as {
      entry: { mtimeMs: number };
    };
    expect(root.entry.mtimeMs).toBeGreaterThanOrEqual(before);
  });

  it('reads the creation time from the drives API', async () => {
    const drives = await loadMountDrives({
      client: {
        whoami: async () => ({ driveIds: null }),
        listDrives: async () => ({
          items: [
            { id: A, name: 'A', created_at: '2026-03-04T05:06:07.000Z' },
            { id: B, name: 'B', created_at: 'not a date' },
          ],
          nextCursor: null,
        }),
      },
      driveIds: async () => [A, B],
      namesPath: join(await tempDir(), 'names.json'),
    });
    expect(drives).toEqual([
      { id: A, name: 'A', mtimeMs: Date.parse('2026-03-04T05:06:07.000Z') },
      { id: B, name: 'B' },
    ]);
  });
});

describe('loadMountDrives', () => {
  it('shows drives with a saved key that the API key may read, by console name', async () => {
    const namesPath = join(await tempDir(), 'mount-drive-names.json');
    const client = {
      whoami: async () => ({ driveIds: [A, B] }),
      listDrives: async () => ({
        items: [
          { id: A, name: 'Notes' },
          { id: B, name: 'free-pi Claude Code' },
        ],
        nextCursor: null,
      }),
    };
    const drives = await loadMountDrives({ client, driveIds: async () => [A, B, C], namesPath });
    expect(drives).toEqual([
      { id: B, name: 'free-pi Claude Code' },
      { id: A, name: 'Notes' },
    ]);
    // Offline next time: folders keep their saved names.
    const offline = await loadMountDrives({
      client: {
        whoami: client.whoami,
        listDrives: async () => {
          throw new Error('offline');
        },
      },
      driveIds: async () => [A, B],
      namesPath,
    });
    expect(offline).toEqual(drives);
  });
});
