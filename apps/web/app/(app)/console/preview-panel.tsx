'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { looksBinary, previewMime, svgDataUrl } from '@/src/console/preview';

export type PreviewView =
  | { status: 'loading' }
  | { status: 'ready'; kind: 'text' | 'image' | 'svg' | 'pdf' | 'video'; bytes: Uint8Array }
  | { status: 'too-large'; sizeLabel: string }
  | { status: 'unsupported' }
  | { status: 'error'; message: string };

/**
 * Body of the preview dialog. The file is untrusted: text is rendered as a React text child
 * (escaped), HTML is text, SVG is an <img> from a data: URL (scripts never run), and the only blob URLs are images, PDFs and videos whose
 * MIME type comes from the console's fixed allowlist by file name, never from the bytes.
 */
export function PreviewBody({ name, view }: { name: string; view: PreviewView }) {
  // The one place blob URLs are created. The cleanup revokes the URL on close, on switching
  // files, and when the panel unmounts (drive change, idle lock).
  const bytes = view.status === 'ready' && view.kind !== 'text' ? view.bytes : null;
  const mime = previewMime(name);
  // The URL is remembered together with the exact bytes and MIME it was minted for, so a
  // committed render can never show a URL the cleanup has revoked or is about to revoke.
  const [made, setMade] = useState<{ bytes: Uint8Array; mime: string; url: string } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  // When the PDF was opened in its own tab; that tab needs the URL for about a minute.
  const openedAt = useRef(0);
  useEffect(() => {
    if (!bytes || !mime) return;
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
    openedAt.current = 0;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the URL must be created and revoked by this effect
    setMade({ bytes, mime, url });
    return () => {
      const wait = openedAt.current ? openedAt.current + 60_000 - Date.now() : 0;
      if (wait > 0) setTimeout(() => URL.revokeObjectURL(url), wait);
      else URL.revokeObjectURL(url);
    };
  }, [bytes, mime]);
  const url = made && made.bytes === bytes && made.mime === mime ? made.url : '';

  const svgUrl = useMemo(
    () => (view.status === 'ready' && view.kind === 'svg' ? svgDataUrl(view.bytes) : ''),
    [view],
  );
  const text = useMemo(
    () =>
      view.status === 'ready' && view.kind === 'text' && !looksBinary(view.bytes)
        ? new TextDecoder('utf-8').decode(view.bytes)
        : null,
    [view],
  );

  let body;
  if (view.status === 'loading') {
    body = <p className="preview-note">Decrypting {name} in your browser…</p>;
  } else if (view.status === 'too-large') {
    body = (
      <p className="preview-note">
        Too large to preview ({view.sizeLabel}). Download it to open it on your computer.
      </p>
    );
  } else if (view.status === 'unsupported') {
    body = <p className="preview-note">No preview for this file type.</p>;
  } else if (view.status === 'error') {
    body = (
      <p className="preview-note" role="alert">
        {view.message}
        {view.message.startsWith('Unable to decrypt') &&
          ' Forget the key from the key chip and load the right recovery file.'}
      </p>
    );
  } else if (view.kind === 'text') {
    body =
      text === null ? (
        <p className="preview-note">This file has binary content, so it can’t be shown as text.</p>
      ) : (
        <pre className="preview-text">{text}</pre>
      );
  } else if (view.kind === 'image') {
    body =
      failedUrl === url ? (
        <p className="preview-note">This image could not be shown.</p>
      ) : (
        url && (
          <img className="preview-image" src={url} alt={name} onError={() => setFailedUrl(url)} />
        )
      );
  } else if (view.kind === 'svg') {
    body =
      failedUrl === svgUrl ? (
        <p className="preview-note">This image could not be shown.</p>
      ) : (
        <img
          className="preview-image preview-svg"
          src={svgUrl}
          alt={name}
          onError={() => setFailedUrl(svgUrl)}
        />
      );
  } else if (view.kind === 'video') {
    // Native controls only: no autoplay, no remote playback, and the footer's Download button
    // stays the one way the decrypted bytes leave the tab. A container on the allowlist can
    // still hold a codec this browser lacks, so a decode error offers the download instead.
    body =
      failedUrl === url ? (
        <p className="preview-note">
          This video can’t be played in this browser. Download it to open it on your computer.
        </p>
      ) : (
        url && (
          <video
            className="preview-video"
            src={url}
            controls
            playsInline
            preload="metadata"
            controlsList="nodownload"
            disableRemotePlayback
            onError={() => setFailedUrl(url)}
          />
        )
      );
  } else {
    // PDFs are never embedded: a link inside a PDF could navigate this key-holding tab.
    body = (
      <div className="preview-note">
        <p>PDF files open in a separate tab.</p>
        <button
          type="button"
          className="button"
          disabled={!url}
          onClick={() => {
            openedAt.current = Date.now();
            window.open(url, '_blank', 'noopener,noreferrer');
          }}
        >
          Open PDF in new tab
        </button>
      </div>
    );
  }

  return (
    <div
      className="preview-body"
      tabIndex={0}
      aria-label={`Preview of ${name}`}
      aria-busy={view.status === 'loading' || undefined}
      data-autofocus
    >
      {body}
    </div>
  );
}
