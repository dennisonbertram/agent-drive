'use client';

import Link from 'next/link';
import { useState } from 'react';
import { vaultRequest } from '@/src/console/vault';
import {
  conflictPath,
  hasUnsavedWork,
  writeScope,
  type RequestError,
  type Sandbox,
} from '@/src/console/sandboxes';
import { Dialog } from '../dialog';

const filesHref = (sandbox: Sandbox) =>
  `/console${sandbox.drive ? `?drive=${encodeURIComponent(sandbox.drive.id)}` : ''}`;

/** Runs a dialog's one request and keeps its failure inside the dialog. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RequestError | null>(null);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      setError(reason as RequestError);
      setBusy(false);
    }
  };
  return { busy, error, run, setBusy };
}

export function RevokeDialog({
  sandbox,
  onRevoked,
  onClose,
}: {
  sandbox: Sandbox;
  onRevoked: (sandbox: Sandbox) => void;
  onClose: () => void;
}) {
  const { busy, error, run } = useAction();
  return (
    <Dialog title={`Revoke ${sandbox.name}?`} className="sbx-dialog" onClose={onClose}>
      <div className="sbx-form">
        <p>
          This ends the sandbox’s access at once: its API key stops working and the machine is
          forced to stop, which clears its memory. Files it has not uploaded yet are lost.
        </p>
        <p className="sbx-scope is-danger">
          <strong>What revoking cannot undo:</strong> files already copied out of the sandbox, and
          the key for <code>{sandbox.drive?.name ?? 'its Drive'}</code> that it held, cannot be
          called back. If you suspect a compromise, move your files to a new Drive afterwards.{' '}
          <Link href={filesHref(sandbox)}>Open Files to move them</Link>
        </p>
        <p className="sbx-form-error" role="alert">
          {error?.message}
        </p>
        <div className="sbx-dialog-actions">
          <button type="button" className="button secondary" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button sbx-danger-fill"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const result = (await vaultRequest(`sandboxes/${sandbox.id}/revoke`, 'POST')) as {
                  sandbox: Sandbox;
                };
                onRevoked(result.sandbox);
              })
            }
          >
            {busy ? 'Revoking…' : 'Revoke & stop'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export function DeleteDialog({
  sandbox,
  onDeleted,
  onClose,
}: {
  sandbox: Sandbox;
  /** False when the sandbox still has to stop first; it disappears from the list by itself. */
  onDeleted: (gone: boolean) => void;
  onClose: () => void;
}) {
  const { busy, error, run, setBusy } = useAction();
  // Set only by the server's refusal of an ordinary delete. The counts this page loaded can be
  // stale, so they are shown but never decide to discard files.
  const [refused, setRefused] = useState<RequestError['details'] | null>(null);
  const unsaved = {
    pendingUploads: refused?.pendingUploads ?? sandbox.pendingUploads,
    conflicts: refused?.conflicts ?? sandbox.conflicts,
  };
  // False after a refusal when it stopped without a last report: then there is nothing to count.
  const known = hasUnsavedWork(unsaved);
  const remove = async () => {
    try {
      const result = (await vaultRequest(
        `sandboxes/${sandbox.id}${refused ? '?force=true' : ''}`,
        'DELETE',
      )) as { deleted: boolean };
      onDeleted(result.deleted);
    } catch (reason) {
      const { status, details } = reason as RequestError;
      if (status !== 409 || details?.detail !== 'unsaved_uploads') throw reason;
      setRefused(details);
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Delete ${sandbox.name}?`} className="sbx-dialog" onClose={onClose}>
      <div className="sbx-form">
        {refused ? (
          <div className="sbx-scope is-danger" role="alert">
            <p>
              {known ? (
                <>
                  <strong>Not deleted: this sandbox has unsaved work.</strong>{' '}
                  {unsaved.pendingUploads} pending{' '}
                  {unsaved.pendingUploads === 1 ? 'upload' : 'uploads'} and{' '}
                  {unsaved.conflicts.length}{' '}
                  {unsaved.conflicts.length === 1 ? 'conflict' : 'conflicts'}. Deleting now discards
                  those files.
                </>
              ) : (
                <>
                  <strong>Not deleted: this sandbox may have unsaved work.</strong> It stopped
                  before it confirmed that every file was uploaded. Wake it to save them, or delete
                  it now to discard them.
                </>
              )}
            </p>
            {unsaved.conflicts.length > 0 && (
              <ul className="sbx-paths">
                {unsaved.conflicts.map(conflictPath).map((path, index) => (
                  <li key={index} title={path}>
                    {path}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <>
            <p>
              This removes the machine and its API key. Every saved file stays in{' '}
              <code>
                {sandbox.drive?.name}:{writeScope(sandbox)}
              </code>
              .
            </p>
            {(known || sandbox.errorCode === 'unsaved_uploads') && (
              <p className="sbx-scope">
                The last report shows work that may not be saved yet. If it is still unsaved, the
                sandbox is not deleted and you choose what happens next.
              </p>
            )}
          </>
        )}
        <p className="sbx-form-error" role="alert">
          {error?.message}
        </p>
        <div className="sbx-dialog-actions">
          <button type="button" className="button secondary" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button sbx-danger-fill"
            disabled={busy}
            onClick={() => void run(remove)}
          >
            {busy ? 'Deleting…' : refused ? 'Force delete anyway' : 'Delete sandbox'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
