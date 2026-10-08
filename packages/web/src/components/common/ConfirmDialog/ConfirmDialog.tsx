import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { AlertDialog, AlertDialogCancel, AlertDialogContent } from '@/components/ui/AlertDialog';
import { Button } from '@/components/ui/Button';
import { MutationError } from '@/components/common/MutationError';

/** The bits of a TanStack mutation the dialog reads (`useMutation()` result). */
export interface MutationLike {
  isPending: boolean;
  error: Error | null;
  reset(): void;
}

export interface ConfirmDialogProps {
  open: boolean;
  /** Radix-style close / open callback (Esc, Cancel, the `x`). */
  onOpenChange?: (open: boolean) => void;
  /** @deprecated Transitional: called when the dialog asks to close (use `onOpenChange`); WCR-11 removes it. */
  onCancel?: () => void;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  /** Red confirm button (deletes); false for reversible actions like archiving. */
  danger?: boolean;
  pending?: boolean;
  error?: Error | null;
  /** Supplies `pending` / `error`, and is `reset()` whenever the dialog opens (no stale error from last time). */
  mutation?: MutationLike;
  onConfirm: () => void;
}

/**
 * Confirmation on AlertDialog (replaces `window.confirm`): states what happens, focuses Cancel, Esc / Cancel / `x`
 * close (a click outside does not). The confirm button does not close the dialog: the caller closes it on success,
 * so a failed confirm stays open with the error shown inline.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  onCancel,
  title,
  children,
  confirmLabel,
  pendingLabel,
  danger = true,
  pending,
  error,
  mutation,
  onConfirm,
}: ConfirmDialogProps) {
  const isPending = pending ?? mutation?.isPending ?? false;
  const shownError = error !== undefined ? error : (mutation?.error ?? null);

  // Reset the mutation each time the dialog opens (not on every render: `mutation` is a new object each time).
  const reset = useRef(mutation?.reset);
  reset.current = mutation?.reset;
  useEffect(() => {
    if (open) reset.current?.();
  }, [open]);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange?.(next);
        if (!next) onCancel?.();
      }}
    >
      <AlertDialogContent title={title}>
        <div className="space-y-4">
          <div className="text-sm text-fg-body">{children}</div>
          <MutationError error={shownError} />
          <div className="flex justify-end gap-2">
            <AlertDialogCancel asChild>
              <Button>Cancel</Button>
            </AlertDialogCancel>
            <Button variant={danger ? 'danger' : 'primary'} disabled={isPending} onClick={onConfirm}>
              {isPending ? (pendingLabel ?? `${confirmLabel}...`) : confirmLabel}
            </Button>
          </div>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
