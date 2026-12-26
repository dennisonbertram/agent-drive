'use client';

import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';

/** A native modal: the browser traps focus and Escape closes it. */
export function Dialog({
  title,
  children,
  onClose,
  closable = true,
  className,
  dialogRef,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  closable?: boolean;
  className?: string | undefined;
  /** Only for callers that must reach the element, such as to step aside for a Clerk prompt. */
  dialogRef?: RefObject<HTMLDialogElement | null>;
}) {
  const ownRef = useRef<HTMLDialogElement | null>(null);
  const ref = dialogRef ?? ownRef;
  // Two dialogs can be open at once, so each needs its own title id.
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement as HTMLElement | null;
    dialog?.showModal();
    // Land on the first field, or the Copy button of a secret receipt, not on Close.
    (
      dialog?.querySelector<HTMLElement>('[data-autofocus]') ??
      dialog?.querySelector<HTMLElement>(
        'input:not([type=checkbox]):not([type=file]):not([readonly]), select, .copy-button, .version-row button',
      )
    )?.focus();
    return () => {
      dialog?.close();
      // Give focus back to whatever opened the dialog, unless it has left the page.
      if (opener?.isConnected) opener.focus();
    };
  }, [ref]);
  return (
    <dialog
      ref={ref}
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      className={className}
      onCancel={(event) => {
        event.preventDefault();
        if (closable) onClose();
      }}
      aria-labelledby={titleId}
    >
      <div className="dialog-heading">
        <h2 id={titleId}>{title}</h2>
        {closable && (
          <button type="button" className="icon-button" aria-label="Close dialog" onClick={onClose}>
            ×
          </button>
        )}
      </div>
      {children}
    </dialog>
  );
}
