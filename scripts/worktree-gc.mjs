import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runGit(args, cwd = root) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

export function parseWorktreePorcelain(output) {
  const blocks = output
    .trim()
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean);

  return blocks
    .map((block) => {
      const entry = { path: '', head: '', branch: null, bare: false };
      for (const line of block.split('\n')) {
        if (line.startsWith('worktree ')) entry.path = line.slice('worktree '.length).trim();
        else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
        else if (line.startsWith('branch '))
          entry.branch = line
            .slice('branch '.length)
            .trim()
            .replace(/^refs\/heads\//, '');
        else if (line === 'bare') entry.bare = true;
      }
      return entry;
    })
    .filter((entry) => entry.path);
}

export function classifyWorktree(entry, { mainPath, exists, dirty, isAncestor }) {
  if (resolve(entry.path) === resolve(mainPath) || entry.bare) {
    return { action: 'skip', reason: 'primary-worktree' };
  }
  if (!exists) {
    return { action: 'prune', reason: 'missing-directory' };
  }
  if (dirty) {
    return { action: 'keep', reason: 'dirty' };
  }
  if (isAncestor) {
    return { action: 'remove', reason: 'clean-and-merged' };
  }
  return { action: 'keep', reason: 'unmerged' };
}

export function gcWorktrees({ dryRun = false, targetRef = 'origin/main', cwd = root } = {}) {
  const listRes = runGit(['worktree', 'list', '--porcelain'], cwd);
  if (listRes.status !== 0) {
    throw new Error(`git worktree list failed: ${listRes.stderr.trim()}`);
  }
  const entries = parseWorktreePorcelain(listRes.stdout);
  const mainPath = entries[0]?.path ?? cwd;

  const summary = {
    dryRun,
    targetRef,
    removed: [],
    pruned: [],
    keptDirty: [],
    keptUnmerged: [],
  };

  for (const entry of entries) {
    const exists = existsSync(entry.path);
    let dirty = false;
    let isAncestor = false;

    if (exists && resolve(entry.path) !== resolve(mainPath) && !entry.bare) {
      const st = runGit(['status', '--porcelain'], entry.path);
      dirty = st.status !== 0 || st.stdout.trim().length > 0;
      if (!dirty && entry.head) {
        const anc = runGit(['merge-base', '--is-ancestor', entry.head, targetRef], cwd);
        isAncestor = anc.status === 0;
      }
    }

    const decision = classifyWorktree(entry, { mainPath, exists, dirty, isAncestor });
    if (decision.action === 'skip') continue;
    if (decision.action === 'prune') {
      summary.pruned.push({ path: entry.path, branch: entry.branch });
      continue;
    }
    if (decision.action === 'remove') {
      if (!dryRun) {
        const rmRes = runGit(['worktree', 'remove', entry.path], cwd);
        if (rmRes.status !== 0) {
          summary.keptUnmerged.push({
            path: entry.path,
            branch: entry.branch,
            error: rmRes.stderr.trim(),
          });
          continue;
        }
      }
      summary.removed.push({ path: entry.path, branch: entry.branch });
      continue;
    }
    if (decision.reason === 'dirty') {
      summary.keptDirty.push({ path: entry.path, branch: entry.branch });
    } else {
      summary.keptUnmerged.push({ path: entry.path, branch: entry.branch });
    }
  }

  if (!dryRun) {
    runGit(['worktree', 'prune'], cwd);
  }

  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      ref: { type: 'string', default: 'origin/main' },
    },
  });
  const result = gcWorktrees({ dryRun: values['dry-run'], targetRef: values.ref });
  const mode = result.dryRun ? '[dry-run] ' : '';
  console.log(
    `${mode}worktree-gc (${result.targetRef}): removed=${result.removed.length}, pruned=${result.pruned.length}, keptDirty=${result.keptDirty.length}, keptUnmerged=${result.keptUnmerged.length}`,
  );
  for (const item of result.removed) {
    console.log(`  ${mode}removed: ${item.path}${item.branch ? ` [${item.branch}]` : ''}`);
  }
}
