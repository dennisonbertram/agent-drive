'use client';

import '../../styles/connect.css';
import '../../styles/authorize.css';

import { useEffect, useState } from 'react';
import { generateDriveKey } from '../../../../../packages/agent-drive/src/crypto.ts';
import { recoveryKit } from '../../../../../packages/agent-drive/src/recovery-kit.ts';
import { driveKeyFromPastedText, driveKeyFromRecoveryText } from '@/src/console/recovery-file';
import { verifyDriveKey } from '@/src/device/verify-key';

// legacy: the drive still has a key copy from before key locking, which the server can open.
type Drive = { id: string; name: string; enabled: boolean; legacy: boolean };
type Request = { clientName: string; redirectTarget: string; denyUrl: string; drives: Drive[] };
type Approved = { redirectUrl: string; driveId: string; driveName: string };

const NEW = 'new';

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const result = await fetch(`/api/console/${path}`, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await result.json().catch(() => ({}));
  if (result.status === 401) window.location.reload();
  if (!result.ok) throw new Error(data.error?.message ?? 'The request could not be completed.');
  return data as T;
}

const message = (error: unknown) => (error instanceof Error ? error.message : 'Something failed.');

function freeName(drives: Drive[]) {
  const taken = new Set(drives.map((drive) => drive.name));
  let name = 'Assistant';
  for (let n = 2; taken.has(name); n += 1) name = `Assistant ${n}`;
  return name;
}

export default function Authorize({ query, email }: { query: string; email: string }) {
  const [request, setRequest] = useState<Request | null>(null);
  const [choice, setChoice] = useState(NEW);
  const [name, setName] = useState('Assistant');
  const [keyText, setKeyText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [kit, setKit] = useState<(Approved & { key: string }) | null>(null);
  const [saved, setSaved] = useState(false);
  const [done, setDone] = useState('');

  useEffect(() => {
    api<Request>(`oauth/request?${query}`).then(
      (found) => {
        setRequest(found);
        setName(freeName(found.drives));
      },
      (failure) => setError(message(failure)),
    );
  }, [query]);

  const drive = request?.drives.find((candidate) => candidate.id === choice);
  // A connected drive's key is optional: without it the assistant unlocks with its saved code.
  const needsKey = !!drive && !drive.enabled;

  function finish(url: string) {
    setDone(url);
    window.location.assign(url);
  }

  async function approve() {
    setError('');
    setBusy(true);
    try {
      let driveKey: string | undefined;
      const text = keyText.trim();
      if (!drive) driveKey = generateDriveKey();
      else if (text) {
        driveKey = text.startsWith('{')
          ? driveKeyFromRecoveryText(text, drive.id)
          : driveKeyFromPastedText(text, drive.id);
        if ((await verifyDriveKey(api, drive.id, driveKey)) === 'mismatch')
          throw new Error('That key belongs to a different drive.');
      }
      const approved = await api<Approved>('oauth/approve', 'POST', {
        params: Object.fromEntries(new URLSearchParams(query)),
        ...(drive ? { driveId: drive.id } : { newDriveName: name.trim() }),
        ...(driveKey ? { driveKey } : {}),
      });
      setKeyText('');
      // Only a key made on this page has no other copy yet.
      if (!drive && driveKey) setKit({ ...approved, key: driveKey });
      else finish(approved.redirectUrl);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  const alert = error && (
    <p role="alert" className="banner error">
      {error}
    </p>
  );

  if (!request)
    return (
      <section className="panel connect-card">
        <span className="connect-tag">
          <span className={`connect-led ${error ? 'dim' : 'on'}`} aria-hidden="true" />
          {error ? 'Request refused' : 'Checking'}
        </span>
        <h1>Connect an assistant</h1>
        {alert}
        {error ? (
          <p>Nothing was connected. Go back to your assistant and start again.</p>
        ) : (
          <p role="status">Checking the request…</p>
        )}
      </section>
    );

  // A host for a website, host:port for a program on this computer, or "scheme://" for an app.
  const target = request.redirectTarget;
  const targetKind = target.endsWith('://')
    ? 'This link opens an app on your device, not a website. '
    : /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/u.test(target)
      ? 'This address is a program on this computer, not a website. '
      : '';

  if (done)
    return (
      <section className="panel connect-card approved" role="status">
        <span className="connect-tag">
          <span className="connect-led on" aria-hidden="true" />
          Approval saved
        </span>
        <h1>
          Access approved for <bdi>{request.clientName}</bdi>
        </h1>
        <p>
          Your browser is going back to <code className="connect-cmd">{target}</code> to finish. If
          nothing happens, <a href={done}>open that link again</a>.
        </p>
        <a className="button secondary" href="/console">
          Open console
        </a>
      </section>
    );

  if (kit) {
    const { file: recoveryFile, note } = recoveryKit(kit);
    const file = JSON.stringify(recoveryFile, null, 2);
    return (
      <section className="panel connect-card">
        <span className="connect-tag">
          <span className="connect-led on" aria-hidden="true" />
          New drive created
        </span>
        <h1>Save your recovery kit</h1>
        <p>
          This is the key to your new drive. You need it to open the drive yourself, so save it now.
          This page does not show it again, but <bdi>{request.clientName}</bdi> can fetch it while
          connected, for example to email it to you. Revoking its access does not take back a key it
          already has.
        </p>
        <dl className="connect-facts recovery-kit">
          <div className="connect-fact">
            <dt>Drive</dt>
            <dd>{kit.driveName}</dd>
          </div>
          <div className="connect-fact">
            <dt>Drive ID</dt>
            <dd>
              <code>{kit.driveId}</code>
            </dd>
          </div>
          <div className="connect-fact">
            <dt>Key</dt>
            <dd>
              <code>{kit.key}</code>
            </dd>
          </div>
        </dl>
        <p className="connect-explain">
          To use it, open the drive in the Agent Drive console and paste this key. Keep it private:
          anyone with this key and access to your account can open the drive.
        </p>
        <div className="connect-actions recovery-actions">
          <button type="button" className="button secondary" onClick={() => window.print()}>
            Print
          </button>
          <a
            className="button secondary"
            download={`agent-drive-${kit.driveId}.key.json`}
            href={`data:application/json;charset=utf-8,${encodeURIComponent(file)}`}
          >
            Download
          </a>
          <a
            className="button secondary"
            href={`mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(
              'Agent Drive recovery kit',
            )}&body=${encodeURIComponent(note)}`}
          >
            Email it to myself
          </a>
        </div>
        <label className="authorize-saved">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          <span>I saved or printed my recovery kit</span>
        </label>
        <button
          type="button"
          className="button primary connect-approve"
          disabled={!saved}
          onClick={() => {
            // Best effort: records the backup for the console's reminder, never blocks the return.
            void api(`drives/${kit.driveId}/key-backup`, 'POST', { method: 'file' })
              .catch(() => undefined)
              .then(() => finish(kit.redirectUrl));
          }}
        >
          Continue to <bdi>{request.clientName}</bdi>
        </button>
      </section>
    );
  }

  return (
    <section className="panel connect-card">
      <span className="connect-tag">
        <span className="connect-led on" aria-hidden="true" />
        Connection request
      </span>
      <h1>
        Connect <bdi>{request.clientName}</bdi>?
      </h1>
      {email && <p className="connect-account">Signed in as {email}</p>}
      <p className="connect-summary">
        It will be able to read, write, delete and share files in one drive, and fetch that drive’s
        key. Revoking its access later does not take back a key it already has.
      </p>
      <dl className="connect-facts authorize-target">
        <div className="connect-fact">
          <dt>Approving sends you to</dt>
          <dd>{target}</dd>
        </div>
      </dl>
      <p className="connect-explain">
        {targetKind}Agent Drive does not verify the name “<bdi>{request.clientName}</bdi>”; any app
        can use it. Approve only if you started this and you expect to go to this address.
      </p>
      <form
        className="connect-existing authorize-form"
        onSubmit={(event) => {
          event.preventDefault();
          void approve();
        }}
      >
        <label>
          Drive
          <select
            value={choice}
            disabled={busy}
            onChange={(event) => {
              setChoice(event.target.value);
              setKeyText('');
              setError('');
            }}
          >
            <option value={NEW}>New drive</option>
            {request.drives.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
                {d.enabled ? ' (connected)' : ' (needs its key)'}
              </option>
            ))}
          </select>
        </label>
        {!drive && (
          <label>
            Drive name
            <input
              value={name}
              required
              maxLength={128}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        )}
        {drive && (
          <>
            <label>
              Drive key
              <input
                type="password"
                value={keyText}
                required={needsKey}
                autoComplete="off"
                disabled={busy}
                aria-describedby="authorize-key-hint"
                onChange={(event) => setKeyText(event.target.value)}
              />
            </label>
            <p className="connect-hint" id="authorize-key-hint">
              {needsKey ? (
                'Paste the drive key, or the contents of the drive’s recovery file.'
              ) : (
                <>
                  Optional if <bdi>{request.clientName}</bdi> saved its recovery code.
                </>
              )}
            </p>
          </>
        )}
        <p className="banner">
          <strong>
            {drive?.legacy ? (
              'Agent Drive can still open this drive’s older stored key.'
            ) : (
              <>
                The stored key opens only with <bdi>{request.clientName}</bdi>’s access.
              </>
            )}
          </strong>{' '}
          While <bdi>{request.clientName}</bdi> uses the drive, our server handles its files
          unencrypted.
        </p>
        {alert}
        <div className="connect-actions">
          <button className="button primary connect-approve" disabled={busy}>
            {busy ? 'Connecting…' : 'Approve'}
          </button>
          <a className="connect-deny" href={request.denyUrl}>
            Deny
          </a>
        </div>
      </form>
      <p className="connect-note">You can revoke access any time in Console, API keys.</p>
    </section>
  );
}
