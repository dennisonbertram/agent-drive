'use client';

import '../../styles/connect.css';
import '../../styles/authorize.css';

import { useEffect, useState } from 'react';
import { generateDriveKey } from '../../../../../packages/agent-drive/src/crypto.ts';
import { driveKeyFromPastedText, driveKeyFromRecoveryText } from '@/src/console/recovery-file';
import { verifyDriveKey } from '@/src/device/verify-key';

type Drive = { id: string; name: string; enabled: boolean };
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
        setChoice(found.drives.find((drive) => drive.enabled)?.id ?? NEW);
      },
      (failure) => setError(message(failure)),
    );
  }, [query]);

  const drive = request?.drives.find((candidate) => candidate.id === choice);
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
      if (!drive) driveKey = generateDriveKey();
      else if (needsKey) {
        const text = keyText.trim();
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

  if (done)
    return (
      <section className="panel connect-card" role="status">
        <h1>Connected</h1>
        <p>
          Return to {request?.clientName}. If nothing happened, <a href={done}>open it again</a>.
        </p>
        <a className="button secondary" href="/console">
          Open console
        </a>
      </section>
    );

  if (!request)
    return (
      <section className="panel connect-card">
        <h1>Connect an assistant</h1>
        {alert || <p role="status">Checking the request…</p>}
      </section>
    );

  if (kit) {
    const file = JSON.stringify(
      { format: 'agent-drive-key-v1', driveId: kit.driveId, key: kit.key },
      null,
      2,
    );
    const note = [
      'Agent Drive recovery kit',
      `Drive: ${kit.driveName}`,
      `Drive ID: ${kit.driveId}`,
      `Key: ${kit.key}`,
      '',
      'Anyone with this key and access to your account can open the drive. Keep it private.',
    ].join('\n');
    return (
      <section className="panel connect-card">
        <h1>Save your recovery kit</h1>
        <p>
          Signing in is enough to use this drive. Keep this copy in case you ever lose access to
          your sign-in, or want to open the drive yourself.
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
          <div className="connect-fact">
            <dt>To use it</dt>
            <dd>Open the drive in the Agent Drive console and paste this key.</dd>
          </div>
        </dl>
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
        <label className="connect-check authorize-saved">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I
          saved or printed my recovery kit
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
          Continue to {request.clientName}
        </button>
      </section>
    );
  }

  return (
    <section className="panel connect-card">
      <h1>Connect {request.clientName}?</h1>
      {email && <p className="connect-account">Signed in as {email}</p>}
      <p>
        It will be able to read, write, delete and share files in one drive. It returns to{' '}
        <code>{request.redirectTarget}</code>; approve only if you started this.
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
                {d.enabled ? '' : ' (needs its key)'}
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
        {needsKey && (
          <label>
            Drive key, or the contents of its recovery file
            <input
              type="password"
              value={keyText}
              required
              autoComplete="off"
              disabled={busy}
              onChange={(event) => setKeyText(event.target.value)}
            />
          </label>
        )}
        <p className="connect-note">
          So that signing in is enough to open this drive, Agent Drive stores its key, encrypted, on
          our servers. We can technically read files in connected drives. Your other drives stay
          unreadable to us.
        </p>
        {alert}
        <div className="connect-actions">
          <button className="button primary connect-approve" disabled={busy}>
            {busy ? 'Connecting…' : 'Approve'}
          </button>
          <a className="button secondary" href={request.denyUrl}>
            Cancel
          </a>
        </div>
      </form>
    </section>
  );
}
