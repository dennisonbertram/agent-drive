'use client';

import '../../styles/connect.css';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SignOutButton } from '@clerk/nextjs';
import { formatMetered } from '@/src/format/bytes';

// The token arrives as /claim#t=<token>. It is kept in sessionStorage (this tab only) so it
// survives the sign-in round trip, removed from the address bar at once, and sent only in POST
// bodies. It is cleared once the link is spent or useless.
const TOKEN_KEY = 'agent-drive:claim-token';

type Preview = {
  state: 'expired' | 'yours' | 'other_login' | 'has_own' | 'ready';
  user_id: string;
  reason?: 'partner' | 'deleting' | 'paid' | 'busy' | 'unsupported';
  display_name?: string | null;
  drives?: string[];
  storage_bytes?: string;
  replaces_empty?: boolean;
  merges?: boolean;
  operation?: 'attach' | 'replace' | 'merge';
  target_account_id?: string | null;
};
type View =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'state'; preview: Preview };

const SUPPORT = <a href="mailto:support@agentdrive.xyz">support@agentdrive.xyz</a>;

function stored(action: 'get' | 'set' | 'clear', value = '') {
  try {
    if (action === 'get') return sessionStorage.getItem(TOKEN_KEY);
    if (action === 'set') sessionStorage.setItem(TOKEN_KEY, value);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage can be blocked; the token then lives only in this page's memory.
  }
  return null;
}

async function post(path: string, body: unknown) {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as
    | (Partial<Omit<Preview, 'state'>> & { state?: string; error?: { message?: string } })
    | null;
  return { status: response.status, data };
}

function Card({
  tag,
  led = 'dim',
  title,
  children,
}: {
  tag: string;
  led?: 'on' | 'dim';
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="panel connect-card" role="status">
      <span className="connect-tag">
        <span className={`connect-led ${led}`} aria-hidden="true" />
        {tag}
      </span>
      <h1>{title}</h1>
      {children}
    </section>
  );
}

export default function Claim({
  account,
  clerkEnabled,
}: {
  account: string;
  clerkEnabled: boolean;
}) {
  const token = useRef<string | null>(null);
  // The login this page was rendered for (the `account` shown). A later preview for another login
  // means the session changed in another tab; the page then stops instead of mixing the two.
  const renderedUser = useRef<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  /** Asks the server what the link does now and shows it. Throws when the server can't be reached. */
  async function load(): Promise<Preview['state'] | null> {
    const { status, data } = await post('/api/claim/preview', { token: token.current });
    if (status === 401) {
      window.location.assign(`/sign-in?redirect_url=${encodeURIComponent('/claim')}`);
      return null;
    }
    if (status !== 200 || !data?.state) throw new Error(data?.error?.message ?? 'preview failed');
    const preview = data as Preview;
    renderedUser.current ??= preview.user_id;
    if (preview.user_id !== renderedUser.current) {
      setView({
        kind: 'failed',
        message: 'You signed in with a different login. Reload this page to continue.',
      });
      return null;
    }
    if (preview.state === 'yours') {
      stored('clear');
      window.location.assign('/console');
      return preview.state;
    }
    if (preview.state === 'expired') stored('clear');
    setView({ kind: 'state', preview });
    return preview.state;
  }

  useEffect(() => {
    const fragment = new URLSearchParams(window.location.hash.slice(1)).get('t');
    if (fragment) {
      stored('set', fragment);
      window.history.replaceState(null, '', window.location.pathname);
    }
    token.current = fragment ?? stored('get');
    if (!token.current) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of the URL
      setView({ kind: 'state', preview: { state: 'expired', user_id: '' } });
      return;
    }
    load().catch(() =>
      setView({
        kind: 'failed',
        message: 'Could not reach Agent Drive. Check your connection and reload this page.',
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once on mount
  }, []);

  /** Asks again with the token this page already holds (the busy screen's Try again). */
  async function retry() {
    setBusy(true);
    setError('');
    try {
      if ((await load()) === 'has_own') setError('The upload is still in progress.');
    } catch {
      setError('Could not reach Agent Drive. Check your connection and try again.');
    }
    setBusy(false);
  }

  async function confirm(preview: Preview) {
    const userId = preview.user_id;
    setBusy(true);
    setError('');
    let result: Awaited<ReturnType<typeof post>>;
    try {
      result = await post('/api/claim', {
        token: token.current,
        user_id: userId,
        operation: preview.operation,
        target_account_id: preview.target_account_id ?? null,
      });
    } catch {
      // The claim may have committed before the connection dropped: ask again what is true now.
      // A committed claim reads back as "yours", which opens the console.
      try {
        if ((await load()) === 'ready')
          setError('Could not reach Agent Drive. Nothing was changed. Try again.');
      } catch {
        setError(
          'Could not reach Agent Drive, so we can’t tell whether your drive was connected. Reload this page to check.',
        );
      }
      setBusy(false);
      return;
    }
    const { status, data } = result;
    if (status === 200 && (data?.state === 'claimed' || data?.state === 'yours')) {
      stored('clear');
      window.location.assign(data.state === 'claimed' ? '/console?claimed=1' : '/console');
      return;
    }
    if (status === 200 && data?.state === 'changed') {
      // What confirming would do changed since this page loaded: show the current preview.
      try {
        await load();
        setError('This changed since you opened the page. Review it again, then confirm.');
      } catch {
        setError('Could not reach Agent Drive. Nothing was changed. Reload this page.');
      }
      setBusy(false);
      return;
    }
    if (
      status === 200 &&
      (data?.state === 'expired' || data?.state === 'other_login' || data?.state === 'has_own')
    ) {
      if (data.state === 'expired') stored('clear');
      setView({
        kind: 'state',
        preview: {
          state: data.state,
          user_id: userId,
          ...(data.reason ? { reason: data.reason } : {}),
        },
      });
    } else {
      setError(data?.error?.message ?? 'Something went wrong. Nothing was changed. Try again.');
    }
    setBusy(false);
  }

  if (view.kind === 'loading')
    return (
      <Card tag="Checking link" led="on" title="Connect your FreePi Agent Drive">
        <p>Checking your link…</p>
      </Card>
    );

  if (view.kind === 'failed')
    return (
      <Card tag="Not reached" title="Connect your FreePi Agent Drive">
        <div role="alert" className="banner error">
          {view.message}
        </div>
      </Card>
    );

  const preview = view.preview;
  if (preview.state === 'expired' || preview.state === 'yours')
    return (
      <Card tag="Link expired" title="This link has expired">
        <p>This link has expired. Open Agent Drive again from your FreePi dashboard.</p>
      </Card>
    );

  if (preview.state === 'other_login')
    return (
      <Card tag="Already connected" title="This drive is connected to another login">
        <p>
          This FreePi Agent Drive is already connected to a different Agent Drive login. Sign in
          with that login to open it. If you think this is wrong, contact {SUPPORT}.
        </p>
        <p className="connect-account">Signed in as {account}</p>
      </Card>
    );

  if (preview.state === 'has_own') {
    const refusals: Record<string, [string, string]> = {
      partner: [
        'This login already has a FreePi drive',
        `${account} already has a FreePi drive, so another one can’t be added.`,
      ],
      deleting: [
        'This Agent Drive account is being deleted',
        `${account} is being deleted, so the FreePi drive can’t be added to it.`,
      ],
      paid: [
        'This login has billing set up',
        `${account} has billing set up, so the FreePi drive can’t be added to it.`,
      ],
      busy: [
        'FreePi is still saving to this drive',
        'An upload to your FreePi drive is still in progress.',
      ],
    };
    const [title, why] = refusals[preview.reason ?? ''] ?? [
      'This FreePi drive can’t be added here',
      `This FreePi drive can’t be added to the Agent Drive account of ${account}.`,
    ];
    if (preview.reason === 'busy')
      return (
        <Card tag="Try again soon" title={title}>
          <p>{why} Nothing was changed. Wait a minute, then try again.</p>
          {error && (
            <div role="alert" className="banner error">
              {error}
            </div>
          )}
          <button
            type="button"
            className="button primary connect-approve"
            disabled={busy}
            onClick={() => void retry()}
          >
            {busy ? 'Checking…' : 'Try again'}
          </button>
        </Card>
      );
    return (
      <Card tag="Nothing changed" title={title}>
        <p>
          {why} Nothing was changed. To open your FreePi drive, sign in with a different login, or
          contact {SUPPORT}.
        </p>
        {clerkEnabled && (
          <SignOutButton redirectUrl="/claim">
            <button type="button" className="button primary connect-approve">
              Use a different login
            </button>
          </SignOutButton>
        )}
      </Card>
    );
  }

  const drives = preview.drives ?? [];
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
        {preview.display_name && (
          <div className="connect-fact">
            <dt>From</dt>
            <dd>FreePi account {preview.display_name}</dd>
          </div>
        )}
        <div className="connect-fact">
          <dt>{drives.length === 1 ? 'Drive' : 'Drives'}</dt>
          <dd>{drives.length ? drives.join(', ') : 'No drives yet'}</dd>
        </div>
        <div className="connect-fact">
          <dt>Storage used</dt>
          <dd>{formatMetered(preview.storage_bytes ?? '0')}</dd>
        </div>
        <div className="connect-fact">
          <dt>Login</dt>
          <dd>{account}</dd>
        </div>
      </dl>
      {preview.replaces_empty && (
        <div role="note" className="banner warn" data-testid="replaces-empty">
          This login has an empty Agent Drive workspace. Confirming replaces it with your FreePi
          drive. The empty workspace has no files, agents or keys; nothing is deleted.
        </div>
      )}
      {preview.merges && (
        <div role="note" className="banner warn" data-testid="merges">
          This login already has an Agent Drive account. Confirming adds your FreePi drive to it as
          a separate drive named {drives.join(', ')}. Your other drives don’t change.
        </div>
      )}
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
          onClick={() => void confirm(preview)}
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
