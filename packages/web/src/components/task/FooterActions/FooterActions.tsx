import { useState } from 'react';
import type { TaskDetail } from '@awm/shared';
import { deleteTaskText } from '@/lib/trash';
import { btn, btnDanger } from '@/lib/ui';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';

/** Label and enabled state of the Archive button: "Unarchive" when archived, enabled only for done tasks. */
export function archiveAction(task: Pick<TaskDetail, 'status' | 'archivedAt'>): { label: string; enabled: boolean; title: string } {
  if (task.archivedAt) return { label: 'Unarchive', enabled: true, title: 'Show the task in the list again' };
  if (task.status === 'done') {
    return { label: 'Archive', enabled: true, title: 'Hide the task from the list and from agents (reversible)' };
  }
  return { label: 'Archive (done tasks only)', enabled: false, title: 'Only done tasks can be archived' };
}

/**
 * Bottom of the task page: Archive / Unarchive (done tasks only) and Move to trash (danger outline, confirmed in
 * a dialog). The trash mutation is the caller's (`onTrash`), so a failed delete shows its error in the dialog.
 */
export function FooterActions({
  task,
  archivePending = false,
  trashPending = false,
  trashError,
  onArchiveToggle,
  onTrash,
}: {
  task: Pick<TaskDetail, 'status' | 'archivedAt' | 'title' | 'subtaskCounts'>;
  archivePending?: boolean;
  trashPending?: boolean;
  trashError?: Error | null;
  onArchiveToggle: () => void;
  onTrash: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const archive = archiveAction(task);
  return (
    <div className="flex flex-wrap gap-2 border-t border-line pt-4">
      <button
        type="button"
        className={`${btn} px-3.5 py-2`}
        disabled={archivePending || !archive.enabled}
        title={archive.title}
        onClick={onArchiveToggle}
      >
        {archive.label}
      </button>
      <button
        type="button"
        className={`${btnDanger} px-3.5 py-2`}
        disabled={trashPending}
        title="Hidden from the board and from agents; restore it from the project's Trash"
        onClick={() => setConfirm(true)}
      >
        {trashPending ? 'Moving...' : 'Move to trash'}
      </button>
      <ConfirmDialog
        open={confirm}
        title="Move task to the trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        pending={trashPending}
        error={trashError}
        onCancel={() => setConfirm(false)}
        onConfirm={onTrash}
      >
        {deleteTaskText(task.title, task.subtaskCounts)}
      </ConfirmDialog>
    </div>
  );
}
