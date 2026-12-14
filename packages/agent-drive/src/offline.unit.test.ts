import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from './config.js';
import {
  changeOfflinePath,
  mergeOfflinePaths,
  normalizeOfflinePath,
  offlinePathsFor,
  offlineRevision,
  withOfflinePaths,
} from './offline.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function useConfig(contents?: unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-offline-'));
  dirs.push(dir);
  const path = join(dir, 'config.json');
  vi.stubEnv('AGENT_DRIVE_CONFIG', path);
  if (contents !== undefined) await writeFile(path, JSON.stringify(contents));
  return path;
}

describe('normalizeOfflinePath', () => {
  it('normalizes absolute drive paths', () => {
    expect(normalizeOfflinePath('/Projects')).toBe('/Projects');
    expect(normalizeOfflinePath('/Projects/')).toBe('/Projects');
    expect(normalizeOfflinePath('/a//b/./c')).toBe('/a/b/c');
    expect(normalizeOfflinePath('/')).toBe('/');
  });

  it('rejects relative paths, parent segments, NUL bytes, backslashes and long paths', () => {
    expect(() => normalizeOfflinePath('Projects')).toThrow(/start with \//u);
    expect(() => normalizeOfflinePath('')).toThrow(/start with \//u);
    expect(() => normalizeOfflinePath('/a/../b')).toThrow(/\.\./u);
    expect(() => normalizeOfflinePath('/a\u0000b')).toThrow(/NUL/u);
    expect(() => normalizeOfflinePath('/a\\b')).toThrow(/backslash/u);
    // 987 bytes, so `/<driveId>` + path stays within the extension's 1024-byte limit.
    expect(normalizeOfflinePath(`/${'x'.repeat(986)}`)).toHaveLength(987);
    expect(() => normalizeOfflinePath(`/${'x'.repeat(987)}`)).toThrow(/too long/u);
  });
});

describe('offline paths in the config', () => {
  it('adds and removes paths per API origin and drive, idempotently, keeping other fields', async () => {
    await useConfig({ apiUrl: 'https://x.test/api', apiKey: 'tok' });
    expect(await changeOfflinePath('https://x.test/api', A, '/b', true)).toEqual({
      changed: true,
      paths: ['/b'],
    });
    expect(await changeOfflinePath('https://x.test/other', A, '/a', true)).toEqual({
      changed: true,
      paths: ['/a', '/b'],
    });
    expect(await changeOfflinePath('https://x.test/api', A, '/a', true)).toEqual({
      changed: false,
      paths: ['/a', '/b'],
    });
    const config = await readConfig();
    expect(config.apiKey).toBe('tok');
    expect(config.offlinePaths).toEqual({ 'https://x.test': { [A]: ['/a', '/b'] } });
    expect(offlinePathsFor(config, 'https://x.test/api', A.toUpperCase())).toEqual(['/a', '/b']);
    expect(offlinePathsFor(config, 'https://y.test/api', A)).toEqual([]);

    expect(await changeOfflinePath('https://x.test/api', A, '/a', false)).toEqual({
      changed: true,
      paths: ['/b'],
    });
    expect(await changeOfflinePath('https://x.test/api', A, '/missing', false)).toEqual({
      changed: false,
      paths: ['/b'],
    });
    expect(await changeOfflinePath('https://x.test/api', A, '/b', false)).toEqual({
      changed: true,
      paths: [],
    });
    expect((await readConfig()).offlinePaths).toEqual({});
  });

  it('refuses an add past 64 paths or 32 KiB of paths per drive', async () => {
    await useConfig({});
    for (let index = 0; index < 64; index += 1)
      await changeOfflinePath('https://x.test', A, `/p${String(index).padStart(2, '0')}`, true);
    await expect(changeOfflinePath('https://x.test', A, '/p64', true)).rejects.toThrow(/64/u);

    let added = 0;
    await expect(
      (async () => {
        for (; added < 40; added += 1)
          await changeOfflinePath('https://x.test', B, `/${String(added)}${'x'.repeat(900)}`, true);
      })(),
    ).rejects.toThrow(/32 KiB/u);
    expect(added).toBeGreaterThan(30);
    expect(
      Buffer.byteLength(JSON.stringify((await readConfig()).offlinePaths?.['https://x.test']?.[B])),
    ).toBeLessThanOrEqual(32 * 1024);
  });

  it('refuses an add that would push the merged, prefixed list of all drives past 48 KiB', async () => {
    await useConfig({});
    const C = '33333333-3333-4333-8333-333333333333';
    const add = (drive: string, index: number) =>
      changeOfflinePath('https://x.test', drive, `/${String(index)}${'x'.repeat(900)}`, true);
    for (let index = 0; index < 30; index += 1) await add(A, index);
    let added = 0;
    await expect(
      (async () => {
        for (; added < 30; added += 1) await add(C, added);
      })(),
    ).rejects.toThrow(/all drives/u);
    expect(added).toBeGreaterThan(10);
    const all = (await readConfig()).offlinePaths?.['https://x.test'] ?? {};
    const merged = mergeOfflinePaths(Object.entries(all));
    expect(merged).toHaveLength(30 + added);
    expect(merged[0]).toBe(`/${A}/0${'x'.repeat(900)}`);
    expect(Buffer.byteLength(JSON.stringify(merged))).toBeLessThanOrEqual(48 * 1024);
    expect(mergeOfflinePaths([[A, ['/']]])).toEqual([`/${A}`]);
  });

  it('ignores invalid hand-edited lists with a warning instead of failing', async () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await useConfig({
      apiKey: 'tok',
      offlinePaths: {
        'https://x.test': {
          [A]: ['/ok'],
          [B]: '/not-a-list',
          other: ['relative'],
          many: Array.from({ length: 65 }, (_, index) => `/${index}`),
        },
        'https://y.test': 'nope',
      },
    });
    const config = await readConfig();
    expect(config.apiKey).toBe('tok');
    expect(config.offlinePaths).toEqual({ 'https://x.test': { [A]: ['/ok'] } });
    await useConfig({ offlinePaths: [] });
    expect((await readConfig()).offlinePaths).toEqual({});
    // One warning per process at most.
    expect(warn.mock.calls.filter(([text]) => String(text).includes('offline')).length).toBe(1);
  });
});

describe('withOfflinePaths', () => {
  const capabilities = { readOnly: true, write: false, ops: ['capabilities'] };

  it('puts only a revision in capabilities and serves the list through `offline`', async () => {
    let paths = ['/a'];
    const inner = vi.fn(async (request: unknown) => ({
      id: (request as { id: number }).id,
      ok: true,
      capabilities,
    }));
    const dispatch = withOfflinePaths(inner, async () => paths);
    expect(await dispatch({ id: 1, op: 'capabilities' })).toEqual({
      id: 1,
      ok: true,
      capabilities: { ...capabilities, offlineRevision: offlineRevision(['/a']) },
    });
    expect(offlineRevision(['/a'])).toMatch(/^[0-9a-f]{16}$/u);
    paths = ['/a', '/b'];
    expect(await dispatch({ id: 2, op: 'capabilities' })).toMatchObject({
      capabilities: { offlineRevision: offlineRevision(['/a', '/b']) },
    });
    expect(await dispatch({ id: 3, op: 'offline' })).toEqual({
      id: 3,
      ok: true,
      offlinePaths: ['/a', '/b'],
    });
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('passes other operations through and keeps the last list when the config cannot be read', async () => {
    let fail = false;
    const inner = vi.fn(async (request: unknown) => ({
      id: (request as { id: number }).id,
      ok: true,
      ...((request as { op: string }).op === 'capabilities' ? { capabilities } : { entry: {} }),
    }));
    const dispatch = withOfflinePaths(inner, async () => {
      if (fail) throw new Error('config busy');
      return ['/kept'];
    });
    expect(await dispatch({ id: 1, op: 'stat', path: '/x' })).toEqual({
      id: 1,
      ok: true,
      entry: {},
    });
    await dispatch({ id: 2, op: 'capabilities' });
    fail = true;
    expect(await dispatch({ id: 3, op: 'offline' })).toMatchObject({ offlinePaths: ['/kept'] });
  });
});
