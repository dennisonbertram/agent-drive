'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  alertsFor,
  canStop,
  canWake,
  isChanging,
  ledTone,
  MOUNT_TEXT,
  sessionHours,
  STATUS_TEXT,
  writeScope,
  type Sandbox,
  type SandboxUsage,
} from '@/src/console/sandboxes';
import { AccountHeader } from '../account-header';
import { AccountKeyBar } from './account-key-bar';
import { CreateSandboxDialog } from './create-sandbox-dialog';
import { DeleteDialog } from './sandbox-dialogs';
import { allPages, usePoll, useSandboxSession } from './use-sandbox-session';

type Plan = { name: string; dollars: number; hours: number; concurrent: number };
type Loaded = { items: Sandbox[]; usage: SandboxUsage; at: number };

const text = (error: unknown) =>
  error instanceof Error ? error.message : 'Something went wrong. Try again.';

export default function SandboxesClient({
  clerkEnabled,
  plans,
  openCreate,
  initialDrive,
}: {
  clerkEnabled: boolean;
  plans: Plan[];
  openCreate: boolean;
  initialDrive?: string | undefined;
}) {
  const [data, setData] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [creating, setCreating] = useState({ open: openCreate, drive: initialDrive });
  const [deleting, setDeleting] = useState<Sandbox | null>(null);

  const onSandbox = useCallback(
    (sandbox: Sandbox) =>
      setData(
        (current) =>
          current && {
            ...current,
            items: current.items.some((item) => item.id === sandbox.id)
              ? current.items.map((item) => (item.id === sandbox.id ? sandbox : item))
              : [sandbox, ...current.items],
          },
      ),
    [],
  );
  const session = useSandboxSession({
    clerkEnabled,
    onSandbox,
    onError: setError,
    onNotice: setNotice,
  });
  const { loadAccount } = session;

  const refresh = useCallback(async () => {
    try {
      const { items, usage } = await allPages<Sandbox, { usage: SandboxUsage }>('sandboxes');
      setData({ items, usage, at: Date.now() });
      setLoadError('');
    } catch (reason) {
      setLoadError(text(reason));
    }
  }, []);
  const load = useCallback(async () => {
    await Promise.all([
      refresh(),
      loadAccount().catch((reason: unknown) => setLoadError(text(reason))),
    ]);
  }, [refresh, loadAccount]);
  useEffect(() => {
    // Every update happens after a request has been answered, not during the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  usePoll(refresh, data?.items.some(isChanging) ? 3000 : 15_000);
  useEffect(() => {
    // The link did its job; a reload should not open the dialog again.
    if (openCreate) window.history.replaceState(null, '', '/console/sandboxes');
  }, [openCreate]);

  const sandboxes = data?.items ?? [];
  const usage = data?.usage;
  const gated = usage?.maxConcurrent === 0;
  const canCreate = Boolean(usage && !gated && session.drives);
  const newSandbox = (
    <button
      type="button"
      className="button primary"
      disabled={!canCreate}
      onClick={() => setCreating({ open: true, drive: undefined })}
    >
      + New sandbox
    </button>
  );

  return (
    <div className="billing-page sbx-page">
      <AccountHeader current="sandboxes" clerkEnabled={clerkEnabled} />
      <main>
        <div className="billing-heading">
          <div>
            <p className="eyebrow">Cloud machines</p>
            <h1>Sandboxes</h1>
            <p>Isolated Linux machines with your encrypted Drive mounted at /drive.</p>
          </div>
          {sandboxes.length > 0 && !gated && newSandbox}
        </div>

        {loadError && (
          <div className="billing-banner error" role="alert">
            <span>{loadError}</span>
            <button type="button" className="button secondary" onClick={() => void load()}>
              Retry
            </button>
          </div>
        )}
        {error && (
          <div className="billing-banner error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss error"
              onClick={() => setError('')}
            >
              ×
            </button>
          </div>
        )}
        <p className="sbx-notice" role="status">
          {notice}
        </p>

        {!data && !loadError && (
          <div className="sbx-skeleton" aria-busy="true" data-testid="sandboxes-loading">
            <span className="sr-only" role="status">
              Loading sandboxes…
            </span>
            <span />
            <span />
            <span />
          </div>
        )}

        {gated && <UpgradeGate plans={plans} />}

        {usage && !gated && (
          <>
            {session.blocked && (
              <div className="billing-banner error" role="alert">
                <span>
                  <strong>Payment required (402).</strong> {session.blocked} Sandboxes cannot start
                  and uploads wait until it is fixed.
                </span>
                <Link className="button secondary" href="/console/billing">
                  Open billing
                </Link>
              </div>
            )}
            <AccountKeyBar session={session} />
            <section className="sbx-metrics" aria-label="Sandbox usage">
              <div className="billing-card">
                <p className="eyebrow">Included hours</p>
                <strong className="sbx-number">
                  {usage.hoursUsed.toFixed(1)} / {usage.hoursLimit}h
                </strong>
                <progress
                  aria-label="Included hours used"
                  value={Math.min(usage.hoursUsed, usage.hoursLimit)}
                  max={usage.hoursLimit}
                />
              </div>
              <div className="billing-card">
                <p className="eyebrow">Active concurrency</p>
                <strong className="sbx-number">
                  {usage.concurrent} / {usage.maxConcurrent}
                </strong>
                <small>Stopped sandboxes do not count and cost $0.</small>
              </div>
              <div className="billing-card">
                <p className="eyebrow">Key security model</p>
                <strong className="sbx-number">Device Seal (ZK)</strong>
                <small>Your browser seals the Drive key to each boot.</small>
              </div>
            </section>
          </>
        )}

        {sandboxes.flatMap((sandbox) =>
          alertsFor(sandbox, session.blocked)
            .slice(0, 1)
            .map((alert) => (
              <div key={sandbox.id} className="billing-banner error" data-testid="sandbox-alert">
                <span>
                  <strong>
                    {sandbox.name}: {alert.title}.
                  </strong>{' '}
                  {alert.text}
                </span>
                <Link
                  className="button secondary"
                  href={`/console/sandboxes/${sandbox.id}`}
                  aria-label={`Inspect ${sandbox.name}`}
                >
                  Inspect
                </Link>
              </div>
            )),
        )}

        {data && !gated && !sandboxes.length && (
          <section className="billing-card sbx-empty">
            <h2>Give your agent its own machine.</h2>
            <p>
              Start a sandbox, open its terminal here, and find everything it saves in your Drive.
              Your browser hands over the key, so our servers never see it.
            </p>
            {newSandbox}
            <p className="sbx-cli">
              Or from your terminal: <code>agent-drive sandbox create agent-box</code>
            </p>
          </section>
        )}

        {data && sandboxes.length > 0 && (
          <section
            className="table-scroll table-stack sbx-table"
            tabIndex={0}
            role="region"
            aria-label="Sandboxes"
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">Sandbox</th>
                  <th scope="col">Status</th>
                  <th scope="col">Drive &amp; write scope</th>
                  <th scope="col">Mount / sync</th>
                  <th scope="col">Session</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sandboxes.map((sandbox) => (
                  <Row
                    key={sandbox.id}
                    sandbox={sandbox}
                    now={data.at}
                    busy={session.busy.includes(sandbox.id)}
                    onStop={() => void session.stop(sandbox)}
                    onWake={() => void session.wake(sandbox)}
                    onDelete={() => setDeleting(sandbox)}
                  />
                ))}
              </tbody>
            </table>
          </section>
        )}
      </main>

      {creating.open && canCreate && (
        <CreateSandboxDialog
          session={session}
          sandboxes={sandboxes}
          initialDrive={creating.drive}
          onCreated={onSandbox}
          onNotice={setNotice}
          onError={setError}
          onClose={() => setCreating({ open: false, drive: undefined })}
        />
      )}
      {deleting && (
        <DeleteDialog
          sandbox={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={(gone) => {
            setNotice(
              gone ? `${deleting.name} was deleted.` : `${deleting.name} is stopping, then goes.`,
            );
            setDeleting(null);
            void refresh();
          }}
        />
      )}
      {session.dialog}
    </div>
  );
}

function UpgradeGate({ plans }: { plans: Plan[] }) {
  return (
    <section className="billing-card sbx-empty" data-testid="sandbox-upgrade">
      <p className="eyebrow">Developer and Team</p>
      <h2>Run your agents in the cloud, on your encrypted Drive.</h2>
      <ul className="sbx-plans">
        {plans.map((plan) => (
          <li key={plan.name}>
            <strong>
              {plan.name} · ${plan.dollars}/month
            </strong>
            <span>
              {plan.hours} sandbox hours included, {plan.concurrent} running at once
            </span>
          </li>
        ))}
      </ul>
      <Link className="button primary" href="/console/billing">
        Upgrade to run sandboxes
      </Link>
    </section>
  );
}

function Row({
  sandbox,
  now,
  busy,
  onStop,
  onWake,
  onDelete,
}: {
  sandbox: Sandbox;
  now: number;
  busy: boolean;
  onStop: () => void;
  onWake: () => void;
  onDelete: () => void;
}) {
  const { name } = sandbox;
  const href = `/console/sandboxes/${sandbox.id}`;
  const drive = sandbox.drive?.name ?? 'No Drive';
  return (
    <tr data-testid="sandbox-row">
      <td className="primary">
        <Link className="sbx-cut" href={href} title={name}>
          {name}
        </Link>
      </td>
      <td data-label="Status">
        <span className="sbx-status">
          <span className={`sbx-led ${ledTone(sandbox)}`} aria-hidden />{' '}
          {STATUS_TEXT[sandbox.status]}
        </span>
      </td>
      <td data-label="Drive">
        <span className="sbx-stack">
          <span className="sbx-cut" title={drive}>
            {drive}
          </span>
          <small className="sbx-cut" title={writeScope(sandbox)}>
            {writeScope(sandbox)}
          </small>
        </span>
      </td>
      <td data-label="Mount">
        <span className="sbx-stack">
          <span>{MOUNT_TEXT[sandbox.mountHealth]}</span>
          <small>
            {sandbox.pendingUploads} pending · {sandbox.conflicts.length}{' '}
            {sandbox.conflicts.length === 1 ? 'conflict' : 'conflicts'}
          </small>
        </span>
      </td>
      <td data-label="Session">{sessionHours(sandbox, now)}</td>
      <td className="actions">
        <span className="sbx-row-actions">
          {sandbox.status === 'running' && (
            <Link className="button secondary" href={href} aria-label={`Open a shell in ${name}`}>
              Shell
            </Link>
          )}
          {sandbox.status === 'awaiting_seal' && !busy && (
            <button
              type="button"
              className="button secondary"
              aria-label={`Seal the Drive key to ${name}`}
              onClick={onWake}
            >
              Seal key
            </button>
          )}
          {canWake(sandbox) && (
            <button
              type="button"
              className="button secondary"
              aria-label={`Wake ${name}`}
              disabled={busy}
              onClick={onWake}
            >
              Wake
            </button>
          )}
          {canStop(sandbox) && (
            <button
              type="button"
              className="button secondary"
              aria-label={`Stop ${name}`}
              onClick={onStop}
            >
              Stop
            </button>
          )}
          {sandbox.status !== 'deleting' && (
            <button
              type="button"
              className="button secondary"
              aria-label={`Delete ${name}`}
              onClick={onDelete}
            >
              Delete
            </button>
          )}
        </span>
      </td>
    </tr>
  );
}
