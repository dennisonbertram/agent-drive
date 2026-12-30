import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentDriveClient, Page } from './client.js';
import {
  collectAllPages,
  IncompleteListingError,
  pullDirectory,
  removeRecursive,
  safeRelativeDestination,
} from './cli-workflows.js';

// Lets a test stand in for a filesystem without inode numbers, or make lstat fail for a path.
const lstatHooks = vi.hoisted(() => ({
  noInodes: false,
  failOnce: undefined as string | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (async (path: string, options?: { bigint?: boolean }) => {
      if (lstatHooks.failOnce !== undefined && path.endsWith(lstatHooks.failOnce)) {
        lstatHooks.failOnce = undefined;
        throw Object.assign(new Error('EIO: lstat'), { code: 'EIO' });
      }
      const info = await actual.lstat(path, options as never);
      if (lstatHooks.noInodes && info.isFile())
        Object.defineProperty(info, 'ino', { value: options?.bigint ? 0n : 0 });
      return info;
    }) as typeof actual.lstat,
  };
});

type ListedItem = { path: string };
type FetchPage = (cursor?: string) => Promise<Page<ListedItem>>;

const win32Ops = {
  resolve: win32.resolve,
  relative: win32.relative,
  isAbsolute: win32.isAbsolute,
  sep: win32.sep,
};

function streamFor(remotePath: string, bytes: Uint8Array = new TextEncoder().encode('data')) {
  return {
    version: { id: `version-${remotePath}`, path: remotePath },
    plaintextBytes: bytes.byteLength,
    plaintext: (async function* () {
      yield bytes;
    })(),
    cancel: async () => undefined,
  };
}

function fakeClient(
  fetchPage: FetchPage,
  handlers: {
    onGetStream?: (remotePath: string, call: number) => Promise<void> | void;
    getStreamBytes?: (remotePath: string) => Uint8Array;
  } = {},
) {
  const calls = { list: 0, getStream: 0, del: 0 };
  const deleted: string[] = [];
  const client = {
    list: async (_driveId: string, _prefix?: string, _limit?: number, cursor?: string) => {
      calls.list += 1;
      return fetchPage(cursor);
    },
    getStream: async (_driveId: string, remotePath: string) => {
      calls.getStream += 1;
      await handlers.onGetStream?.(remotePath, calls.getStream);
      return streamFor(remotePath, handlers.getStreamBytes?.(remotePath));
    },
    delete: async (_driveId: string, remotePath: string) => {
      calls.del += 1;
      deleted.push(remotePath);
      return {};
    },
  } as unknown as AgentDriveClient;
  return { client, calls, deleted };
}

function pageOf(paths: string[], nextCursor: string | null = null): Page<ListedItem> {
  return { items: paths.map((path) => ({ path })), nextCursor };
}

async function tempDir() {
  return mkdtemp(join(await realpath(tmpdir()), 'agent-drive-cli-'));
}

describe('collectAllPages', () => {
  it('collects every page and reports a bounded listing as truncated', async () => {
    const fetchPage = vi.fn(async (cursor?: string) =>
      cursor === undefined ? pageOf(['/a'], '1') : pageOf(['/b'], null),
    );
    const all = await collectAllPages(fetchPage);
    expect(all.items.map((item) => item.path)).toEqual(['/a', '/b']);
    expect(all.truncated).toBeUndefined();

    const bounded = await collectAllPages(async () => pageOf(['/x'], 'again'), { maxPages: 2 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.nextCursor).toBe('again');
  });

  it('raises a stable incomplete-inventory error when a cursor repeats', async () => {
    const fetchPage = vi.fn(async () => pageOf(['/a'], 'loop'));
    await expect(collectAllPages(fetchPage)).rejects.toBeInstanceOf(IncompleteListingError);
    await expect(collectAllPages(fetchPage)).rejects.toThrow(/cursor|incomplete/iu);
  });
});

describe('pullDirectory destination safety', () => {
  const remoteListing = () => async () => pageOf(['/docs/a.txt', '/docs/sub/b.txt']);

  it('downloads a nested inventory into an ordinary missing destination', async () => {
    const root = await tempDir();
    try {
      const localDir = join(root, 'backup', 'nested');
      const { client, calls } = fakeClient(remoteListing());
      const result = await pullDirectory(client, 'drive', '/docs', localDir);
      expect(result).toMatchObject({ downloaded: 2, failed: 0 });
      expect(calls.getStream).toBe(2);
      await expect(readFile(join(localDir, 'a.txt'), 'utf8')).resolves.toBe('data');
      await expect(readFile(join(localDir, 'sub', 'b.txt'), 'utf8')).resolves.toBe('data');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps dry-run read-only and reports the plan without creating the destination', async () => {
    const root = await tempDir();
    try {
      const localDir = join(root, 'planned');
      const { client, calls } = fakeClient(remoteListing());
      const result = await pullDirectory(client, 'drive', '/docs', localDir, { dryRun: true });
      expect(result.dryRun).toBe(true);
      expect(result.wouldDownload).toEqual(['/docs/a.txt', '/docs/sub/b.txt']);
      expect(calls.getStream).toBe(0);
      await expect(lstat(localDir)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a destination root that is itself a symlink before listing or downloading',
    async () => {
      const root = await tempDir();
      try {
        const real = join(root, 'real');
        await mkdir(real);
        const link = join(root, 'link');
        await symlink(real, link);
        const { client, calls } = fakeClient(remoteListing());
        await expect(pullDirectory(client, 'drive', '/docs', link)).rejects.toThrow(/symlink/iu);
        expect(calls.list).toBe(0);
        expect(calls.getStream).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a missing destination root below a symlinked ancestor',
    async () => {
      const root = await tempDir();
      try {
        const target = join(root, 'target');
        await mkdir(target);
        const link = join(root, 'link');
        await symlink(target, link);
        const { client, calls } = fakeClient(remoteListing());
        await expect(pullDirectory(client, 'drive', '/docs', join(link, 'fresh'))).rejects.toThrow(
          /symlink/iu,
        );
        expect(calls.list).toBe(0);
        expect(calls.getStream).toBe(0);
        await expect(lstat(join(target, 'fresh'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'resolves an existing destination through a symlinked ancestor to its canonical root',
    async () => {
      const root = await tempDir();
      try {
        const target = join(root, 'target');
        const existing = join(target, 'existing');
        await mkdir(existing, { recursive: true });
        const link = join(root, 'link');
        await symlink(target, link);
        const { client } = fakeClient(remoteListing());
        const result = await pullDirectory(client, 'drive', '/docs', join(link, 'existing'));
        expect(result).toMatchObject({ downloaded: 2 });
        await expect(readFile(join(existing, 'a.txt'), 'utf8')).resolves.toBe('data');
        await expect(lstat(join(link, 'existing', 'a.txt'))).resolves.toBeTruthy();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses to publish when a destination directory is replaced by a symlink mid-pull',
    async () => {
      const root = await tempDir();
      try {
        const outside = join(root, 'outside');
        await mkdir(outside);
        const localDir = join(root, 'backup');
        const sub = join(localDir, 'sub');
        await mkdir(sub, { recursive: true });
        let swapped = false;
        const fetchPage = async () => pageOf(['/docs/sub/b.txt']);
        const { client, calls } = fakeClient(fetchPage, {
          onGetStream: async () => {
            if (swapped) return;
            swapped = true;
            await rm(sub, { recursive: true });
            await symlink(outside, sub);
          },
        });
        const result = await pullDirectory(client, 'drive', '/docs', localDir);
        expect(result).toMatchObject({
          failed: 1,
          errors: [{ path: '/docs/sub/b.txt' }],
        });
        // Neither the published file nor a plaintext temp may appear outside.
        await expect(lstat(join(outside, 'b.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readdir(outside)).toEqual([]);
        expect(calls.getStream).toBeGreaterThan(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails and writes nothing outside when the root is renamed and replaced by a symlink mid-pull',
    async () => {
      const root = await tempDir();
      try {
        const outside = join(root, 'outside');
        await mkdir(outside);
        const localDir = join(root, 'backup');
        await mkdir(localDir);
        const moved = join(root, 'backup-moved');
        let swapped = false;
        const { client, calls } = fakeClient(async () => pageOf(['/docs/b.txt']), {
          onGetStream: async () => {
            if (swapped) return;
            swapped = true;
            await rename(localDir, moved);
            await symlink(outside, localDir);
          },
        });
        const result = await pullDirectory(client, 'drive', '/docs', localDir);
        expect(result).toMatchObject({ downloaded: 0, failed: 1 });
        // Neither the published file nor a plaintext temp may appear outside,
        // and the original (moved) directory must stay untouched as well.
        await expect(lstat(join(outside, 'b.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(lstat(join(moved, 'b.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readdir(outside)).toEqual([]);
        expect(calls.getStream).toBe(1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('fails when the root is renamed and replaced by a different real directory mid-pull', async () => {
    const root = await tempDir();
    try {
      const localDir = join(root, 'backup');
      await mkdir(localDir);
      const moved = join(root, 'backup-moved');
      let swapped = false;
      const { client } = fakeClient(async () => pageOf(['/docs/b.txt']), {
        onGetStream: async () => {
          if (swapped) return;
          swapped = true;
          await rename(localDir, moved);
          await mkdir(localDir);
        },
      });
      const result = await pullDirectory(client, 'drive', '/docs', localDir);
      // A same-path replacement is a different directory object: the snapshot
      // identity must reject it even though the canonical path string is unchanged.
      expect(result).toMatchObject({ downloaded: 0, failed: 1 });
      expect(await readdir(localDir)).toEqual([]);
      await expect(lstat(join(moved, 'b.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails when an initially missing destination root is replaced by another directory after the first file publishes', async () => {
    const root = await tempDir();
    try {
      const localDir = join(root, 'fresh-backup');
      const moved = join(root, 'fresh-backup-moved');
      let swapped = false;
      const { client } = fakeClient(async () => pageOf(['/docs/a.txt', '/docs/b.txt']), {
        onGetStream: async (remotePath) => {
          if (remotePath !== '/docs/b.txt' || swapped) return;
          swapped = true;
          await rename(localDir, moved);
          await mkdir(localDir);
        },
      });
      const result = await pullDirectory(client, 'drive', '/docs', localDir);
      expect(result).toMatchObject({
        downloaded: 1,
        failed: 1,
        errors: [{ path: '/docs/b.txt' }],
      });
      await expect(readFile(join(moved, 'a.txt'), 'utf8')).resolves.toBe('data');
      await expect(lstat(join(moved, 'b.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(localDir)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'fails before creating a missing root when its existing ancestor is replaced during pagination',
    async () => {
      const root = await tempDir();
      try {
        const outside = join(root, 'outside');
        await mkdir(outside);
        const ancestor = join(root, 'ancestor');
        await mkdir(ancestor);
        const moved = join(root, 'ancestor-moved');
        // 'dest' does not exist yet: the confinement anchor is 'ancestor'.
        const localDir = join(ancestor, 'dest');
        let swapped = false;
        const fetchPage = async () => {
          if (!swapped) {
            swapped = true;
            await rename(ancestor, moved);
            await symlink(outside, ancestor);
          }
          return pageOf(['/docs/b.txt']);
        };
        const { client, calls } = fakeClient(fetchPage);
        await expect(pullDirectory(client, 'drive', '/docs', localDir)).rejects.toThrow(
          /destination root was replaced/iu,
        );
        // No directory or file may be created through the replacement —
        // neither inside the symlink target nor at the original location.
        expect(await readdir(outside)).toEqual([]);
        await expect(lstat(join(outside, 'dest'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readdir(moved)).toEqual([]);
        expect(calls.getStream).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe('pullDirectory listing completeness', () => {
  it('fails without downloading when the remote listing is truncated', async () => {
    const root = await tempDir();
    try {
      let n = 0;
      const fetchPage = async () => {
        n += 1;
        return pageOf([`/docs/f${n}.txt`], String(n + 1));
      };
      const { client, calls } = fakeClient(fetchPage);
      await expect(
        pullDirectory(client, 'drive', '/docs', join(root, 'out')),
      ).rejects.toBeInstanceOf(IncompleteListingError);
      expect(calls.getStream).toBe(0);
      await expect(lstat(join(root, 'out'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails without downloading when the remote listing cursor repeats', async () => {
    const root = await tempDir();
    try {
      const fetchPage = async () => pageOf(['/docs/a.txt'], 'loop');
      const { client, calls } = fakeClient(fetchPage);
      await expect(
        pullDirectory(client, 'drive', '/docs', join(root, 'out')),
      ).rejects.toBeInstanceOf(IncompleteListingError);
      expect(calls.getStream).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails a dry-run pull on incomplete inventory instead of presenting a plan', async () => {
    const root = await tempDir();
    try {
      const fetchPage = async () => pageOf(['/docs/a.txt'], 'loop');
      const { client } = fakeClient(fetchPage);
      await expect(
        pullDirectory(client, 'drive', '/docs', join(root, 'out'), { dryRun: true }),
      ).rejects.toBeInstanceOf(IncompleteListingError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('removeRecursive listing completeness', () => {
  it('deletes nothing on a truncated listing, even with --yes', async () => {
    let n = 0;
    const fetchPage = async () => {
      n += 1;
      return pageOf([`/docs/f${n}.txt`], String(n + 1));
    };
    const { client, calls } = fakeClient(fetchPage);
    await expect(removeRecursive(client, 'drive', '/docs', { yes: true })).rejects.toBeInstanceOf(
      IncompleteListingError,
    );
    expect(calls.del).toBe(0);
  });

  it('deletes nothing on a repeated cursor, even with --yes', async () => {
    const fetchPage = async () => pageOf(['/docs/a.txt', '/docs/b.txt'], 'loop');
    const { client, calls, deleted } = fakeClient(fetchPage);
    await expect(removeRecursive(client, 'drive', '/docs', { yes: true })).rejects.toBeInstanceOf(
      IncompleteListingError,
    );
    expect(calls.del).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('reports incomplete inventory as failure in dry-run instead of a plan', async () => {
    const fetchPage = async () => pageOf(['/docs/a.txt'], 'loop');
    const { client, calls } = fakeClient(fetchPage);
    await expect(
      removeRecursive(client, 'drive', '/docs', { dryRun: true }),
    ).rejects.toBeInstanceOf(IncompleteListingError);
    expect(calls.del).toBe(0);
  });

  it('still requires confirmation for a complete listing over the threshold', async () => {
    const paths = Array.from({ length: 101 }, (_, i) => `/docs/f${i}.txt`);
    const { client, calls } = fakeClient(async () => pageOf(paths));
    await expect(removeRecursive(client, 'drive', '/docs')).rejects.toThrow(/--yes/iu);
    expect(calls.del).toBe(0);
  });

  it('deletes a complete nested inventory and reports per-file failures', async () => {
    const pages = [
      pageOf(['/docs/a.txt', '/docs/sub'], '1'),
      pageOf(['/docs/sub/b.txt', '/docs/sub/c.txt'], null),
    ];
    const { client, deleted } = fakeClient(async (cursor) =>
      cursor === undefined ? pages[0]! : pages[1]!,
    );
    const result = await removeRecursive(client, 'drive', '/docs', { yes: true });
    expect(result).toMatchObject({ deleted: 4, failed: 0 });
    expect(deleted).toEqual(['/docs/a.txt', '/docs/sub', '/docs/sub/b.txt', '/docs/sub/c.txt']);
  });
});

describe('safeRelativeDestination Windows path matrix', () => {
  const root = 'C:\\backups\\photos';

  it('accepts ordinary nested remote paths on Windows', () => {
    expect(safeRelativeDestination(root, '/photos/a/b.txt', '/photos', win32Ops)).toBe(
      'C:\\backups\\photos\\a\\b.txt',
    );
    expect(safeRelativeDestination(root, '/x.txt', '/', win32Ops)).toBe(
      'C:\\backups\\photos\\x.txt',
    );
  });

  it.each([
    ['dot-dot escape', '/../evil.txt', '/'],
    ['nested dot-dot', '/a/../../evil.txt', '/'],
    ['backslash separator', '/a\\b.txt', '/'],
    ['drive-relative segment', '/a/C:evil.txt', '/'],
    ['drive-absolute segment', '/C:/Windows/system32', '/'],
    ['NTFS alternate data stream', '/file.txt:secret', '/'],
    ['UNC-style segment', '/\\\\server\\share\\x', '/'],
    ['reserved device name CON', '/CON.txt', '/'],
    ['reserved device name aux', '/dir/aux', '/'],
    ['reserved device name NUL', '/NUL', '/'],
    ['reserved COM port', '/com1/log.txt', '/'],
    ['reserved LPT port', '/dir/lpt9.dat', '/'],
    ['reserved name with trailing dot', '/con ./x', '/'],
    ['dots-only segment', '/.../x', '/'],
    ['spaces-only segment', '/   /x', '/'],
  ])('rejects %s', (_label, remotePath, prefix) => {
    expect(() => safeRelativeDestination(root, remotePath, prefix, win32Ops)).toThrow(
      /unsafe|escap|Refusing/iu,
    );
  });

  it('keeps every accepted Windows destination beneath the root', () => {
    const accepted = [
      ['/photos/report final.v2.tar.gz', '/photos'],
      ['/photos/sub dir/file name.txt', '/photos'],
      ['/a-b_c.d/e', '/'],
    ] as const;
    for (const [remotePath, prefix] of accepted) {
      const target = safeRelativeDestination(root, remotePath, prefix, win32Ops);
      const rel = win32Ops.relative(root, target);
      expect(rel.startsWith('..')).toBe(false);
      expect(win32Ops.isAbsolute(rel)).toBe(false);
    }
  });

  it('documents that a cross-drive relative result is absolute and rejected', () => {
    // win32.relative across drives returns the absolute target; the escape guard
    // must treat that as unsafe even though no remote segment can inject a drive.
    const crossDrive = win32Ops.relative('C:\\backups', 'D:\\other');
    expect(win32Ops.isAbsolute(crossDrive)).toBe(true);
    expect(() =>
      safeRelativeDestination('C:\\backups', '/photos/a.txt', '/photos', {
        ...win32Ops,
        resolve: () => 'D:\\other\\a.txt',
      }),
    ).toThrow(/escap|Refusing/iu);
  });
});

describe('pull interrupted while listing', () => {
  it('passes the signal to every page and reports nothing, also for a dry run', async () => {
    const root = await tempDir();
    try {
      const controller = new AbortController();
      const reason = new Error('interrupted');
      const signals: unknown[] = [];
      const client = {
        list: async (...args: Parameters<AgentDriveClient['list']>) => {
          signals.push(args[5]);
          if (args[3] === undefined) return pageOf(['/a.txt'], 'next');
          controller.abort(reason);
          return pageOf(['/b.txt']);
        },
      } as unknown as AgentDriveClient;
      await expect(
        pullDirectory(client, 'drive', '/', root, { dryRun: true, signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(signals).toEqual([controller.signal, controller.signal]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('pull onto a filesystem that treats two remote names as one', () => {
  it.each([
    ['', () => undefined],
    [' without inode numbers', () => (lstatHooks.noInodes = true)],
    [' when the check itself fails', () => (lstatHooks.failOnce = '/A.txt')],
  ])('keeps the first file and reports the second as failed%s', async (_name, arrange) => {
    const root = await tempDir();
    try {
      arrange();
      const { client } = fakeClient(async () => pageOf(['/a.txt', '/m.txt', '/A.txt']), {
        getStreamBytes: (path) => new TextEncoder().encode(path),
        onGetStream: async (path) => {
          // A second name for the inode written as a.txt, as a case-insensitive disk shows it.
          if (path === '/m.txt')
            await link(join(root, 'a.txt'), join(root, 'A.txt')).catch(() => undefined);
        },
      });
      const result = await pullDirectory(client, 'drive', '/', root, { overwrite: true });
      expect(result).toMatchObject({ downloaded: 2, failed: 1, errors: [{ path: '/A.txt' }] });
      expect(await readFile(join(root, 'A.txt'), 'utf8')).toBe('/a.txt');
    } finally {
      lstatHooks.noInodes = false;
      lstatHooks.failOnce = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });
});
