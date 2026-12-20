// Which existing drives /connect can hand a new agent straight from the account vault, with no
// key pasted: the drives whose key the account holds in a slot (agents seal theirs there).
import {
  normalizeVerificationCode,
  verificationCode,
} from '../../../../packages/agent-drive/src/verification.ts';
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

/**
 * Whether a request may take a drive from the vault at all: it would create a new drive, the
 * account already has drives, nothing else decided the drive (offer, previous permissions, a
 * held key), and the user did not choose a new drive, a recovery file or decline.
 */
export function vaultEligible(
  request: {
    creates_drive?: boolean | undefined;
    account_has_drives?: boolean | undefined;
    offer?: unknown;
    scopes?: string[] | null | undefined;
  },
  choice: { declined: boolean; existing: boolean; newInstead: boolean; held: number },
) {
  return (
    request.creates_drive === true &&
    request.account_has_drives === true &&
    !request.offer &&
    !request.scopes &&
    choice.held === 0 &&
    !choice.declined &&
    !choice.existing &&
    !choice.newInstead
  );
}

export const MAX_VAULT_DRIVE_PAGES = 20;

/**
 * Whether /connect fetches the next drive page by itself so the vault picker sees the newest
 * slotted drive (the list is ordered by name). Only for a request that may take a vault drive,
 * with the vault unlocked, until the last page, a failed page, or MAX_VAULT_DRIVE_PAGES pages.
 * Otherwise the list keeps one page plus "Load more drives".
 */
export function followDrivePages(
  eligible: boolean,
  status: VaultStatus,
  cursor: string | null,
  pagesLoaded: number,
  failed: boolean,
) {
  return (
    eligible &&
    status === 'unlocked' &&
    cursor !== null &&
    !failed &&
    pagesLoaded < MAX_VAULT_DRIVE_PAGES
  );
}

/** True only when `typed` is the verification code of this request's public key. */
export async function codeMatches(typed: string, publicKey: string | undefined) {
  const code = normalizeVerificationCode(typed);
  if (!code || !publicKey) return false;
  try {
    return code === (await verificationCode(publicKey));
  } catch {
    return false;
  }
}
