import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeConfig } from './config.js';
import { generateDriveKey } from './crypto.js';
import { KNOWN_TOP_LEVEL_COMMANDS, TOP_LEVEL_HELP } from './cli-help.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  process.exitCode = undefined;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function runCli(argv: string[], options: { withConfig?: boolean; stdin?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-drive-fuzz-'));
  dirs.push(dir);
  vi.stubEnv('AGENT_DRIVE_CONFIG', join(dir, 'config.json'));
  vi.stubEnv('AGENT_DRIVE_CREDENTIALS', '');
  vi.stubEnv('AGENT_DRIVE_API_URL', '');
  vi.stubEnv('AGENT_DRIVE_API_KEY', '');
  vi.stubEnv('AGENT_DRIVE_KEY', '');
  if (options.withConfig) {
    await writeConfig({
      apiUrl: 'https://x.test/api',
      apiKey: 'tok',
      driveKeys: { [A]: generateDriveKey() },
      driveKeyOrigins: { [A]: 'https://x.test' },
      keyBackup: { [A]: { at: '2024-01-01T00:00:00.000Z', method: 'file' } },
    });
  }
  const fetchMock = vi.fn(async () => {
    throw new Error('UNEXPECTED_NETWORK_CALL');
  });
  vi.stubGlobal('fetch', fetchMock);
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'agent-drive', ...argv]);

  if (options.stdin !== undefined) {
    const before = process.stdin.listenerCount('end');
    const timer = setInterval(() => {
      if (process.stdin.listenerCount('end') <= before) return;
      clearInterval(timer);
      if (options.stdin) process.stdin.emit('data', options.stdin);
      process.stdin.emit('end');
    }, 5);
  }

  vi.resetModules();
  const mod = (await import('./cli.js')) as { done?: Promise<void> };
  await mod.done;
  return {
    out: out.join(''),
    err: err.join(''),
    exitCode: process.exitCode ?? 0,
    fetchCalls: fetchMock.mock.calls.length,
  };
}

describe('CLI self-documentation', () => {
  it('supports top-level help and version aliases without config or network', async () => {
    for (const argv of [[], ['--help'], ['-h'], ['help'], ['help', '--help']]) {
      const r = await runCli(argv);
      expect(r.exitCode).toBe(0);
      expect(r.out).toBe(TOP_LEVEL_HELP);
      expect(r.err).toBe('');
      expect(r.fetchCalls).toBe(0);
    }

    for (const argv of [['version'], ['--version'], ['-v'], ['-V']]) {
      const r = await runCli(argv);
      expect(r.exitCode).toBe(0);
      expect(r.out.trim()).toMatch(/^\d+\.\d+\.\d+/);
      expect(r.err).toBe('');
      expect(r.fetchCalls).toBe(0);
    }
  });

  it('provides dedicated command-specific help for every top-level command via --help, -h, and help <cmd>', async () => {
    for (const cmd of KNOWN_TOP_LEVEL_COMMANDS) {
      if (cmd === 'help') continue;
      for (const argv of [
        [cmd, '--help'],
        [cmd, '-h'],
        ['help', cmd],
      ]) {
        const r = await runCli(argv);
        expect(r.exitCode, `${argv.join(' ')} exitCode`).toBe(0);
        expect(r.out, `${argv.join(' ')} should not dump top-level help`).not.toBe(TOP_LEVEL_HELP);
        expect(r.out, `${argv.join(' ')} should contain Usage:`).toContain('Usage:');
        expect(r.err).toBe('');
        expect(r.fetchCalls).toBe(0);
      }
    }
  });

  it('provides dedicated subcommand help for multi-word commands', async () => {
    const subcommands: [string, string][] = [
      ['agent', 'create'],
      ['agent', 'list'],
      ['drive', 'create'],
      ['drive', 'list'],
      ['key', 'create'],
      ['key', 'list'],
      ['key', 'revoke'],
      ['share', 'list'],
      ['share', 'revoke'],
      ['share', 'get'],
      ['mounts', 'add'],
      ['mounts', 'list'],
      ['mounts', 'status'],
      ['mounts', 'forget'],
      ['mounts', 'wake'],
      ['mounts', 'service'],
      ['jobs', 'init'],
      ['jobs', 'submit'],
      ['jobs', 'work'],
      ['credentials', 'export'],
      ['credentials', 'issue'],
      ['credentials', 'confirm'],
      ['credentials', 'import'],
      ['credentials', 'status'],
      ['account', 'seal'],
      ['skill', 'install'],
      ['sandbox', 'create'],
      ['sandbox', 'ls'],
      ['sandbox', 'status'],
      ['sandbox', 'exec'],
      ['sandbox', 'shell'],
      ['sandbox', 'wake'],
      ['sandbox', 'stop'],
      ['sandbox', 'revoke'],
      ['sandbox', 'rm'],
    ];
    for (const [cmd, sub] of subcommands) {
      for (const argv of [
        [cmd, sub, '--help'],
        [cmd, sub, '-h'],
        ['help', cmd, sub],
      ]) {
        const r = await runCli(argv);
        expect(r.exitCode, argv.join(' ')).toBe(0);
        expect(r.out).toContain('Usage:');
        expect(r.out).toContain(sub);
        expect(r.fetchCalls).toBe(0);
      }
    }
  });

  it('suggests close matches for common agent command aliases and typos before auth', async () => {
    const cases: [string, string][] = [
      ['list', 'ls'],
      ['upload', 'put'],
      ['download', 'get'],
      ['delete', 'rm'],
      ['whoam', 'whoami'],
    ];
    for (const [bad, expected] of cases) {
      const r = await runCli([bad]);
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain(`Unknown command '${bad}'`);
      expect(r.err).toContain(`Did you mean '${expected}'?`);
      expect(r.err).not.toContain('API configuration is missing');
      expect(r.fetchCalls).toBe(0);
    }
  });
});

describe('CLI adversarial edge cases & fuzzer', () => {
  it('rejects prototype keys and unknown subcommands before auth/network', async () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      for (const argv of [
        [key],
        [key, '--help'],
        ['help', key],
        ['agent', key],
        ['drive', key],
        ['key', key],
        ['account', key],
        ['skill', key],
        ['mounts', key],
        ['jobs', key],
        ['credentials', key],
        ['sandbox', key],
      ]) {
        const r = await runCli(argv);
        expect(r.exitCode, argv.join(' ')).toBe(1);
        expect(r.err, argv.join(' ')).not.toContain('API configuration is missing');
        expect(r.err, argv.join(' ')).not.toMatch(/TypeError|RangeError|\bat\s+/);
        expect(r.fetchCalls).toBe(0);
      }
    }
  });

  it('rejects dangerous cross-command flags and extra positionals before auth or network', async () => {
    const cases: [string[], RegExp][] = [
      [['rm', '/a', '--dry-run'], /Unsupported rm option: --dry-run/],
      [['put', '/tmp/a', '/b', '--dry-run'], /Unsupported put option: --dry-run/],
      [['get', '/a', '--overwrite'], /Unsupported get option: --overwrite/],
      [['mv', '/a', '/b', '--overwrite', '--if-dest-version', 'v1'], /mutually exclusive/],
      [
        ['rm', '/a', '--if-version', 'v1', '--user', 'u1'],
        /--user is not supported with --if-version/,
      ],
      [['ls', '--all', '--cursor', 'c1'], /--all and --cursor are mutually exclusive/],
      [['share', 'get', 'not-a-valid-url'], /Invalid share URL/],
      [['rm', '/a', '--version', 'v1'], /Unsupported rm option: --version/],
      [['ls', '/docs'], /use --prefix \/docs or --folder \/docs/],
      [['search', 'hello'], /use --query "hello"/],
      [['sync', '/tmp', '--yes'], /Unsupported sync option: --yes/],
      [['ls', '--limit-rate', '2m'], /Unsupported ls option: --limit-rate/],
      [['get', '/a', '--limit-rate', '2m'], /Unsupported get option: --limit-rate/],
      [['put', '/tmp/a', '/b', '--limit-rate', '1k'], /--limit-rate must be an upload speed/],
      [['sync', '/tmp', '--limit-rate', '0'], /--limit-rate must be an upload speed/],
      [['backup', '/tmp', '--limit-rate', 'fast'], /--limit-rate must be an upload speed/],
      [['capture', '--overwrite', '--', 'echo', 'hi'], /Unsupported capture option: --overwrite/],
      [
        ['grant', 'CODE', '--verify', '1234', '--read-only', '--scope', 'write'],
        /mutually exclusive/,
      ],
      [['ls', '--drive', A, '--drive', B], /Pass only one --drive ID/],
      [['ls', '--tag', 'a', '--tag', 'b'], /Pass only one --tag/],
      [['search', '--tag', 'a', '--tag', 'b'], /Pass only one --tag/],
      [
        ['credentials', 'export', '--to', 'clipboard', '--vault', 'Work'],
        /--vault is only supported/,
      ],
      [
        ['credentials', 'export', '--to', '1password', '--keep-clipboard'],
        /--keep-clipboard is only supported/,
      ],
      [
        ['credentials', 'export', '--to', 'op', '--keep-clipboard'],
        /--keep-clipboard is only supported/,
      ],
      [['credentials', 'export', '--to', 'op', '--force'], /--force is only supported/],
      [['credentials', 'export', '--stdout', '--force'], /--force is only supported/],
      [
        ['credentials', 'export', '--drive', A, '--recovery-file', ''],
        /--recovery-file must not be empty/,
      ],
      [['login', 'extra-arg'], /Usage: login/],
      [['version', '--bogus'], /Usage: agent-drive version/],
      [['mcp', '--bogus'], /takes no arguments/],
    ];
    for (const [argv, pattern] of cases) {
      const r = await runCli(argv, { withConfig: true });
      expect(r.exitCode, argv.join(' ')).toBe(1);
      expect(r.err, argv.join(' ')).toMatch(pattern);
      expect(r.fetchCalls, argv.join(' ')).toBe(0);
    }
  });

  it('never falls back to interactive device login when --token-stdin receives empty stdin', async () => {
    const r = await runCli(['login', '--token-stdin'], { withConfig: false, stdin: '' });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain('No API key received on stdin');
    expect(r.fetchCalls).toBe(0);
  });

  it('rejects invalid numeric, duration, version, and path inputs locally before network', async () => {
    const cases: string[][] = [
      ['ls', '--limit', 'abc'],
      ['ls', '--limit', '0'],
      ['ls', '--limit=-5'],
      ['ls', '--limit', '1.5'],
      ['ls', '--limit', ''],
      ['ls', '--limit', 'Infinity'],
      ['ls', '--limit', '0x10'],
      ['versions', '/a', '--limit', 'abc'],
      ['search', '--limit', '0'],
      ['recent', '--limit', 'abc'],
      ['recent', '--wait', '0x10'],
      ['recent', '--wait', '0'],
      ['recent', '--wait', '301'],
      ['share', 'list', '--limit', 'abc'],
      ['drive', 'create', '--name', 'x', '--quota', 'abc'],
      ['drive', 'create', '--name', 'x', '--quota', '0'],
      ['drive', 'create', '--name', 'x', '--quota=-1'],
      ['share', '/a', '--expires-in', ''],
      ['share', '/a', '--version', ''],
      ['cp', '/a', '/b', '--version', ''],
      ['restore', '/a', '--version', ''],
      ['mv', 'rel.txt', '/dst'],
      ['mv', '/src', 'rel.txt'],
      ['cp', 'rel.txt', '/dst'],
      ['rm', 'rel.txt'],
      ['versions', 'rel.txt'],
      ['restore', 'rel.txt'],
      ['share', 'rel.txt'],
      ['ls', '--prefix', 'rel'],
      ['ls', '--folder', 'rel'],
      ['put', '/tmp/a', '/a\u0000b'],
      ['get', '/a\u0000b'],
      ['rm', '/a\u0000b'],
      ['rm'],
      ['mv', '/a'],
      ['cp', '/a'],
      ['versions'],
      ['restore'],
      ['agent', 'create'],
      ['drive', 'create'],
    ];
    for (const argv of cases) {
      const r = await runCli(argv, { withConfig: true });
      expect(r.exitCode, argv.join(' ')).toBe(1);
      expect(r.err, argv.join(' ')).not.toBe('');
      expect(r.fetchCalls, argv.join(' ')).toBe(0);
    }
  });

  it('accepts valid backup paths with tabs and 1Password op alias with --vault', async () => {
    // Tab characters are allowed by server canonicalPath (e.g. from folder backups);
    // CLI validation must let the request reach the client/network instead of rejecting locally.
    const tabGet = await runCli(['get', '/backups/Q4\treport.txt'], { withConfig: true });
    expect(tabGet.err).toContain('UNEXPECTED_NETWORK_CALL');
    expect(tabGet.fetchCalls).toBeGreaterThan(0);

    // `--to op` is an alias for `--to 1password` and must not reject `--vault`.
    const opVault = await runCli(['credentials', 'export', '--to', 'op', '--vault', 'Work'], {
      withConfig: false,
    });
    expect(opVault.err).not.toContain('--vault is only supported');
  });

  it('survives 150 seeded adversarial random argv invocations without crashes or unhandled errors', async () => {
    const cmds = [
      'login',
      'whoami',
      'check',
      'agent',
      'drive',
      'key',
      'put',
      'get',
      'ls',
      'mv',
      'cp',
      'rm',
      'versions',
      'restore',
      'search',
      'recent',
      'share',
      'sync',
      'backup',
      'mount',
      'mounts',
      'connect',
      'jobs',
      'credentials',
      'account',
      'skill',
      'capture',
      'mcp',
      'version',
      'help',
      'grant',
      'unknown',
      '',
      '-h',
      '-v',
      '-V',
      '--help',
      '--version',
      '--',
    ];
    const flags = [
      '--drive',
      '--api',
      '--name',
      '--limit',
      '--cursor',
      '--prefix',
      '--folder',
      '--sort',
      '--tag',
      '--user',
      '--agent',
      '--machine',
      '--query',
      '--since',
      '--wait',
      '--version',
      '--expires-in',
      '--output',
      '--size',
      '--if-version',
      '--overwrite',
      '--dry-run',
      '--yes',
      '--force',
      '--read-only',
      '--once',
      '--sandbox',
      '--root',
      '--persist',
      '--token-stdin',
      '--help',
      '-h',
      '--',
      '--unknown-flag',
    ];
    const vals = [
      '',
      ' ',
      '0',
      '-1',
      'abc',
      '/a',
      'a',
      '../x',
      '//a',
      'a\nb',
      '🔥',
      'x'.repeat(256),
    ];

    let seed = 20261129;
    const rand = (n: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % n;
    };

    let ran = 0;
    for (let i = 0; i < 200 && ran < 150; i += 1) {
      const len = 1 + rand(5);
      const argv = [cmds[rand(cmds.length)]!];
      for (let j = 1; j < len; j += 1) {
        const pick = rand(3);
        if (pick === 0) argv.push(flags[rand(flags.length)]!);
        else if (pick === 1) argv.push(vals[rand(vals.length)]!);
        else argv.push(cmds[rand(cmds.length)]!);
      }
      // Skip invocations that intentionally start long-lived stdio/device-flow/child processes
      if (argv[0] === 'mcp' && argv.length === 1) continue;
      if (argv[0] === 'capture' && argv.includes('--')) continue;
      if (argv[0] === 'login' && !argv.includes('--help') && !argv.includes('-h')) continue;
      if (argv[0] === 'credentials' && argv[1] === 'import' && !argv.includes('--from')) continue;
      ran += 1;
      const r = await runCli(argv, { withConfig: false });
      expect([0, 1], argv.join(' ')).toContain(r.exitCode);
      expect(r.err, argv.join(' ')).not.toMatch(
        /TypeError|RangeError|SyntaxError|ReferenceError|\bat\s+\S+\s+\(/,
      );
      expect(r.fetchCalls, argv.join(' ')).toBe(0);
    }
    expect(ran).toBe(150);
  });
});
