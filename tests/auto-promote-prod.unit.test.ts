import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const workflow = readFileSync(
  join(__dirname, '..', '.github', 'workflows', 'auto-promote-prod.yml'),
  'utf8',
);

// Extract the gate step's shell script so we can run it against a throwaway git repo.
function gateScript(): string {
  const start = workflow.indexOf('      - name: Check migration gate');
  const runAt = workflow.indexOf('        run: |\n', start);
  const end = workflow.indexOf('\n      - name:', runAt);
  return workflow
    .slice(runAt + '        run: |\n'.length, end)
    .split('\n')
    .map((l) => l.slice(10))
    .join('\n');
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

// origin: base -> A -> B on main; prod starts at `prodAt`.
function setup(prodAt: 'base' | 'B') {
  const root = mkdtempSync(join(tmpdir(), 'promote-'));
  dirs.push(root);
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, work);
  mkdirSync(join(work, 'packages/agent-drive'), { recursive: true });
  const commit = (v: string) => {
    writeFileSync(join(work, 'packages/agent-drive/package.json'), `{"version":"${v}"}`);
    git(work, 'add', '-A');
    git(work, 'commit', '-m', v);
    return git(work, 'rev-parse', 'HEAD');
  };
  const base = commit('1.0.0');
  const a = commit('1.0.1');
  const b = commit('1.0.2');
  git(work, 'push', 'origin', 'HEAD:refs/heads/main');
  git(work, 'push', 'origin', `${prodAt === 'base' ? base : b}:refs/heads/prod`);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const [name, body] of Object.entries({
    npm: 'exit 0',
    // Only a query for this exact commit's push run on main finds a passed run.
    gh: 'case "$*" in *"$STUB_PASSED_SHA"*) echo 1 ;; *) echo 0 ;; esac',
  })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return { root, origin, work, bin, a, b };
}

function run(s: ReturnType<typeof setup>, env: Record<string, string>, checkout: string) {
  git(s.work, 'fetch', 'origin');
  git(s.work, 'checkout', '--detach', '--quiet', checkout);
  const out = join(s.root, 'output');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', gateScript()], {
    cwd: s.work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${s.bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      GITHUB_REPOSITORY: 'o/r',
      ...env,
    },
  });
  return { ...r, output: readFileSync(out, 'utf8'), prod: git(s.origin, 'rev-parse', 'prod') };
}

describe('auto-promote-prod gate', () => {
  it('workflow_run promotes the commit that passed, not newer main', () => {
    const s = setup('base');
    const r = run(s, { EVENT_NAME: 'workflow_run', RUN_HEAD_SHA: s.a }, s.a);
    expect(r.status, r.stderr).toBe(0);
    expect(r.prod).toBe(s.a);
    expect(r.output).toContain('promoted=true');
  });

  it('never moves prod backwards when a newer commit is already in prod', () => {
    const s = setup('B');
    const r = run(s, { EVENT_NAME: 'workflow_run', RUN_HEAD_SHA: s.a }, s.a);
    expect(r.status, r.stderr).toBe(0);
    expect(r.prod).toBe(s.b);
    expect(r.output).toContain('promoted=false');
  });

  it('workflow_dispatch refuses a main SHA without a passed Regression checks run', () => {
    const s = setup('base');
    const r = run(s, { EVENT_NAME: 'workflow_dispatch', STUB_PASSED_SHA: s.a }, s.b);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(s.b);
    expect(r.prod).not.toBe(s.b);
  });

  it('workflow_dispatch promotes main head when its checks passed', () => {
    const s = setup('base');
    const r = run(s, { EVENT_NAME: 'workflow_dispatch', STUB_PASSED_SHA: s.b }, s.b);
    expect(r.status, r.stderr).toBe(0);
    expect(r.prod).toBe(s.b);
  });

  it('keeps ${{ }} expressions out of every run script', () => {
    const lines = workflow.split('\n');
    let inRun = false;
    const bad: string[] = [];
    for (const line of lines) {
      if (/^\s+run: \|/.test(line)) inRun = true;
      else if (/^\s{6}- |^\s{8}[a-z-]+:/.test(line)) inRun = false;
      else if (inRun && line.includes('${{')) bad.push(line.trim());
    }
    expect(bad).toEqual([]);
  });
});
