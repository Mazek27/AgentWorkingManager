import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { btn, btnDanger, btnPrimary } from '../lib/ui';
import { Modal } from './Modal';

/**
 * Confirmation on top of `Modal` (replaces `window.confirm`): states what happens, focuses Cancel, Esc / backdrop
 * cancel, and shows the mutation error inline so a failed confirm stays open.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  pendingLabel,
  danger = true,
  pending = false,
  error,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  /** Red confirm button (deletes); false for reversible actions like archiving. */
  danger?: boolean;
  pending?: boolean;
  error?: Error | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Runs after Modal's effect (child effects run first), i.e. after showModal() focused the first control.
  useEffect(() => {
    if (open) cancelRef.current?.focus();
  }, [open]);

  return (
    <Modal open={open} onClose={onCancel} title={title}>
      <div className="space-y-4">
        <div className="text-sm text-slate-700 dark:text-zinc-300">{children}</div>
        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button ref={cancelRef} type="button" className={btn} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={danger ? btnDanger : btnPrimary} disabled={pending} onClick={onConfirm}>
            {pending ? (pendingLabel ?? `${confirmLabel}...`) : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
