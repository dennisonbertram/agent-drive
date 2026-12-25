'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  driveKeyFromPastedText,
  driveKeyFromRecoveryText,
  keySource,
} from '@/src/console/recovery-file';
import type { Source } from '@/src/console/webhook-setup';
import type { VaultStatus } from '@/src/console/vault';
import { CopyButton } from '../copy-button';
import { NewPassphraseForm, PassphraseForm, ResetForm, sealCommand } from './vault-forms';

export type UnlockMode =
  | 'passphrase'
  | 'recovery'
  | 'setup'
  | 'change'
  | 'reset'
  | 'passkey'
  | 'passkeyAdd';
export type VaultActions = {
  email: string;
  status: VaultStatus;
  onRetry: () => void;
  /** Account-key fingerprint ('' until known); copied seal commands carry it. */
  fingerprint?: string;
  /** True when a passphrase exists for this account, so recovery mode can offer it. */
  hasVault: boolean;
  /** True when the account record carries a passkey wrap this browser may open. */
  hasPasskey?: boolean;
  onUnlock: (passphrase: string, keepUnlocked: boolean) => Promise<string>;
  /** 'passkey' mode: the checkbox tells it whether to keep this browser unlocked. */
  onPasskeyUnlock?: (keepUnlocked: boolean) => Promise<string>;
  /** 'passkeyAdd' mode: the typed passphrase verifies the account once. */
  onAddPasskey?: (passphrase: string) => Promise<string>;
  onSetup: (_old: string, passphrase: string) => Promise<string>;
  onChange: (oldPassphrase: string, newPassphrase: string) => Promise<string>;
  onReset: () => Promise<string>;
};

// Copies only this drive's key, not the agent's API key or other drives, and clears it after 60 s.
const clipboardExport = (driveId: string) =>
  `agent-drive credentials export --drive ${driveId} --to clipboard`;
// Exports only this drive's key, not the agent's API key or other drives.
const recoveryExport = (driveId: string) =>
  `agent-drive credentials export --drive ${driveId} --recovery-file agent-drive-${driveId}.key.json`;

/** Body of the "Load the key" dialog. Errors stay here so the dialog never changes size. */
export function UnlockDialog({
  driveId,
  pendingMessage,
  onKey,
  mode,
  onMode,
  vault,
  recoveryNote,
  agentOnly,
  accountOnly,
  onClose,
}: {
  driveId: string;
  pendingMessage?: string | undefined;
  onKey: (key: string, source: Exclude<Source, 'trusted'>) => void;
  mode: UnlockMode;
  onMode: (mode: UnlockMode) => void;
  vault: VaultActions;
  recoveryNote?: string | undefined;
  /** Agent-only drives have no account copy: the file-or-key path is the only honest one. */
  agentOnly?: boolean | undefined;
  /** The caller needs the account key itself, so a drive's recovery file is not offered. */
  accountOnly?: boolean | undefined;
  /** Closes the whole dialog (the passkey step's Cancel button). */
  onClose?: (() => void) | undefined;
}) {
  const [afterReset, setAfterReset] = useState(false);
  const [error, setError] = useState('');
  const [pasted, setPasted] = useState('');
  const root = useRef<HTMLDivElement>(null);
  // The dialog only focuses its first field when it opens; a mode change needs the same.
  const firstMode = useRef(true);
  useEffect(() => {
    if (firstMode.current) {
      firstMode.current = false;
      return;
    }
    root.current
      ?.querySelector<HTMLElement>('[data-autofocus], input:not([type=checkbox]):not([readonly])')
      ?.focus();
  }, [mode]);

  // Only the latest attempt for this open dialog may load a key. Closing the dialog, changing
  // drive, choosing again or pasting invalidates reads still in flight.
  const attempt = useRef(0);
  useEffect(() => {
    const current = attempt;
    return () => {
      current.current += 1;
    };
  }, [driveId]);

  function loadPasted(text: string) {
    setError('');
    // Never keep a pasted secret around, whether or not it worked.
    setPasted('');
    attempt.current += 1;
    try {
      // The CLI copies recovery-file JSON, which names its drive, so even an empty drive can be
      // confirmed; a raw key or an adcred1. bundle still works.
      if (text.trim().startsWith('{'))
        onKey(driveKeyFromRecoveryText(text.trim(), driveId), 'recovery-file');
      else onKey(driveKeyFromPastedText(text, driveId), keySource(text));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'That key is not valid.');
    }
  }

  async function choose(file?: File) {
    if (!file) return;
    setError('');
    const mine = ++attempt.current;
    try {
      // An oversize file is rejected without reading it; '' fails the same way as non-JSON.
      const text = file.size > 16_384 ? '' : await file.text();
      if (mine !== attempt.current) return;
      onKey(driveKeyFromRecoveryText(text, driveId), 'recovery-file');
    } catch (reason) {
      if (mine !== attempt.current) return;
      setError(reason instanceof Error ? reason.message : 'That file could not be read.');
    }
  }

  if (mode === 'passphrase')
    return (
      <div className="unlock" ref={root}>
        <PassphraseForm
          email={vault.email}
          onUnlock={vault.onUnlock}
          onRecovery={accountOnly ? undefined : () => onMode('recovery')}
          onForgot={() => onMode('reset')}
          note={pendingMessage}
        />
        {vault.hasPasskey && vault.onPasskeyUnlock && (
          <p className="unlock-help">
            This account has a passkey too.{' '}
            <button type="button" onClick={() => onMode('passkey')}>
              Use the passkey instead
            </button>
          </p>
        )}
      </div>
    );
  if (mode === 'passkey')
    return (
      <div className="unlock" ref={root}>
        <PasskeyUnlockForm
          note={pendingMessage}
          onUnlock={vault.onPasskeyUnlock ?? (async () => 'Passkey unlock is unavailable.')}
          onPassphrase={() => onMode('passphrase')}
          onCancel={onClose}
        />
      </div>
    );
  if (mode === 'passkeyAdd')
    return (
      <div className="unlock" ref={root}>
        <PasskeyEnrollForm
          email={vault.email}
          onAdd={vault.onAddPasskey ?? (async () => 'Passkey setup is unavailable.')}
          onCancel={onClose}
        />
      </div>
    );
  if (mode === 'setup')
    return (
      <div className="unlock" ref={root}>
        {afterReset && (
          <p className="unlock-help" role="status">
            Your old account key is gone. After you set a new passphrase, each agent must pin the
            new key. The key menu on Files then shows the exact <code>account seal --repin</code>{' '}
            command to copy and run on each agent&rsquo;s machine. Drives from before the reset need
            their recovery file once (or an agent re-pins them); after that this passphrase opens
            them.
          </p>
        )}
        <NewPassphraseForm
          email={vault.email}
          submitLabel="Create"
          busyLabel="Creating… this takes a few seconds."
          onSubmit={vault.onSetup}
        />
      </div>
    );
  if (mode === 'change')
    return (
      <div className="unlock" ref={root}>
        <NewPassphraseForm
          current
          email={vault.email}
          submitLabel="Change passphrase"
          busyLabel="Changing… this takes a few seconds."
          onSubmit={vault.onChange}
        />
      </div>
    );
  if (mode === 'reset')
    return (
      <div className="unlock" ref={root}>
        <ResetForm
          onReset={async () => {
            const message = await vault.onReset();
            if (!message) setAfterReset(true);
            return message;
          }}
        />
      </div>
    );

  return (
    <div className="unlock" ref={root}>
      {(vault.status === 'loading' || vault.status === 'error') && (
        <>
          <p role="status">
            {vault.status === 'loading'
              ? 'Checking passphrase status…'
              : 'Couldn’t check passphrase status. Retry or use a recovery file.'}
          </p>
          <button
            type="button"
            className="button secondary"
            disabled={vault.status === 'loading'}
            onClick={vault.onRetry}
          >
            {vault.status === 'loading' ? 'Checking…' : 'Retry'}
          </button>
        </>
      )}
      {recoveryNote && <p role="status">{recoveryNote}</p>}
      {pendingMessage && <p>{pendingMessage}</p>}
      <form
        className="unlock-steps"
        onSubmit={(event) => {
          event.preventDefault();
          loadPasted(pasted);
        }}
      >
        <p className="unlock-step">
          <span className="unlock-step-number">1</span>
          {agentOnly
            ? 'On the computer of the agent that created this drive, run:'
            : 'On a computer where your agent has this drive, run:'}
        </p>
        <div className="trace-command">
          <code>{clipboardExport(driveId)}</code>
          <CopyButton text={clipboardExport(driveId)} label="Copy key copy command" />
        </div>
        <p className="unlock-help">
          That works on macOS and Windows. On Linux, run <code>{recoveryExport(driveId)}</code>{' '}
          <CopyButton text={recoveryExport(driveId)} label="Copy credentials export command" /> and
          paste the file&rsquo;s contents here, or choose the file below. Keep that file private:
          anyone with it can read this drive, and it may be your only backup of the key.
        </p>
        <label className="unlock-step">
          <span className="unlock-step-number">2</span>
          Paste the key here
          {/* A drive key is not a password: keep password managers from offering to save it. */}
          <input
            type="password"
            autoComplete="one-time-code"
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            spellCheck={false}
            required
            data-autofocus
            placeholder="Paste with ⌘V or Ctrl+V"
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
            onPaste={(event) => {
              // Pasting is the whole step: load at once instead of waiting for a click.
              const text = event.clipboardData.getData('text');
              if (!text.trim()) return;
              event.preventDefault();
              loadPasted(text);
            }}
          />
        </label>
        <p className="field-error" role="alert">
          {error}
        </p>
        <button className="button primary">Unlock</button>
        <p className="unlock-help">
          The key stays in this tab only. It is cleared when you reload, or after 30 minutes without
          use. If the command says <code>--drive only works with --recovery-file</code>, update the
          CLI with <code>npm install -g @dennisonbertram/agent-drive</code>. Don&rsquo;t drop{' '}
          <code>--drive</code>: that copies every key on the computer.
        </p>
      </form>
      <div className="unlock-file">
        <span>Have a recovery file (agent-drive-….key.json)?</span>
        <span className="button secondary">Choose recovery file</span>
        <input
          type="file"
          aria-label="Choose recovery file"
          onChange={(event) => {
            void choose(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </div>
      {vault.status === 'none' && !agentOnly && (
        <p className="unlock-help">
          Don&rsquo;t want to paste a key every time?{' '}
          <button type="button" className="unlock-link" onClick={() => onMode('setup')}>
            Set up a passphrase
          </button>{' '}
          and every drive your agents add opens with it.
        </p>
      )}
      <details>
        <summary>Other ways</summary>
        {!agentOnly && (
          <p className="unlock-help">
            Or add this drive to your account so your passphrase opens it: run{' '}
            <code>{sealCommand(vault.fingerprint ?? '', driveId)}</code> on the agent&rsquo;s
            computer.{' '}
            <CopyButton
              text={sealCommand(vault.fingerprint ?? '', driveId)}
              label="Copy account seal command"
            />{' '}
            {vault.fingerprint
              ? ''
              : 'Add --fingerprint with the value from the key menu on Files, or it stays unverified. '}
            {vault.status === 'none'
              ? 'Set up a passphrase first.'
              : vault.status === 'unlocked'
                ? 'After it runs, close this dialog and try again.'
                : 'Your passphrase then opens this drive, with no key to paste.'}
          </p>
        )}
      </details>
      {vault.hasVault && (
        <p>
          <button type="button" className="button secondary" onClick={() => onMode('passphrase')}>
            Use my passphrase instead
          </button>
        </p>
      )}
    </div>
  );
}

/**
 * 'passkey': a browser passkey prompt opens the account; the checkbox is the same "Keep this
 * browser unlocked" the passphrase form carries. The passphrase route stays one click away.
 */
function PasskeyUnlockForm({
  note,
  onUnlock,
  onPassphrase,
  onCancel,
}: {
  note?: string | undefined;
  onUnlock: (keepUnlocked: boolean) => Promise<string>;
  onPassphrase: () => void;
  onCancel?: (() => void) | undefined;
}) {
  const [keepUnlocked, setKeepUnlocked] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    setError('');
    setError(await onUnlock(keepUnlocked));
    setBusy(false);
  }
  return (
    <div>
      <p>Use your fingerprint, face, security key or device PIN when your browser asks.</p>
      {note && <p>{note}</p>}
      <label className="check-label">
        <input
          type="checkbox"
          checked={keepUnlocked}
          disabled={busy}
          onChange={(event) => setKeepUnlocked(event.target.checked)}
        />
        Keep this browser unlocked
      </label>
      <p className="field-error" role="alert">
        {error}
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          className="button primary"
          data-autofocus
          disabled={busy}
          onClick={() => void go()}
        >
          {busy ? 'Waiting for your passkey…' : 'Unlock with passkey'}
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onPassphrase}>
          Use your passphrase instead
        </button>
        {onCancel && (
          <button type="button" className="button secondary" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * 'passkeyAdd': enrollment for an account that is already unlocked. The passphrase is typed
 * once to prove the account key is the caller's; it never reaches the credential.
 */
function PasskeyEnrollForm({
  email,
  onAdd,
  onCancel,
}: {
  email: string;
  onAdd: (passphrase: string) => Promise<string>;
  onCancel?: (() => void) | undefined;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const typed = value;
    setValue('');
    setBusy(true);
    setError('');
    setError(await onAdd(typed));
    setBusy(false);
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <p>
        Confirm your account passphrase, then follow the device prompt. You can use the same passkey
        wherever your password manager syncs it.
      </p>
      {/* Lets a password manager pair the passphrase with this account. */}
      <input
        type="text"
        name="username"
        autoComplete="username"
        value={email}
        readOnly
        tabIndex={-1}
        aria-hidden
        className="sr-only"
      />
      <label>
        Confirm with your passphrase
        <input
          type="password"
          name="passphrase"
          autoComplete="current-password"
          data-autofocus
          required
          disabled={busy}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <p className="field-error" role="alert">
        {error}
      </p>
      <div className="dialog-actions">
        <button className="button primary" disabled={busy || !value}>
          {busy ? 'Adding passkey…' : 'Add a passkey'}
        </button>
        {onCancel && (
          <button type="button" className="button secondary" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
