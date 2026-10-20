import type { TaskDetail } from '@/api/queries/taskDetail';
import { ConfirmDialog, type MutationLike } from '@/components/common/ConfirmDialog';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { deleteTaskText } from '@/lib/tasks/trash';

/** Label, enabled state and tooltip of the Archive button: "Unarchive" when archived, enabled only for done tasks. */
export function archiveAction(task: Pick<TaskDetail, 'status' | 'archivedAt'>): {
  label: string;
  enabled: boolean;
  title: string;
} {
  if (task.archivedAt) return { label: 'Unarchive', enabled: true, title: 'Show the task in the list again' };
  if (task.status === 'done') {
    return { label: 'Archive', enabled: true, title: 'Hide the task from the list and from agents (reversible)' };
  }
  return { label: 'Archive (done tasks only)', enabled: false, title: 'Only done tasks can be archived' };
}

export interface FooterActionsProps {
  task: Pick<TaskDetail, 'status' | 'archivedAt' | 'title' | 'subtaskCounts'> & { childCounts?: { total: number } };
  archivePending?: boolean;
  onArchiveToggle: () => void;
  /** The trash mutation (`useDeleteTask()`): its pending state and error show in the confirm dialog. */
  trash: MutationLike;
  /** Confirmed: run the trash mutation (the caller navigates away on success). */
  onTrash: () => void;
}

/**
 * Bottom of the task page: Archive / Unarchive (done tasks only) and Move to trash (danger outline, confirmed in
 * a dialog). The trash mutation is the caller's, so a failed delete shows its error in the dialog.
 */
export function FooterActions({ task, archivePending = false, onArchiveToggle, trash, onTrash }: FooterActionsProps) {
  const confirm = useConfirm();
  const archive = archiveAction(task);
  return (
    <div className="flex flex-wrap gap-2 border-t border-line pt-4">
      <Tip content={archive.title} wrap={!archive.enabled}>
        <Button className="px-3.5" disabled={archivePending || !archive.enabled} onClick={onArchiveToggle}>
          {archive.label}
        </Button>
      </Tip>
      <Tip content="Hidden from the board and from agents; restore it from the project's Trash">
        <Button variant="danger" className="px-3.5" disabled={trash.isPending} onClick={() => confirm.ask()}>
          {trash.isPending ? 'Moving...' : 'Move to trash'}
        </Button>
      </Tip>
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Move task to the trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        mutation={trash}
        onConfirm={onTrash}
      >
        {deleteTaskText(task.title, task.subtaskCounts, task.childCounts?.total)}
      </ConfirmDialog>
    </div>
  );
}
