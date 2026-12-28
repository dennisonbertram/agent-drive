'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { vaultRequest } from '@/src/console/vault';
import {
  alertsFor,
  canStop,
  canWake,
  conflictPath,
  isChanging,
  isUnattended,
  ledTone,
  MOUNT_TEXT,
  sessionHours,
  STATUS_TEXT,
  wholeDriveWritable,
  writeScope,
  type RequestError,
  type Sandbox,
} from '@/src/console/sandboxes';
import { CopyButton } from '../../../copy-button';
import { AccountHeader } from '../../account-header';
import { AccountKeyBar } from '../account-key-bar';
import { DeleteDialog, RevokeDialog } from '../sandbox-dialogs';
import { usePoll, useSandboxSession } from '../use-sandbox-session';
import { WebTerminal } from '../web-terminal';

const TERMINAL_TEXT: Partial<Record<Sandbox['status'], string>> = {
  creating: 'Creating the machine…',
  starting: 'Starting the machine and mounting /drive…',
  awaiting_seal: 'The sandbox is waiting for its Drive key. Seal it to finish starting.',
  stopping: 'Saving files and stopping…',
  stopped:
    'Stopped. Everything saved under /drive is in your Drive. Wake the sandbox to open a terminal.',
  error: 'Not running. Wake the sandbox to open a terminal.',
  revoked: 'Access was revoked, so this sandbox cannot run again.',
  deleting: 'Deleting…',
};

export default function SandboxDetailClient({
  id,
  clerkEnabled,
}: {
  id: string;
  clerkEnabled: boolean;
}) {
  const router = useRouter();
  const [sandbox, setSandbox] = useState<Sandbox | null>(null);
  const [now, setNow] = useState(0);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState<'revoke' | 'delete' | null>(null);

  // Requests are numbered as they start. An answer older than the newest action or the newest
  // applied answer is dropped, so a slow poll never puts back an earlier state.
  const generation = useRef(0);
  const applied = useRef(0);
  const supersede = useCallback(() => {
    applied.current = ++generation.current;
  }, []);
  const applyAction = useCallback(
    (next: Sandbox) => {
      supersede();
      setSandbox(next);
    },
    [supersede],
  );

  const session = useSandboxSession({
    clerkEnabled,
    onSandbox: applyAction,
    onError: setError,
    onNotice: setNotice,
  });
  const { loadAccount } = session;

  const refresh = useCallback(async () => {
    const started = ++generation.current;
    try {
      const result = (await vaultRequest(`sandboxes/${encodeURIComponent(id)}`)) as {
        sandbox: Sandbox;
      };
      if (started < applied.current) return;
      applied.current = started;
      setSandbox(result.sandbox);
      setNow(Date.now());
      setLoadError('');
    } catch (reason) {
      if (started < applied.current) return;
      const { status, message } = reason as RequestError;
      // 422 or 400: the address does not hold a sandbox id at all.
      if (status === 404 || status === 400 || status === 422) setMissing(true);
      else setLoadError(message);
    }
  }, [id]);
  const load = useCallback(async () => {
    // Without the drive list, waking still works from the sandbox's own drive.
    await Promise.all([refresh(), loadAccount().catch(() => undefined)]);
  }, [refresh, loadAccount]);
  useEffect(() => {
    // Every update happens after a request has been answered, not during the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  usePoll(refresh, sandbox && isChanging(sandbox) ? 3000 : 15_000);

  const busy = session.busy.includes(id);
  const act = (run: () => Promise<void>) => {
    supersede();
    void run();
  };
  const frame = (content: ReactNode) => (
    <div className="billing-page sbx-page">
      <AccountHeader current="sandboxes" clerkEnabled={clerkEnabled} sandboxesEnabled />
      <main>
        <Link className="sbx-back" href="/console/sandboxes">
          ← All sandboxes
        </Link>
        {content}
      </main>
      {session.dialog}
    </div>
  );

  if (missing)
    return frame(
      <section className="billing-card sbx-empty">
        <h1>Sandbox not found</h1>
        <p>It was deleted, or it belongs to another account. Files it saved are in your Drive.</p>
        <Link className="button secondary" href="/console/sandboxes">
          See all sandboxes
        </Link>
      </section>,
    );
  if (!sandbox)
    return frame(
      loadError ? (
        <div className="billing-banner error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="button secondary" onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : (
        <div className="sbx-skeleton" aria-busy="true">
          <span className="sr-only" role="status">
            Loading sandbox…
          </span>
          <span />
          <span />
          <span />
        </div>
      ),
    );

  const { name, drive, status } = sandbox;
  const command = `agent-drive sandbox shell ${name}`;
  const driveHref = drive ? `/console?drive=${encodeURIComponent(drive.id)}` : '/console';

  return (
    <>
      {frame(
        <>
          <div className="sbx-title">
            <h1 title={name}>
              <span className={`sbx-led ${ledTone(sandbox)}`} aria-hidden />
              <span className="sbx-cut">{name}</span>
            </h1>
            <span className="sbx-chip" role="status" data-testid="sandbox-status">
              {STATUS_TEXT[status]}
            </span>
            <div className="sbx-row-actions">
              {status === 'awaiting_seal' && !busy && (
                <button
                  type="button"
                  className="button primary"
                  onClick={() => act(() => session.wake(sandbox))}
                >
                  Seal Drive key
                </button>
              )}
              {canWake(sandbox) && (
                <button
                  type="button"
                  className="button primary"
                  disabled={busy}
                  onClick={() => act(() => session.wake(sandbox))}
                >
                  {isUnattended(sandbox) ? 'Wake' : <>Wake &amp; re-seal</>}
                </button>
              )}
              {canStop(sandbox) && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => act(() => session.stop(sandbox))}
                >
                  Stop ($0 idle)
                </button>
              )}
              {status !== 'revoked' && status !== 'deleting' && (
                <button
                  type="button"
                  className="button secondary sbx-danger"
                  onClick={() => setModal('revoke')}
                >
                  Revoke &amp; stop
                </button>
              )}
              {status !== 'deleting' && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setModal('delete')}
                >
                  Delete
                </button>
              )}
            </div>
          </div>

          {(error || loadError) && (
            <div className="billing-banner error" role="alert">
              <span>{error || loadError}</span>
              <button
                type="button"
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => {
                  setError('');
                  setLoadError('');
                }}
              >
                ×
              </button>
            </div>
          )}
          <p className="sbx-notice" role="status">
            {notice}
          </p>
          {alertsFor(sandbox, session.blocked).map((alert) => (
            <div key={alert.title} className="billing-banner error" data-testid="sandbox-alert">
              <span>
                <strong>{alert.title}.</strong> {alert.text}
              </span>
              {alert.title.includes('402') && (
                <Link className="button secondary" href="/console/billing">
                  Open billing
                </Link>
              )}
            </div>
          ))}
          {status === 'revoked' && (
            <div className="billing-banner error" data-testid="sandbox-revoked">
              <span>
                <strong>Access revoked.</strong> The API key is dead and the machine is stopped. If
                you suspect a compromise, move your files to a new Drive with a new key.
              </span>
              <Link className="button secondary" href={driveHref}>
                Move files to a new Drive
              </Link>
            </div>
          )}
          {(canWake(sandbox) && !isUnattended(sandbox)) || status === 'awaiting_seal' ? (
            <AccountKeyBar session={session} />
          ) : null}

          <div className="sbx-command">
            <code title={command}>{command}</code>
            <CopyButton text={command} label="Copy the shell command" className="sbx-code-button" />
          </div>

          <div className="sbx-grid">
            <div className="sbx-main">
              {status === 'running' ? (
                <WebTerminal sandboxId={sandbox.id} name={name} />
              ) : (
                <div className="sbx-terminal sbx-terminal-off">{TERMINAL_TEXT[status]}</div>
              )}
              {sandbox.conflicts.length > 0 && (
                <section className="billing-card">
                  <h2>Conflicting files</h2>
                  <ul className="sbx-paths">
                    {sandbox.conflicts.map(conflictPath).map((path, index) => (
                      <li key={index} title={path}>
                        {path}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
            <aside className="sbx-rail" aria-label="Sandbox details">
              <section className="billing-card">
                <h2>Drive</h2>
                <p>
                  <Link className="sbx-cut" href={driveHref} title={drive?.name}>
                    {drive?.name ?? 'No Drive'}
                  </Link>
                </p>
                <p className="sbx-scope">
                  {wholeDriveWritable(sandbox) ? (
                    <>
                      Can read and write all files in <strong>{drive?.name}</strong>.
                    </>
                  ) : sandbox.readOnly ? (
                    <>
                      Can read all files in <strong>{drive?.name}</strong>; cannot write any.
                    </>
                  ) : (
                    <>
                      Can read all files in <strong>{drive?.name}</strong>; can write only under{' '}
                      <code>{writeScope(sandbox)}</code>.
                    </>
                  )}
                  {sandbox.dedicatedDrive && ' It cannot read any other Drive.'}
                </p>
                <dl>
                  <dt>Mount</dt>
                  <dd>{MOUNT_TEXT[sandbox.mountHealth]}</dd>
                  <dt>Pending uploads</dt>
                  <dd>{sandbox.pendingUploads}</dd>
                  <dt>Session</dt>
                  <dd>{sessionHours(sandbox, now)}</dd>
                  <dt>Stops when idle</dt>
                  <dd>
                    {sandbox.idleTimeoutSec
                      ? `after ${Math.round(sandbox.idleTimeoutSec / 60)} min`
                      : 'never'}
                  </dd>
                  <dt>Expires</dt>
                  <dd>
                    {sandbox.expiresAt ? new Date(sandbox.expiresAt).toLocaleString() : 'never'}
                  </dd>
                  <dt>Wake mode</dt>
                  <dd>{isUnattended(sandbox) ? 'Unattended' : 'You seal each boot'}</dd>
                </dl>
                {status !== 'revoked' && status !== 'deleting' && (
                  <>
                    <p className="sbx-scope" id="sbx-unattended-note">
                      {isUnattended(sandbox)
                        ? 'Agent Drive stores this Drive’s key, encrypted with AWS KMS, and opens it at each boot. Turning this off deletes the stored key.'
                        : 'Turn on unattended wake to start this sandbox while you are offline. Agent Drive then stores this Drive’s key, encrypted with AWS KMS, and opens it at each boot.'}
                    </p>
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      aria-describedby="sbx-unattended-note"
                      onClick={() =>
                        act(() => session.setUnattended(sandbox, !isUnattended(sandbox)))
                      }
                    >
                      {isUnattended(sandbox)
                        ? 'Turn off unattended wake'
                        : 'Turn on unattended wake'}
                    </button>
                  </>
                )}
              </section>
              <section className="billing-card">
                <h2>Security boundary</h2>
                <dl>
                  <dt>/drive</dt>
                  <dd>Encrypted, saved to your Drive</dd>
                  <dt>/workspace</dt>
                  <dd>Local scratch disk, never uploaded</dd>
                </dl>
              </section>
            </aside>
          </div>
        </>,
      )}
      {modal === 'revoke' && (
        <RevokeDialog
          sandbox={sandbox}
          onClose={() => setModal(null)}
          onRevoked={(next) => {
            applyAction(next);
            setModal(null);
            setNotice(`${name} was revoked.`);
          }}
        />
      )}
      {modal === 'delete' && (
        <DeleteDialog
          sandbox={sandbox}
          onClose={() => setModal(null)}
          onDeleted={() => {
            supersede();
            router.push('/console/sandboxes');
          }}
        />
      )}
    </>
  );
}
