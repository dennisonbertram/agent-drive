import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Simulate a platform/filesystem where O_NOFOLLOW is unavailable: publication
// must remain atomic through the private temp file plus rename/link publish.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    constants: { ...actual.constants, O_NOFOLLOW: undefined },
  };
});

const { writeFileSafely } = await import('./safe-write.js');

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'agent-drive-safe-write-'));
  directories.push(directory);
  return directory;
}

describe('writeFileSafely without O_NOFOLLOW', () => {
  it('publishes a complete file atomically', async () => {
    const directory = await fixture();
    const target = join(directory, 'bundle.json');
    await writeFileSafely(target, '{"complete":true}\n', { mode: 0o600, overwrite: false });
    await expect(readFile(target, 'utf8')).resolves.toBe('{"complete":true}\n');
    // No temporary file is left behind under any visible name.
    expect((await readdir(directory)).sort()).toEqual(['bundle.json']);
  });

  it('fails with EEXIST instead of overwriting when overwrite is false', async () => {
    const directory = await fixture();
    const target = join(directory, 'existing.txt');
    await writeFile(target, 'original', { mode: 0o600 });
    await expect(
      writeFileSafely(target, 'replacement', { mode: 0o600, overwrite: false }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(readFile(target, 'utf8')).resolves.toBe('original');
  });

  it('replaces through rename only when overwrite is requested', async () => {
    const directory = await fixture();
    const target = join(directory, 'config.json');
    await writeFile(target, 'old', { mode: 0o600 });
    await writeFileSafely(target, 'new', { mode: 0o600, overwrite: true });
    await expect(readFile(target, 'utf8')).resolves.toBe('new');
  });

  it('refuses to write through a symlink at the destination', async () => {
    const directory = await fixture();
    const outside = join(directory, 'outside.txt');
    await writeFile(outside, 'keep', { mode: 0o600 });
    const target = join(directory, 'link.txt');
    await symlink(outside, target);
    await expect(writeFileSafely(target, 'data', { mode: 0o600, overwrite: true })).rejects.toThrow(
      /symlink/u,
    );
    await expect(readFile(outside, 'utf8')).resolves.toBe('keep');
  });
});
