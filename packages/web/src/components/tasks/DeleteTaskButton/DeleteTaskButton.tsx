import { useDeleteTask } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Tip } from '@/components/ui/Tooltip';
import type { ChipTask } from '@/components/tasks/TaskChips';
import { useConfirm } from '@/hooks/useConfirm';
import { deleteTaskText } from '@/lib/tasks/trash';

/** Trash button + confirm dialog for a task card (a sibling of the card link, never inside it). */
export interface DeleteTaskButtonProps {
  task: ChipTask;
}

export function DeleteTaskButton({ task }: DeleteTaskButtonProps) {
  const del = useDeleteTask();
  const confirm = useConfirm();
  return (
    <>
      <Tip content="Move to trash">
        <button
          type="button"
          onClick={() => confirm.ask()}
          aria-label={`Move task ${task.title} to the trash`}
          className="shrink-0 self-start rounded px-1.5 py-0.5 text-xs text-muted hover:bg-red-bg hover:text-red-text"
        >
          x
        </button>
      </Tip>
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Move to trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        mutation={del}
        onConfirm={() => del.mutate({ id: task.id, projectId: task.projectId }, { onSuccess: confirm.close })}
      >
        {deleteTaskText(task.title, task.subtaskCounts, task.childCounts?.total)}
      </ConfirmDialog>
    </>
  );
}
