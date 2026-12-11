export interface WorktreeEntry {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
}

export function parseWorktreePorcelain(output: string): WorktreeEntry[];

export function classifyWorktree(
  entry: WorktreeEntry,
  state: { mainPath: string; exists: boolean; dirty: boolean; isAncestor: boolean },
): { action: 'skip' | 'prune' | 'remove' | 'keep'; reason: string };

export function gcWorktrees(options?: { dryRun?: boolean; targetRef?: string; cwd?: string }): {
  dryRun: boolean;
  targetRef: string;
  removed: { path: string; branch: string | null }[];
  pruned: { path: string; branch: string | null }[];
  keptDirty: { path: string; branch: string | null }[];
  keptUnmerged: { path: string; branch: string | null; error?: string }[];
};
