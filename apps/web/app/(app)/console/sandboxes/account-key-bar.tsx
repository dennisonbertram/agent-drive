'use client';

import type { SandboxSession } from './use-sandbox-session';

/** Whether the Account Key is in this tab, and the button that changes it. */
export function AccountKeyBar({ session }: { session: SandboxSession }) {
  const { vault } = session;
  if (vault.status === 'loading') return null;
  const open = () => void session.report(async () => void (await session.unlock()));
  if (vault.status === 'unlocked')
    return (
      <div className="sbx-keybar">
        <span>
          <span className="sbx-led ok" aria-hidden /> Account Key unlocked in this tab
        </span>
        <button type="button" className="sbx-link" onClick={() => void vault.lock('manual')}>
          Lock
        </button>
      </div>
    );
  const [text, action] =
    vault.status === 'none'
      ? ['Set up your Account Key to create and wake sandboxes.', 'Set up']
      : vault.status === 'error'
        ? [vault.loadError, 'Retry']
        : ['Account Key locked. Unlock it to create and wake sandboxes.', 'Unlock Account Key'];
  return (
    <div className="billing-banner sbx-lock" data-testid="account-key-locked">
      <span>{text}</span>
      <button type="button" className="button secondary" onClick={open}>
        {action}
      </button>
    </div>
  );
}
