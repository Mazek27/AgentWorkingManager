import { useArchiveDone } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { countLabel } from '@/lib/format';

/**
 * "Archive done" confirmation (Board: the Done column's "Archive N" link; List: the footer button). Owns the
 * `POST /api/projects/:id/archive-done` mutation (reset each time the dialog opens); `count` is the number of done
 * tasks it would archive now. Spread a `useDisclosure().dialogProps` for `open` / `onOpenChange`.
 */
export function ArchiveDoneDialog({
  projectId,
  count,
  open,
  onOpenChange,
}: {
  projectId: string;
  count: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const archiveDone = useArchiveDone(projectId);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Archive done tasks"
      confirmLabel={`Archive ${count}`}
      pendingLabel="Archiving..."
      danger={false}
      mutation={archiveDone}
      onConfirm={() => archiveDone.mutate(0, { onSuccess: () => onOpenChange(false) })}
    >
      {`Archive ${countLabel(count, 'done task')}? Archived tasks are hidden from the list and from agents (Show archived lists them; Unarchive restores one).`}
    </ConfirmDialog>
  );
}
