'use client';

import { formatMetered } from '@/src/format/bytes';
import Link from 'next/link';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BrandMark } from '../../brand-mark';
import { parseRequestFragment, sealRequestFile, type RequestInbox } from '@/src/share/request';
import { validateDownloadUrl } from '@/src/share/url';

type RequestMetadata = RequestInbox & {
  expiresAt: string;
  maxFileBytes: number;
  filesRemaining: number;
  bytesRemaining: number;
};

type Item = {
  key: number;
  file: File;
  state: 'waiting' | 'encrypting' | 'uploading' | 'saving' | 'sent' | 'failed';
  percent: number;
  message: string;
};

const linkErrors: Record<string, [string, string]> = {
  'missing-key': [
    'This link is incomplete',
    'Ask the person who sent it for the complete link, including everything after the # symbol.',
  ],
  'key-mismatch': [
    "This link's key does not match",
    'The key in this link does not match the drive it sends to. Ask the owner for a new link.',
  ],
  not_found: [
    'Link not found',
    'This link does not match any file request. Check the address, or ask for a new link.',
  ],
  request_revoked: [
    'Link turned off',
    'This link no longer accepts files. Ask the owner for a new link.',
  ],
  request_expired: [
    'Link expired',
    'This link passed its expiry date. Ask the owner for a new link.',
  ],
  request_limit: [
    'Link is full',
    'This link has received all the files it accepts. Ask the owner for a new link.',
  ],
  rate_limited: ['Link is busy', 'Too many requests right now. Wait a minute and reload the page.'],
  unavailable: [
    'Link unavailable',
    'This link could not be opened. Check your connection and try again.',
  ],
};

/** One sentence for a failed upload. Server messages for these codes are written for senders. */
function uploadError(code: string | undefined, message: string | undefined) {
  if (code === 'quota_exceeded') return "The owner's drive is full, so this file was not sent.";
  if (code === 'payment_required')
    return "The owner's plan limit is reached, so this file was not sent.";
  if (code === 'rate_limited')
    return 'Too many uploads right now. Wait a minute and send it again.';
  if (code === 'request_revoked') return 'The owner turned this link off.';
  if (code === 'request_expired') return 'This link expired.';
  if ((code === 'request_limit' || code === 'conflict' || code === 'not_found') && message)
    return message;
  return 'The upload failed. Check your connection and send it again.';
}

class RequestError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new RequestError('unavailable');
  }
  if (!response.ok) {
    const parsed = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    throw new RequestError(parsed.error?.code ?? 'unavailable', parsed.error?.message);
  }
  return response.json() as Promise<T>;
}

/** PUT with upload progress; fetch cannot report request-body progress. */
function putCiphertext(url: string, body: Blob, onPercent: (percent: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', validateDownloadUrl(url).toString());
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onPercent(Math.floor((event.loaded / event.total) * 100));
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new RequestError('unavailable'));
    xhr.onerror = () => reject(new RequestError('unavailable'));
    xhr.send(body);
  });
}

function subscribeToHash(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

function formatExpiry(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function itemStatus(item: Item) {
  switch (item.state) {
    case 'waiting':
      return 'Waiting';
    case 'encrypting':
      return 'Encrypting…';
    case 'uploading':
      return `Uploading ${item.percent}%`;
    case 'saving':
      return 'Saving…';
    case 'sent':
      return 'Sent';
    default:
      return item.message;
  }
}

export default function RequestClient({ id }: { id: string }) {
  const fragment = useSyncExternalStore<string | null>(
    subscribeToHash,
    () => window.location.hash,
    () => null,
  );
  const publicKey = fragment === null ? null : parseRequestFragment(fragment);
  const [meta, setMeta] = useState<RequestMetadata | null>(null);
  const [linkError, setLinkError] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const queue = useRef<Item[]>([]);
  const running = useRef(false);
  const nextKey = useRef(0);

  useEffect(() => {
    if (!publicKey) return;
    let active = true;
    api<RequestMetadata>(`/api/requests/${encodeURIComponent(id)}`)
      .then((value) => {
        if (!active) return;
        // Seal only to the key the owner put in the link, never to one the service substitutes.
        if (value.publicKey !== publicKey) setLinkError('key-mismatch');
        else setMeta(value);
      })
      .catch((reason: unknown) => {
        if (active) setLinkError(reason instanceof RequestError ? reason.code : 'unavailable');
      });
    return () => {
      active = false;
    };
  }, [id, publicKey]);

  function update(key: number, patch: Partial<Item>) {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  async function sendOne(item: Item, inbox: RequestMetadata) {
    if (item.file.size > inbox.maxFileBytes) {
      update(item.key, {
        state: 'failed',
        message: `This file is larger than the ${formatMetered(inbox.maxFileBytes)} this link accepts.`,
      });
      return;
    }
    try {
      update(item.key, { state: 'encrypting' });
      const sealed = await sealRequestFile(item.file, inbox);
      const slot = await api<{ uploadId: string; uploadUrl: string; name: string }>(
        `/api/requests/${encodeURIComponent(id)}/uploads`,
        {
          name: item.file.name,
          ciphertextSize: sealed.ciphertextSize,
          wrappedKey: sealed.wrappedKey,
        },
      );
      update(item.key, { state: 'uploading', percent: 0 });
      await putCiphertext(slot.uploadUrl, sealed.ciphertext, (percent) =>
        update(item.key, { percent }),
      );
      update(item.key, { state: 'saving' });
      await api(
        `/api/requests/${encodeURIComponent(id)}/uploads/${encodeURIComponent(slot.uploadId)}`,
        {},
      );
      update(item.key, { state: 'sent' });
    } catch (reason) {
      update(item.key, {
        state: 'failed',
        message:
          reason instanceof RequestError
            ? uploadError(reason.code, reason.message)
            : 'This file could not be encrypted in this browser.',
      });
    }
  }

  async function drain(inbox: RequestMetadata) {
    if (running.current) return;
    running.current = true;
    try {
      for (let item = queue.current.shift(); item; item = queue.current.shift())
        await sendOne(item, inbox);
    } finally {
      running.current = false;
    }
  }

  function add(files: FileList | null) {
    if (!meta || !files?.length) return;
    const added = Array.from(files, (file) => ({
      key: nextKey.current++,
      file,
      state: 'waiting' as const,
      percent: 0,
      message: '',
    }));
    setItems((current) => [...current, ...added]);
    queue.current.push(...added);
    void drain(meta);
  }

  const errorCode = linkError || (fragment !== null && !publicKey ? 'missing-key' : '');
  const state = errorCode ? 'error' : meta ? 'ready' : 'loading';
  const busy = items.some((item) => !['sent', 'failed'].includes(item.state));
  const sent = items.filter((item) => item.state === 'sent').length;

  return (
    <main className="share-shell" data-testid="request-page">
      <BrandMark />
      <section className="share-card" data-state={state} aria-live="polite">
        <div className="share-head">
          <span className="share-led" aria-hidden="true" />
          <p className="share-tag">ENCRYPTED FILE REQUEST</p>
          <span className="share-vent" aria-hidden="true" />
        </div>
        <div className="share-sled">
          {errorCode ? (
            <div className="share-window">
              <div className="share-fault">
                <h1 data-testid={`request-error-${errorCode}`}>
                  {(linkErrors[errorCode] ?? linkErrors.unavailable)![0]}
                </h1>
                <p className="share-msg">{(linkErrors[errorCode] ?? linkErrors.unavailable)![1]}</p>
                <Link className="share-home" href="/">
                  Go to Agent Drive
                </Link>
              </div>
            </div>
          ) : (
            <>
              <h1 className="share-label">{meta ? 'Send files' : 'Opening link…'}</h1>
              <label
                className="request-drop"
                data-dragging={dragging || undefined}
                data-disabled={!meta || undefined}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  add(event.dataTransfer.files);
                }}
              >
                <input
                  className="request-input"
                  type="file"
                  multiple
                  disabled={!meta}
                  data-testid="request-input"
                  onChange={(event) => {
                    add(event.target.files);
                    event.target.value = '';
                  }}
                />
                <strong>Drop files here or choose files</strong>
                <span>
                  {meta
                    ? `Up to ${formatMetered(meta.maxFileBytes)} each · link expires ${formatExpiry(meta.expiresAt)}`
                    : ' '}
                </span>
              </label>
              {items.length ? (
                <ul className="request-list" data-testid="request-list">
                  {items.map((item) => (
                    <li key={item.key} data-state={item.state}>
                      <span className="request-name">{item.file.name}</span>
                      <span className="request-progress">{itemStatus(item)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="share-status" role="status" data-testid="request-status">
                {items.length && !busy
                  ? sent === items.length
                    ? `${sent === 1 ? 'Your file was' : `All ${sent} files were`} sent. You can close this page.`
                    : `${sent} of ${items.length} files sent.`
                  : ''}
              </p>
            </>
          )}
        </div>
      </section>
      {errorCode ? null : (
        <p className="share-footer">
          Files are encrypted in your browser for the owner only. File names are visible to Agent
          Drive. No sign-in required.
        </p>
      )}
    </main>
  );
}
