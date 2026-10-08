import { useState } from 'react';
import { useDeleteTask } from '@/api/queries';
import { deleteTaskText } from '@/lib/trash';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import type { ChipTask } from '@/components/tasks/TaskChips';

/** Trash button + confirm dialog for a task card (a sibling of the card link, never inside it). */
export interface DeleteTaskButtonProps {
  task: ChipTask;
}

export function DeleteTaskButton({ task }: DeleteTaskButtonProps) {
  const del = useDeleteTask();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          del.reset();
          setOpen(true);
        }}
        aria-label={`Move task ${task.title} to the trash`}
        title="Move to trash"
        className="shrink-0 self-start rounded px-1.5 py-0.5 text-xs text-muted hover:bg-red-bg hover:text-red-text"
      >
        x
      </button>
      <ConfirmDialog
        open={open}
        title="Move to trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        pending={del.isPending}
        error={del.error}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          del.mutate({ id: task.id, projectId: task.projectId }, { onSuccess: () => setOpen(false) })
        }
      >
        {deleteTaskText(task.title, task.subtaskCounts)}
      </ConfirmDialog>
    </>
  );
}
