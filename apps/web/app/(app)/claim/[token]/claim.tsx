'use client';

import '../../../styles/connect.css';
import { useState } from 'react';
import { SignOutButton } from '@clerk/nextjs';

type State = 'ready' | 'expired' | 'other_login' | 'has_own';

const SUPPORT = <a href="mailto:support@agentdrive.xyz">support@agentdrive.xyz</a>;

export default function Claim({
  token,
  account,
  clerkEnabled,
  initial,
  drives,
  storage,
}: {
  token: string;
  account: string;
  clerkEnabled: boolean;
  initial: State;
  drives: string[];
  storage: string;
}) {
  const [state, setState] = useState<State>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/claim', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const body = (await response.json().catch(() => null)) as {
        state?: string;
        error?: { message?: string };
      } | null;
      if (response.ok && (body?.state === 'claimed' || body?.state === 'yours')) {
        window.location.assign(body.state === 'claimed' ? '/console?claimed=1' : '/console');
        return;
      }
      if (
        response.ok &&
        (body?.state === 'expired' || body?.state === 'other_login' || body?.state === 'has_own')
      ) {
        setState(body.state);
      } else {
        setError(body?.error?.message ?? 'Something went wrong. Nothing was changed. Try again.');
      }
      setBusy(false);
    } catch {
      setError(
        'Could not reach Agent Drive. Nothing was changed. Check your connection and try again.',
      );
      setBusy(false);
    }
  }

  if (state === 'expired')
    return (
      <section className="panel connect-card" role="status">
        <span className="connect-tag">
          <span className="connect-led dim" aria-hidden="true" />
          Link expired
        </span>
        <h1>This link has expired</h1>
        <p>This link has expired. Open Agent Drive again from your FreePi dashboard.</p>
      </section>
    );

  if (state === 'other_login')
    return (
      <section className="panel connect-card" role="status">
        <span className="connect-tag">
          <span className="connect-led dim" aria-hidden="true" />
          Already connected
        </span>
        <h1>This drive is connected to another login</h1>
        <p>
          This FreePi Agent Drive is already connected to a different Agent Drive login. Sign in
          with that login to open it. If you think this is wrong, contact {SUPPORT}.
        </p>
        <p className="connect-account">Signed in as {account}</p>
      </section>
    );

  if (state === 'has_own')
    return (
      <section className="panel connect-card" role="status">
        <span className="connect-tag">
          <span className="connect-led dim" aria-hidden="true" />
          Nothing changed
        </span>
        <h1>This login already has its own Agent Drive</h1>
        <p>
          {account} already has an Agent Drive account, and two accounts can’t be combined. Nothing
          was changed. To open your FreePi drive here, sign in with a different login, or contact{' '}
          {SUPPORT}.
        </p>
        {clerkEnabled && (
          <SignOutButton redirectUrl={`/claim/${token}`}>
            <button type="button" className="button primary connect-approve">
              Use a different login
            </button>
          </SignOutButton>
        )}
      </section>
    );

  return (
    <section className="panel connect-card">
      <span className="connect-tag">
        <span className="connect-led on" aria-hidden="true" />
        From FreePi
      </span>
      <h1>Connect your FreePi Agent Drive to this Agent Drive login</h1>
      <p className="connect-account">Signed in as {account}</p>
      <p>
        After you confirm, this login opens the drive FreePi made for you in the Agent Drive
        console. FreePi keeps working as before.
      </p>
      <dl className="connect-facts connect-rows">
        <div className="connect-fact">
          <dt>{drives.length === 1 ? 'Drive' : 'Drives'}</dt>
          <dd>{drives.length ? drives.join(', ') : 'No drives yet'}</dd>
        </div>
        <div className="connect-fact">
          <dt>Storage used</dt>
          <dd>{storage}</dd>
        </div>
        <div className="connect-fact">
          <dt>Login</dt>
          <dd>{account}</dd>
        </div>
      </dl>
      {error && (
        <div role="alert" className="banner error">
          {error}
        </div>
      )}
      <div className="connect-actions">
        <button
          type="button"
          className="button primary connect-approve"
          disabled={busy}
          onClick={() => void confirm()}
        >
          {busy ? 'Connecting…' : 'Confirm'}
        </button>
      </div>
      <p className="connect-note">
        Your files stay encrypted with the key on your computer. Agent Drive can’t read them.
      </p>
    </section>
  );
}
