import { describe, expect, it } from 'vitest';
import { classifyWorktree, parseWorktreePorcelain } from '../scripts/worktree-gc.mjs';

describe('worktree-gc', () => {
  it('parses git worktree list --porcelain output', () => {
    const sample = [
      'worktree /repo/agent-drive',
      'HEAD aaaaaaa',
      'branch refs/heads/main',
      '',
      'worktree /repo/agent-drive-feat',
      'HEAD bbbbbbb',
      'branch refs/heads/feat/test',
      '',
      'worktree /repo/agent-drive-detached',
      'HEAD ccccccc',
      'detached',
    ].join('\n');

    expect(parseWorktreePorcelain(sample)).toEqual([
      { path: '/repo/agent-drive', head: 'aaaaaaa', branch: 'main', bare: false },
      { path: '/repo/agent-drive-feat', head: 'bbbbbbb', branch: 'feat/test', bare: false },
      { path: '/repo/agent-drive-detached', head: 'ccccccc', branch: null, bare: false },
    ]);
  });

  it('only removes clean worktrees that are ancestors of main and never touches dirty or unmerged ones', () => {
    const mainPath = '/repo/agent-drive';
    expect(
      classifyWorktree(
        { path: mainPath, head: 'aaa', branch: 'main', bare: false },
        { mainPath, exists: true, dirty: false, isAncestor: true },
      ),
    ).toEqual({ action: 'skip', reason: 'primary-worktree' });

    expect(
      classifyWorktree(
        { path: '/repo/wt-missing', head: 'bbb', branch: 'old', bare: false },
        { mainPath, exists: false, dirty: false, isAncestor: false },
      ),
    ).toEqual({ action: 'prune', reason: 'missing-directory' });

    expect(
      classifyWorktree(
        { path: '/repo/wt-dirty', head: 'bbb', branch: 'wip', bare: false },
        { mainPath, exists: true, dirty: true, isAncestor: true },
      ),
    ).toEqual({ action: 'keep', reason: 'dirty' });

    expect(
      classifyWorktree(
        { path: '/repo/wt-unmerged', head: 'ccc', branch: 'feat', bare: false },
        { mainPath, exists: true, dirty: false, isAncestor: false },
      ),
    ).toEqual({ action: 'keep', reason: 'unmerged' });

    expect(
      classifyWorktree(
        { path: '/repo/wt-safe', head: 'ddd', branch: 'done', bare: false },
        { mainPath, exists: true, dirty: false, isAncestor: true },
      ),
    ).toEqual({ action: 'remove', reason: 'clean-and-merged' });
  });
});
