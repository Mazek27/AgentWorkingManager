import type { FormEvent, ReactNode } from 'react';
import { isConflict } from '@/lib/common/errors';
import { useConfirm } from '@/hooks/useConfirm';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog, type MutationLike } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';

export interface NamedEntityDeletion {
  /** Confirm dialog title ("Delete milestone"). */
  title: string;
  /** What deleting does (the dialog body). */
  description: ReactNode;
  confirmLabel?: string;
  pendingLabel?: string;
  /** The delete mutation (pending / error; reset when the confirm opens). */
  mutation: MutationLike;
  /** Run the delete; call `close()` on success unless the form unmounts anyway. */
  onConfirm: (close: () => void) => void;
}

/**
 * Shell of the create / edit forms of named entities (MilestoneForm, TemplateForm): the fields (`children`, usually
 * starting with `NameField`), the non-409 error, and the action row `Delete` (danger, edit only, asks first) ·
 * `Back` · submit (`Saving...` while pending).
 */
export function NamedEntityForm({
  onSubmit,
  submitLabel,
  pendingLabel = 'Saving...',
  canSubmit,
  pending,
  error,
  onBack,
  deletion,
  children,
}: {
  onSubmit: () => void;
  submitLabel: string;
  pendingLabel?: string;
  canSubmit: boolean;
  pending: boolean;
  /** The save / delete error; a 409 is left to `NameField`. */
  error: unknown;
  onBack: () => void;
  deletion?: NamedEntityDeletion;
  children: ReactNode;
}) {
  const confirm = useConfirm();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (canSubmit && !pending) onSubmit();
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      {children}
      {!isConflict(error) && <MutationError error={error} />}
      <div className="flex items-center justify-between gap-2">
        <div>
          {deletion && (
            <Button variant="danger" onClick={() => confirm.ask()} disabled={pending}>
              Delete
            </Button>
          )}
        </div>
        <div className="flex gap-2">
          <Button onClick={onBack}>Back</Button>
          <Button type="submit" variant="primary" disabled={pending || !canSubmit}>
            {pending ? pendingLabel : submitLabel}
          </Button>
        </div>
      </div>
      {deletion && (
        <ConfirmDialog
          {...confirm.dialogProps}
          title={deletion.title}
          confirmLabel={deletion.confirmLabel ?? 'Delete'}
          pendingLabel={deletion.pendingLabel ?? 'Deleting...'}
          mutation={deletion.mutation}
          onConfirm={() => deletion.onConfirm(confirm.close)}
        >
          {deletion.description}
        </ConfirmDialog>
      )}
    </form>
  );
}
