import { describe, expect, it } from 'vitest';
import { vaultChoice, type AccountDrive } from './vault-drives';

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
