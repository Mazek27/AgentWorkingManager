import { useEffect } from 'react';
import { useArchiveDone } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';

/**
 * "Archive done" confirmation (Board: the Done column's "Archive N" link; List: the tools row). Owns the
 * `POST /api/projects/:id/archive-done` mutation; `count` is the number of done tasks it would archive now.
 */
export function ArchiveDoneDialog({
  projectId,
  count,
  open,
  onClose,
}: {
  projectId: string;
  count: number;
  open: boolean;
  onClose: () => void;
}) {
  const archiveDone = useArchiveDone(projectId);
  const { reset } = archiveDone;
  // A fresh dialog each time it opens (no stale error from the previous attempt).
  useEffect(() => {
    if (open) reset();
  }, [open, reset]);
  return (
    <ConfirmDialog
      open={open}
      title="Archive done tasks"
      confirmLabel={`Archive ${count}`}
      pendingLabel="Archiving..."
      danger={false}
      pending={archiveDone.isPending}
      error={archiveDone.error}
      onCancel={onClose}
      onConfirm={() => archiveDone.mutate(0, { onSuccess: onClose })}
    >
      {`Archive ${count} done task${count === 1 ? '' : 's'}? Archived tasks are hidden from the list and from agents (Show archived lists them; Unarchive restores one).`}
    </ConfirmDialog>
  );
}
