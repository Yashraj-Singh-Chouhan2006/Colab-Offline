import React, { useEffect, useRef } from 'react';

export interface ModalProps {
  open: boolean;
  title: string;
  description?: string;
  children?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Small in-app dialog. Used instead of window.prompt/confirm/alert so the same
 * flows work identically in browsers and inside the WebView2 desktop shell.
 */
export const Modal: React.FC<ModalProps> = ({
  open,
  title,
  description,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  confirmDisabled = false,
  onConfirm,
  onCancel,
}) => {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (!confirmDisabled) onConfirm();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const timer = window.setTimeout(() => {
      if (!dialogRef.current) return;
      const input = dialogRef.current.querySelector<HTMLInputElement>('input, textarea');
      if (input) {
        input.focus();
        input.select();
      } else {
        confirmRef.current?.focus();
      }
    }, 0);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(timer);
    };
  }, [open, onCancel, onConfirm, confirmDisabled]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(event) => {
          // Plain Enter inside a single-line input submits the dialog.
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            event.target instanceof HTMLInputElement
          ) {
            event.preventDefault();
            if (!confirmDisabled) onConfirm();
          }
        }}
      >
        <div className="modal__header">
          <h2>{title}</h2>
        </div>
        {description && <p className="modal__description">{description}</p>}
        {children && <div className="modal__body">{children}</div>}
        <div className="modal__actions">
          <button type="button" className="secondary-button" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={danger ? 'danger-button' : 'primary-button'}
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
