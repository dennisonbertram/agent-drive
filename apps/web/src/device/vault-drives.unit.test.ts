import { describe, expect, it } from 'vitest';
import { verificationCode } from '../../../../packages/agent-drive/src/verification.ts';
import {
  codeMatches,
  loadAllDrives,
  vaultChoice,
  vaultEligible,
  type AccountDrive,
} from './vault-drives';

const old: AccountDrive = { id: 'd-old', name: 'Old', created_at: '2026-01-01T00:00:00Z' };
const mid: AccountDrive = { id: 'd-mid', name: 'Mid', created_at: '2026-06-01T00:00:00Z' };
const recent: AccountDrive = { id: 'd-new', name: 'New', created_at: '2026-12-01T00:00:00Z' };
const agentOnly: AccountDrive = {
  id: 'd-agent',
  name: 'Agent only',
  created_at: '2026-12-10T00:00:00Z',
  agentOnly: true,
};
const slotted =
  (...ids: string[]) =>
  (id: string) =>
    ids.includes(id);

describe('vaultChoice', () => {
  it('offers only slotted drives of an unlocked vault, most recent first', () => {
    const choice = vaultChoice('unlocked', [old, recent, mid], slotted('d-old', 'd-new'));
    expect(choice.kind).toBe('use');
    expect(choice.drives.map((d) => d.id)).toEqual(['d-new', 'd-old']);
  });

  it('never offers an agent-only drive, even if a slot exists for it', () => {
    const choice = vaultChoice('unlocked', [agentOnly, old], slotted('d-agent', 'd-old'));
    expect(choice.drives.map((d) => d.id)).toEqual(['d-old']);
    expect(vaultChoice('unlocked', [agentOnly], slotted('d-agent')).kind).toBe('none');
  });

  it('falls back when the unlocked vault holds no listed drive', () => {
    expect(vaultChoice('unlocked', [old, recent], slotted()).kind).toBe('none');
    expect(vaultChoice('unlocked', [], slotted('d-old')).kind).toBe('none');
  });

  it('asks to unlock a locked vault when the account has a drive it could open', () => {
    const choice = vaultChoice('locked', [old, agentOnly], slotted());
    expect(choice.kind).toBe('unlock');
    expect(choice.drives).toEqual([]);
    expect(vaultChoice('locked', [agentOnly], slotted()).kind).toBe('none');
    expect(vaultChoice('locked', [], slotted()).kind).toBe('none');
  });

  it('falls back with no passphrase or a vault that failed to load', () => {
    expect(vaultChoice('none', [old], slotted('d-old')).kind).toBe('none');
    expect(vaultChoice('error', [old], slotted('d-old')).kind).toBe('none');
  });

  it('waits while the vault or the drive list is loading', () => {
    expect(vaultChoice('loading', [old], slotted()).kind).toBe('checking');
    expect(vaultChoice('unlocked', [], slotted('d-old'), true).kind).toBe('checking');
  });
});

describe('vaultEligible', () => {
  const fresh = { creates_drive: true, account_has_drives: true, offer: null, scopes: null };
  const none = { declined: false, existing: false, newInstead: false, held: 0 };

  it('offers the vault only for a new-drive request in an account that has drives', () => {
    expect(vaultEligible(fresh, none)).toBe(true);
    expect(vaultEligible({ ...fresh, account_has_drives: false }, none)).toBe(false);
    expect(vaultEligible({ ...fresh, creates_drive: false }, none)).toBe(false);
    expect(vaultEligible({ ...fresh, scopes: ['read'] }, none)).toBe(false);
    expect(vaultEligible({ ...fresh, offer: {} }, none)).toBe(false);
    expect(vaultEligible(fresh, { ...none, held: 1 })).toBe(false);
  });

  it('an explicit choice of a new drive, a recovery file or declining always wins', () => {
    expect(vaultEligible(fresh, { ...none, newInstead: true })).toBe(false);
    expect(vaultEligible(fresh, { ...none, existing: true })).toBe(false);
    expect(vaultEligible(fresh, { ...none, declined: true })).toBe(false);
  });
});

describe('loadAllDrives', () => {
  it('follows the cursor until the last page', async () => {
    const pages: Record<string, { items: AccountDrive[]; nextCursor: string | null }> = {
      '': { items: [old], nextCursor: 'b' },
      b: { items: [mid], nextCursor: 'c' },
      c: { items: [recent], nextCursor: null },
    };
    const result = await loadAllDrives(async (cursor) => pages[cursor ?? '']!, 20);
    expect(result.items.map((d) => d.id)).toEqual(['d-old', 'd-mid', 'd-new']);
    expect(result.nextCursor).toBeNull();
  });

  it('stops at the page bound and returns the cursor left over', async () => {
    let calls = 0;
    const result = await loadAllDrives(async () => {
      calls += 1;
      return { items: [{ id: `d${calls}`, name: `D${calls}` }], nextCursor: `c${calls}` };
    }, 3);
    expect(calls).toBe(3);
    expect(result.items).toHaveLength(3);
    expect(result.nextCursor).toBe('c3');
  });
});

describe('codeMatches', () => {
  it('matches only the code of this request’s public key', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const publicKey = Buffer.from(raw).toString('base64url');
    const code = await verificationCode(publicKey);
    expect(await codeMatches(code, publicKey)).toBe(true);
    expect(await codeMatches(code.replaceAll(' ', '-').toUpperCase(), publicKey)).toBe(true);
    expect(await codeMatches('0000 0000 0000 0000', publicKey)).toBe(false);
    expect(await codeMatches('', publicKey)).toBe(false);
    expect(await codeMatches(code, undefined)).toBe(false);
    expect(await codeMatches(code, 'not-a-key')).toBe(false);
  });
});
