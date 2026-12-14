// Which existing drives /connect can hand a new agent straight from the account vault, with no
// key pasted: the drives whose key the account holds in a slot (agents seal theirs there).
import type { VaultStatus } from '../console/vault';

export type AccountDrive = { id: string; name: string; created_at?: string; agentOnly?: boolean };

/**
 * 'use' — the unlocked vault opens `drives` (newest first); 'unlock' — the vault is locked and
 * the account has a drive it may open; 'checking' — still loading; 'none' — fall back to the
 * new-drive / paste flow. Agent-only drives have no account copy and are never offered.
 */
export function vaultChoice(
  status: VaultStatus,
  drives: AccountDrive[],
  hasSlot: (driveId: string) => boolean,
  drivesLoading = false,
): { kind: 'use' | 'unlock' | 'checking' | 'none'; drives: AccountDrive[] } {
  if (status === 'loading' || drivesLoading) return { kind: 'checking', drives: [] };
  const candidates = drives.filter((drive) => drive.agentOnly !== true);
  if (status === 'locked') return { kind: candidates.length ? 'unlock' : 'none', drives: [] };
  if (status !== 'unlocked') return { kind: 'none', drives: [] };
  const usable = candidates
    .filter((drive) => hasSlot(drive.id))
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));
  return { kind: usable.length ? 'use' : 'none', drives: usable };
}
