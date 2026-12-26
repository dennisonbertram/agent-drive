'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { vaultRequest, type VaultStatus } from '@/src/console/vault';
import {
  assertKeyForDrive,
  EMPTY_DRIVE,
  isDriveBoundSource,
  MISMATCH,
  type Source,
} from '@/src/console/webhook-setup';
import {
  isUnattended,
  sealWhenReady,
  writeBlock,
  type Billing,
  type Sandbox,
} from '@/src/console/sandboxes';
import { Dialog } from '../dialog';
import { UnlockDialog, type UnlockMode } from '../unlock-dialog';
import { useVault, vaultFailure } from '../use-vault';

const LOCKED =
  'The Account Key was locked or reset before the Drive key was handed over. Unlock it and try again.';

export type Drive = { id: string; name: string; agentOnly?: boolean };

export async function allPages<T, Extra = object>(path: string) {
  const items: T[] = [];
  let cursor: string | null = null;
  let last: { items: T[]; nextCursor: string | null } & Extra;
  do {
    last = (await vaultRequest(
      `${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    )) as typeof last;
    items.push(...last.items);
    cursor = last.nextCursor;
  } while (cursor);
  return { ...last, items };
}

/** Runs `run` every `ms` while the tab is visible. `run` must keep its identity between renders. */
export function usePoll(run: () => Promise<void>, ms: number) {
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void run();
    }, ms);
    return () => clearInterval(timer);
  }, [run, ms]);
}

/** What the unlock dialog is open for: the account key, or one drive's own key. */
type Ask = {
  drive: Drive | null;
  mode: UnlockMode;
  note?: string | undefined;
  /** 'ok' for the account, the drive key for a drive, null when it was closed. */
  settle: (result: string | null) => void;
};

const TITLES: Record<UnlockMode, string> = {
  passphrase: 'Unlock your Account Key',
  passkey: 'Unlock your Account Key',
  setup: 'Set up your Account Key',
  change: 'Change passphrase',
  reset: 'Reset passphrase',
  passkeyAdd: 'Add a passkey',
  recovery: 'Load the Drive key',
};

/**
 * What both sandbox pages share: the account key, the drives, the reason writes are blocked, and
 * the steps that hand a drive key to a sandbox. Drive keys live only in the call that uses them.
 */
export function useSandboxSession({
  clerkEnabled,
  onSandbox,
  onError,
  onNotice,
}: {
  clerkEnabled: boolean;
  onSandbox: (sandbox: Sandbox) => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [keyError, setKeyError] = useState('');
  const [drives, setDrives] = useState<Drive[] | null>(null);
  const [billing, setBilling] = useState<Billing | null>(null);
  /** Sandboxes this tab is working on. */
  const [busy, setBusy] = useState<string[]>([]);
  const askNow = useRef<Ask | null>(null);
  const seals = useRef(new Set<AbortController>());

  const settle = useCallback((result: string | null) => {
    const open = askNow.current;
    askNow.current = null;
    setAsk(null);
    setKeyError('');
    open?.settle(result);
  }, []);
  const abortSeals = useCallback(() => {
    for (const controller of seals.current) controller.abort(new Error(LOCKED));
    seals.current.clear();
  }, []);

  const { vault, identity, passkeyCapable } = useVault({
    clerkEnabled,
    onNotice,
    onLocked: (reason) => {
      // Unmounting the dialog also clears anything typed or pasted into it.
      settle(null);
      abortSeals();
      if (reason === 'idle') onNotice('Account Key locked after 30 minutes without use.');
      if (reason === 'stale') onNotice('Your passphrase was changed elsewhere. Unlock again.');
    },
  });
  const hasPasskey = vault.record?.passkey != null && passkeyCapable;
  /**
   * Throws once the key was locked, reset or dropped (unmount, sign-out) after `epoch` was read.
   * Read `vault.epochNow` before asking for a drive key and check it after every await.
   */
  const assertUnlockedSince = (epoch: number) => {
    if (epoch !== vault.epochNow) throw new Error(LOCKED);
  };
  // A call, so TypeScript does not assume the status is unchanged after an await.
  const status = (): VaultStatus => vault.status;

  useEffect(
    () => () => {
      askNow.current?.settle(null);
      askNow.current = null;
      abortSeals();
    },
    [abortSeals],
  );

  const loadAccount = useCallback(async () => {
    const [list, bill] = await Promise.all([
      allPages<Drive>('drives'),
      // Only explains why uploads wait, so the page works without it.
      vaultRequest('billing').catch(() => null),
    ]);
    setDrives(list.items);
    setBilling(bill as Billing | null);
  }, []);

  function open(next: Omit<Ask, 'settle'>) {
    settle(null);
    return new Promise<string | null>((resolve) => {
      const opened = { ...next, settle: resolve };
      askNow.current = opened;
      setAsk(opened);
    });
  }

  /** True once the account key is in this tab; asks for the passkey or passphrase if needed. */
  async function unlock(): Promise<boolean> {
    if (!identity.loaded || status() === 'loading')
      throw new Error('Your account is still loading. Try again in a moment.');
    if (status() === 'error') await vault.load();
    if (status() === 'error') throw new Error(vault.loadError);
    if (status() === 'unlocked') return true;
    const mode = status() === 'none' ? 'setup' : hasPasskey ? 'passkey' : 'passphrase';
    return (await open({ drive: null, mode })) !== null && status() === 'unlocked';
  }

  /**
   * The drive's key from the account, else from the user. Null when they closed the dialog, or when
   * `wanted` says that nobody waits for the key any more.
   */
  async function driveKeyFor(drive: Drive, wanted = () => true): Promise<string | null> {
    let note: string | undefined;
    if (!drive.agentOnly) {
      if (!(await unlock())) return null;
      const epoch = vault.epochNow;
      if (await vault.ensureSlot(drive.id)) {
        const key = await vault.slotKey(drive.id);
        const verdict = key && (await vault.verifyKey(drive.id, key));
        if (epoch !== vault.epochNow) return null;
        if (key && verdict !== 'mismatch') return key;
        note = 'This Drive’s account copy is invalid. Load its recovery file to repair it.';
      } else note = 'This Drive is not in your account yet. Load its key once to add it.';
      if (epoch !== vault.epochNow) return null;
    }
    if (!wanted()) return null;
    return open({ drive, mode: 'recovery', note });
  }

  async function acceptKey(asked: Ask, key: string, source: Source) {
    const { drive } = asked;
    if (!drive) return;
    setKeyError('');
    try {
      let verdict = '';
      await assertKeyForDrive(
        async (id, candidate) => {
          const result = await vault.verifyKey(id, candidate);
          verdict = result;
          return result;
        },
        drive.id,
        key,
      );
      if (verdict === 'unverifiable' && !isDriveBoundSource(source)) throw new Error(EMPTY_DRIVE);
    } catch (reason) {
      if (askNow.current === asked)
        setKeyError(reason instanceof Error ? reason.message : MISMATCH);
      return;
    }
    if (askNow.current !== asked) return;
    // Next time the account key opens it. The vault checks the key again before it saves it.
    if (!drive.agentOnly) void vault.addKey(drive.id, key).catch(() => undefined);
    settle(key);
  }

  async function working<T>(id: string, run: () => Promise<T>): Promise<T> {
    setBusy((list) => [...list, id]);
    try {
      return await run();
    } finally {
      setBusy((list) => {
        const at = list.indexOf(id);
        return list.filter((_, index) => index !== at);
      });
    }
  }

  /**
   * Follows one boot to its end, sealing the key when the sandbox asks for it. `epoch` is
   * `vault.epochNow` from before the key was obtained; a lock since then refuses the handoff.
   */
  async function seal(
    id: string,
    driveId: string,
    driveKey: string | null,
    epoch: number,
    onUpdate?: (sandbox: Sandbox) => void,
  ) {
    assertUnlockedSince(epoch);
    const controller = new AbortController();
    seals.current.add(controller);
    try {
      return await working(id, () =>
        sealWhenReady({
          id,
          driveId,
          driveKey,
          request: async (path, method, body) => {
            // Unmounting drops the key without reporting a lock, so the epoch decides here too.
            if (epoch !== vault.epochNow) controller.abort(new Error(LOCKED));
            controller.signal.throwIfAborted();
            return vaultRequest(path, method, body);
          },
          signal: controller.signal,
          onUpdate: (sandbox) => {
            onSandbox(sandbox);
            onUpdate?.(sandbox);
          },
        }),
      );
    } finally {
      seals.current.delete(controller);
    }
  }

  async function report(run: () => Promise<void>) {
    onError('');
    try {
      await run();
    } catch (reason) {
      onError(vaultFailure(reason, 'continue'));
    }
  }

  const attachedKey = (attached: Drive) =>
    driveKeyFor(drives?.find((drive) => drive.id === attached.id) ?? attached);

  /** Stores the drive key with the service so the sandbox can wake alone, or deletes that copy. */
  const setUnattended = (sandbox: Sandbox, on: boolean) =>
    report(async () => {
      if (on && !sandbox.drive) throw new Error('This sandbox has no Drive attached.');
      const epoch = vault.epochNow;
      const driveKey = on ? await attachedKey(sandbox.drive!) : null;
      if (on && !driveKey) return;
      if (on) assertUnlockedSince(epoch);
      const changed = (await working(sandbox.id, () =>
        vaultRequest(
          `sandboxes/${sandbox.id}/unattended`,
          on ? 'POST' : 'DELETE',
          on ? { driveKey } : undefined,
        ),
      )) as { sandbox: Sandbox };
      onSandbox(changed.sandbox);
      onNotice(
        on
          ? `${sandbox.name} can now wake while you are offline.`
          : `The stored Drive key was deleted. You unlock ${sandbox.name} at each boot.`,
      );
    });

  /** Wakes a stopped sandbox, or unlocks one that is already waiting for its key. */
  const wake = (sandbox: Sandbox) =>
    report(async () => {
      if (!sandbox.drive) throw new Error('This sandbox has no Drive attached.');
      // One that already waits for a key may have booted before unattended wake was turned on.
      const alone = isUnattended(sandbox) && sandbox.status !== 'awaiting_seal';
      const epoch = vault.epochNow;
      const key = alone ? null : await attachedKey(sandbox.drive);
      if (!key && !alone) return;
      assertUnlockedSince(epoch);
      if (sandbox.status !== 'awaiting_seal') {
        const woken = (await working(sandbox.id, () =>
          vaultRequest(
            `sandboxes/${sandbox.id}/wake`,
            'POST',
            alone ? { unattended: true } : undefined,
          ),
        )) as { sandbox: Sandbox };
        onSandbox(woken.sandbox);
      }
      const ready = await seal(sandbox.id, sandbox.drive.id, key, epoch);
      if (ready.status === 'running') onNotice(`${sandbox.name} is running with /drive mounted.`);
      else throw new Error(ready.errorMessage ?? `${sandbox.name} is ${ready.status}.`);
    });

  const stop = (sandbox: Sandbox) =>
    report(async () => {
      const stopped = (await working(sandbox.id, () =>
        vaultRequest(`sandboxes/${sandbox.id}/stop`, 'POST'),
      )) as { sandbox: Sandbox };
      onSandbox(stopped.sandbox);
      onNotice(`${sandbox.name} is saving its files and stopping.`);
    });

  const closeAsk = () => {
    vault.cancelUnlock();
    settle(null);
  };
  function setMode(mode: UnlockMode) {
    if (!askNow.current) return;
    askNow.current = { ...askNow.current, mode, note: undefined };
    setAsk(askNow.current);
  }
  const account = (doing: string, run: () => Promise<unknown>) => async () => {
    try {
      if (await run()) settle('ok');
      return '';
    } catch (reason) {
      return vaultFailure(reason, doing);
    }
  };

  const dialog = ask && (
    <Dialog
      title={ask.drive ? `Load the key for ${ask.drive.name}` : TITLES[ask.mode]}
      onClose={closeAsk}
    >
      {keyError && (
        <p className="sbx-form-error" role="alert">
          {keyError}
        </p>
      )}
      <UnlockDialog
        key={ask.drive?.id ?? 'account'}
        driveId={ask.drive?.id ?? ''}
        accountOnly={!ask.drive}
        agentOnly={ask.drive?.agentOnly}
        recoveryNote={ask.note}
        pendingMessage={
          ask.drive
            ? undefined
            : 'Your Account Key opens the Drive key in this browser and seals it to the sandbox.'
        }
        mode={ask.mode}
        onMode={setMode}
        onKey={(key, source) => void acceptKey(ask, key, source)}
        onClose={closeAsk}
        vault={{
          email: identity.email,
          status: vault.status,
          fingerprint: vault.fingerprint,
          hasVault: false,
          hasPasskey,
          onRetry: () => void vault.load(),
          onUnlock: (passphrase, keep) => account('unlock', () => vault.unlock(passphrase, keep))(),
          onPasskeyUnlock: (keep) =>
            account('unlock with your passkey', () => vault.unlockWithPasskey(keep))(),
          onSetup: (_old, passphrase) =>
            account('set up the passphrase', () => vault.setup(passphrase, {}))(),
          onChange: (before, after) =>
            account('change the passphrase', () => vault.change(before, after))(),
          onReset: async () => {
            try {
              await vault.reset();
              setMode('setup');
              return '';
            } catch (reason) {
              return vaultFailure(reason, 'reset the passphrase');
            }
          },
        }}
      />
    </Dialog>
  );

  return {
    vault,
    drives,
    billing,
    blocked: writeBlock(billing),
    busy,
    loadAccount,
    unlock,
    assertUnlockedSince,
    driveKeyFor,
    seal,
    wake,
    setUnattended,
    stop,
    report,
    dialog,
  };
}
export type SandboxSession = ReturnType<typeof useSandboxSession>;
