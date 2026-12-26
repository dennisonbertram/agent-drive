'use client';

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useReverification, useUser } from '@clerk/nextjs';
import type { TraceInboxRecord } from '../../../../../packages/agent-drive/src/trace-inbox.ts';
import { startIdleLock } from '@/src/console/idle-lock';
import { suspendNativeDialog } from '@/src/console/native-dialog-suspension';
import { persistedAccountKey, vaultLockPeers } from '@/src/console/persisted-key';
import { Vault, vaultRequest, type LockReason } from '@/src/console/vault';

// Test auth runs without a Clerk provider, where Clerk's hooks cannot be used.
export const passThrough = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => fn;
export function isClerkReverificationResult(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'clerk_error' in value;
}
export function useClerkIdentity() {
  const { isLoaded, user } = useUser();
  return {
    loaded: isLoaded,
    userId: user?.id ?? null,
    email: user?.primaryEmailAddress?.emailAddress ?? '',
  };
}
export function useNoIdentity() {
  return { loaded: true, userId: null as string | null, email: '' };
}
// Clerk's reverification cancel, or any other failure, as one line for a form.
export function vaultFailure(reason: unknown, doing: string) {
  if ((reason as { code?: string } | null)?.code === 'reverification_cancelled')
    return `Confirm it’s you to ${doing}.`;
  return reason instanceof Error ? reason.message : 'Something went wrong. Please try again.';
}

/**
 * Can this browser run a passkey ceremony with the PRF extension? WebAuthn missing or an
 * explicit `extension:prf: false` means no; an unknown answer still gets the option — the
 * ceremony itself reports when this device cannot run it.
 */
export async function detectPasskey() {
  if (
    typeof PublicKeyCredential === 'undefined' ||
    typeof navigator.credentials?.create !== 'function'
  )
    return false;
  try {
    const capabilities = await PublicKeyCredential.getClientCapabilities?.();
    return capabilities?.['extension:prf'] !== false;
  } catch {
    return true;
  }
}

/**
 * The account key for a page outside Files: the same Vault, unlock rules and lock rules. It is
 * dropped when the page unmounts, after 30 idle minutes, on sign-out, and when another tab locks
 * this browser.
 */
export function useVault({
  clerkEnabled,
  onLocked,
  onNotice,
}: {
  clerkEnabled: boolean;
  onLocked: (reason: LockReason) => void;
  onNotice: (line: string) => void;
}) {
  // clerkEnabled is constant for the life of the deployment, so the hook order never changes.
  const useIdentity = clerkEnabled ? useClerkIdentity : useNoIdentity;
  const identity = useIdentity();
  const [, changed] = useReducer((count: number) => count + 1, 0);

  // Clerk's prompt cannot be used underneath a native modal, so open dialogs step aside for it.
  const resumeDialogs = useRef<(() => void)[]>([]);
  const strictFetcher = useCallback(async (path: string, method?: string, body?: unknown) => {
    const result = await vaultRequest(path, method, body);
    if (isClerkReverificationResult(result) && !resumeDialogs.current.length)
      resumeDialogs.current = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].map(
        suspendNativeDialog,
      );
    return result;
  }, []);
  const useWrap = (clerkEnabled ? useReverification : passThrough) as typeof passThrough;
  // The refs below are read when a request runs, never while rendering.
  // eslint-disable-next-line react-hooks/refs
  const strictRequest = useWrap(strictFetcher);

  // The vault outlives any one render, so it reads the current values through this ref.
  const latest = useRef({ identity, strictRequest, onLocked, onNotice });
  useEffect(() => {
    latest.current = { identity, strictRequest, onLocked, onNotice };
  });

  // eslint-disable-next-line react-hooks/refs
  const [vault] = useState(() => {
    const drive = (id: string) => `drives/${encodeURIComponent(id)}`;
    const get = async <T>(path: string) => (await vaultRequest(path)) as T;
    return new Vault({
      request: vaultRequest,
      strict: async (path, method, body) => {
        try {
          return await latest.current.strictRequest(path, method, body);
        } finally {
          const resume = resumeDialogs.current;
          resumeDialogs.current = [];
          for (const open of resume) open();
        }
      },
      envelope: async (id, path) => {
        const { items } = await get<{ items: { wrappedKey?: string }[] }>(
          `${drive(id)}/versions?path=${encodeURIComponent(path)}&limit=1`,
        );
        if (!items[0]?.wrappedKey) throw new Error('The file’s key could not be read.');
        return items[0].wrappedKey;
      },
      anyPath: async (id) => {
        // A trashed file still proves a key when every live one is gone.
        for (const list of ['search', 'trash']) {
          const { items } = await get<{ items: { path: string }[] }>(
            `${drive(id)}/${list}?limit=1`,
          );
          if (items[0]) return items[0].path;
        }
        return undefined;
      },
      inbox: async (id) =>
        (await get<{ inbox: TraceInboxRecord | null }>(`${drive(id)}/trace-inbox`)).inbox,
      persisted: persistedAccountKey,
      peers: vaultLockPeers,
      owner: () => latest.current.identity.userId,
      onLocked: (reason) => latest.current.onLocked(reason),
      onChange: changed,
      onNotice: (line) => latest.current.onNotice(line),
    });
  });

  useEffect(() => vault.subscribePeers(), [vault]);
  // Before Clerk has loaded, a stored key would be judged against the wrong owner.
  useEffect(() => {
    if (!identity.loaded) return;
    void vault.load();
    return () => vault.clear();
  }, [vault, identity.loaded]);
  const lastUser = useRef(identity.userId);
  useEffect(() => {
    const before = lastUser.current;
    lastUser.current = identity.userId;
    if (before === null || before === identity.userId) return;
    // Sign-out or another user: forget the key, then reload so nothing of the old user stays.
    vault.clearBrowser();
    // clearBrowser() reports no lock, and the reload waits for IndexedDB. Whatever still holds a
    // key of the old user has to stop now.
    latest.current.onLocked('manual');
    void persistedAccountKey
      .clear()
      .catch(() => undefined)
      .finally(() => window.location.reload());
  }, [vault, identity.userId]);
  const unlocked = vault.status === 'unlocked';
  useEffect(() => {
    if (!unlocked) return;
    const idle = startIdleLock({ onIdle: () => vault.lock('idle') });
    return () => idle.stop();
  }, [vault, unlocked]);

  const [passkeyCapable, setPasskeyCapable] = useState(false);
  useEffect(() => {
    let mounted = true;
    void detectPasskey().then((capable) => {
      if (mounted) setPasskeyCapable(capable);
    });
    return () => {
      mounted = false;
    };
  }, []);

  return { vault, identity, passkeyCapable };
}
