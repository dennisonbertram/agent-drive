'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { generateDriveKey } from '../../../../../../packages/agent-drive/src/crypto.ts';
import { sealToAccount } from '@/src/console/account-key';
import { vaultRequest } from '@/src/console/vault';
import {
  freeSandboxName,
  NAME_RULE,
  validSandboxName,
  type RequestError,
  type Sandbox,
} from '@/src/console/sandboxes';
import { Dialog } from '../dialog';
import type { SandboxSession } from './use-sandbox-session';

/** One set of choices, kept so that sending it again cannot create a second sandbox or drive. */
type Attempt = { choices: string; idempotencyKey: string; driveId: string; newDriveKey?: string };

type Failure = { field?: 'name'; message: string; code?: string | undefined; created?: string };

export function CreateSandboxDialog({
  session,
  sandboxes,
  initialDrive,
  onCreated,
  onNotice,
  onError,
  onClose,
}: {
  session: SandboxSession;
  sandboxes: Sandbox[];
  initialDrive?: string | undefined;
  onCreated: (sandbox: Sandbox) => void;
  /** Where the outcome goes when the dialog was closed before the sandbox was ready. */
  onNotice: (message: string) => void;
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const drives = session.drives ?? [];
  const [name, setName] = useState(() => freeSandboxName(sandboxes.map((item) => item.name)));
  const [mode, setMode] = useState<'existing' | 'new'>(drives.length ? 'existing' : 'new');
  const [driveId, setDriveId] = useState(
    () => (drives.find((drive) => drive.id === initialDrive) ?? drives[0])?.id ?? '',
  );
  const [readOnly, setReadOnly] = useState(false);
  const [unattended, setUnattended] = useState(false);
  const [step, setStep] = useState('');
  /** The request is on its way, so closing the dialog no longer cancels it. */
  const [sent, setSent] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const attempt = useRef<Attempt | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      attempt.current = null;
    };
  }, []);

  // An attempt can hold a new Drive's key, which goes when the Account Key does.
  const vaultEpoch = session.vault.epochNow;
  useEffect(() => {
    attempt.current = null;
  }, [vaultEpoch]);

  const drive = drives.find((item) => item.id === driveId);
  const shownName = name || '<name>';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (step) return;
    setFailure(null);
    if (!validSandboxName(name)) return setFailure({ field: 'name', message: NAME_RULE });
    if (sandboxes.some((item) => item.name === name))
      return setFailure({ field: 'name', message: `A sandbox named “${name}” already exists.` });
    let created: string | undefined;
    const epoch = session.vault.epochNow;
    try {
      setStep('Opening the Drive key in this browser…');
      const choices = JSON.stringify([name, mode, mode === 'new' || driveId, readOnly, unattended]);
      if (attempt.current?.choices !== choices)
        attempt.current = {
          choices,
          idempotencyKey: crypto.randomUUID(),
          ...(mode === 'new'
            ? { driveId: crypto.randomUUID(), newDriveKey: generateDriveKey() }
            : { driveId }),
        };
      const current = attempt.current;
      let key: string | null = null;
      let body: Record<string, unknown>;
      if (current.newDriveKey) {
        if (!(await session.unlock())) return setStep('');
        session.assertUnlockedSince(epoch);
        const record = session.vault.record;
        if (!record) throw new Error('Your Account Key was locked. Unlock it and try again.');
        key = current.newDriveKey;
        body = {
          name,
          newDrive: {
            driveId: current.driveId,
            name: `sandbox-${name}`,
            accountKeyId: record.id,
            sealedAccountSlot: await sealToAccount(
              record.publicKey,
              record.id,
              current.driveId,
              key,
            ),
          },
        };
      } else {
        if (!drive) throw new Error('Choose a Drive.');
        key = await session.driveKeyFor(drive, () => open.current);
        if (!key) return setStep('');
        body = { name, driveId: drive.id, readOnly };
      }
      if (unattended) body = { ...body, keyMode: 'unattended_bundle', unattendedDriveKey: key };
      if (!open.current) return;
      session.assertUnlockedSince(epoch);
      setStep('Creating the sandbox…');
      setSent(true);
      const { sandbox } = (await vaultRequest('sandboxes', 'POST', body, {
        'Idempotency-Key': current.idempotencyKey,
      })) as { sandbox: Sandbox };
      created = sandbox.id;
      onCreated(sandbox);
      if (open.current) setStep('Starting the machine…');
      let sealed = false;
      const ready = await session.seal(sandbox.id, current.driveId, key, epoch, (now) => {
        if (!open.current) return;
        if (now.status === 'awaiting_seal') {
          sealed = true;
          setStep('Sealing the Drive key to the sandbox…');
        } else if (now.status === 'starting')
          setStep(sealed ? 'Mounting /drive…' : 'Starting the machine…');
      });
      if (ready.status !== 'running')
        throw new Error(ready.errorMessage ?? `The sandbox is ${ready.status}.`);
      if (open.current) router.push(`/console/sandboxes/${sandbox.id}`);
      else onNotice(`${sandbox.name} is running with /drive mounted.`);
    } catch (reason) {
      const { message, status, details } = reason as RequestError;
      // Without an answer the request may have worked, so only then is it sent again unchanged.
      if (status !== undefined && status < 500) attempt.current = null;
      if (!open.current) return onError(message);
      setStep('');
      setSent(false);
      setFailure({
        message,
        code: details?.code,
        ...(created ? { created } : {}),
        ...(status === 409 && /sandbox named/u.test(message) ? { field: 'name' } : {}),
      });
    }
  }

  return (
    <Dialog title="New sandbox" className="sbx-dialog" onClose={onClose}>
      <form className="sbx-form" noValidate onSubmit={(event) => void submit(event)}>
        <p className="sbx-tag">Cloud machine · 2 vCPU · 4 GiB</p>
        <fieldset disabled={Boolean(step)} className="sbx-fields">
          <label>
            Sandbox name
            <input
              type="text"
              name="sandbox-name"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={48}
              required
              value={name}
              aria-invalid={failure?.field === 'name'}
              aria-describedby={failure?.field === 'name' ? 'sbx-name-error' : undefined}
              onChange={(event) => {
                setName(event.target.value.toLowerCase().replace(/[^a-z0-9-]/gu, '-'));
                setFailure(null);
              }}
            />
          </label>
          {failure?.field === 'name' && (
            <p id="sbx-name-error" className="sbx-form-error" role="alert">
              {failure.message}
            </p>
          )}
          <div role="radiogroup" aria-label="Drive to mount" className="sbx-choices">
            <label className="sbx-choice">
              <input
                type="radio"
                name="drive-mode"
                checked={mode === 'existing'}
                disabled={!drives.length}
                onChange={() => setMode('existing')}
              />
              <span>
                <strong>Attach to an existing Drive</strong>
                <small>
                  Keeps every output searchable in one Drive, under{' '}
                  <code>/sandboxes/{shownName}</code>.
                </small>
              </span>
            </label>
            <label className="sbx-choice">
              <input
                type="radio"
                name="drive-mode"
                checked={mode === 'new'}
                onChange={() => setMode('new')}
              />
              <span>
                <strong>Create a dedicated isolated Drive</strong>
                <small>
                  For untrusted code. The sandbox gets its own Drive and key, and your Account Key
                  still opens it.
                </small>
              </span>
            </label>
          </div>
          {mode === 'existing' && (
            <>
              <label>
                Drive
                <select value={driveId} onChange={(event) => setDriveId(event.target.value)}>
                  {drives.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={readOnly}
                  onChange={(event) => setReadOnly(event.target.checked)}
                />
                Mount read-only
              </label>
            </>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              checked={unattended}
              aria-describedby={unattended ? 'sbx-unattended-note' : undefined}
              onChange={(event) => setUnattended(event.target.checked)}
            />
            Allow unattended wake
          </label>
          {unattended && (
            <p id="sbx-unattended-note" className="sbx-scope is-danger">
              <strong>Stores this Drive’s key with Agent Drive.</strong> The key is encrypted with
              AWS KMS and opened by the service at each boot, so the sandbox can wake while you are
              offline. Turn this off, or revoke or delete the sandbox, to delete the stored key.
            </p>
          )}
        </fieldset>
        <p className="sbx-scope" data-testid="sandbox-scope">
          {mode === 'new' ? (
            <>
              Creates a new encrypted Drive <strong>sandbox-{shownName}</strong>, sealed to your
              Account Key. This sandbox cannot read any of your other Drives.
            </>
          ) : readOnly ? (
            <>
              Can read all files in <strong>{drive?.name}</strong>; cannot write any.
            </>
          ) : (
            <>
              Can read all files in <strong>{drive?.name}</strong>; can write only under{' '}
              <code>/sandboxes/{shownName}</code>.
            </>
          )}
        </p>
        {failure && failure.field !== 'name' && (
          <p className="sbx-form-error" role="alert">
            {failure.message}{' '}
            {failure.code === 'payment_required' && (
              <Link href="/console/billing">Open billing</Link>
            )}
            {failure.code === 'rate_limited' && (
              <button type="button" className="sbx-link" onClick={onClose}>
                See running sandboxes
              </button>
            )}
            {failure.created && (
              <Link href={`/console/sandboxes/${failure.created}`}>Open the sandbox</Link>
            )}
          </p>
        )}
        <p className="sbx-step" role="status">
          {step && (
            <>
              <span className="sbx-spinner" aria-hidden /> {step}
            </>
          )}
        </p>
        <div className="sbx-dialog-actions">
          <button type="button" className="button secondary" onClick={onClose}>
            {sent ? 'Continue in background' : 'Cancel'}
          </button>
          <button className="button primary" disabled={Boolean(step) || Boolean(failure?.created)}>
            {step ? 'Creating…' : 'Create sandbox'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
