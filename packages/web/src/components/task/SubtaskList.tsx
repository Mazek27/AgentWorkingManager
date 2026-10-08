import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Project, Subtask, TaskDetail } from '@awm/shared';
import { useAddSubtasks, useDeleteSubtask, useMoveSubtask, useUpdateSubtask } from '../../api/queries';
import { deleteSubtaskText } from '../../lib/trash';
import { btn, card, input } from '../../lib/ui';
import { ConfirmDialog } from '../ConfirmDialog';
import { ProgressBar } from '../ProgressBar';
import { SortableList } from '../SortableList';
import { SubtaskRow } from '../SubtaskRow';

/** "Add a subtask" row at the bottom of the list (Enter / Add). */
function AddSubtaskRow({ task }: { task: TaskDetail }) {
  const add = useAddSubtasks();
  const [text, setText] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const title = text.trim();
    if (!title) return;
    add.mutate({ taskId: task.id, projectId: task.projectId, titles: [title] }, { onSuccess: () => setText('') });
  };
  return (
    <form onSubmit={submit} className="px-4 py-2.5">
      <div className="flex gap-2">
        <label htmlFor="subtask-new" className="sr-only">
          New subtask
        </label>
        <input
          id="subtask-new"
          type="text"
          className={`${input} min-w-0 flex-1 py-[7px] text-[13px]`}
          placeholder="Add a subtask"
          maxLength={300}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className={btn} disabled={add.isPending || !text.trim()}>
          {add.isPending ? 'Adding...' : 'Add'}
        </button>
      </div>
      {add.error && <p className="mt-1 text-sm text-red-text">{add.error.message}</p>}
    </form>
  );
}

/**
 * Subtasks of the task (spec 3.6): heading + 200px progress, a white list of checkbox rows (drag to reorder,
 * double-click to rename, Details for status / notes / links / trash) and the "Add a subtask" row.
 */
export function SubtaskList({ task, project, readOnly = false }: { task: TaskDetail; project?: Project; readOnly?: boolean }) {
  const updateSub = useUpdateSubtask();
  const delSub = useDeleteSubtask();
  const moveSub = useMoveSubtask();
  const [deleting, setDeleting] = useState<Subtask | null>(null);

  return (
    <section aria-labelledby="subtasks-heading" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-4">
        <h2 id="subtasks-heading" className="text-base font-semibold">
          Subtasks
        </h2>
        {task.subtaskCounts.total > 0 && (
          <ProgressBar done={task.subtaskCounts.done} total={task.subtaskCounts.total} className="w-[200px]" />
        )}
      </div>
      <div className={`${card} overflow-hidden`}>
        {task.subtasks.length === 0 ? (
          <p className="border-b border-divider px-4 py-[11px] text-sm text-muted">No subtasks yet.</p>
        ) : (
          <SortableList
            items={task.subtasks}
            label="Subtask"
            disabled={readOnly}
            as="ul"
            itemAs="li"
            className="divide-y divide-divider border-b border-divider"
            onMove={(id, beforeId) => moveSub.mutate({ id, beforeId, taskId: task.id, projectId: task.projectId })}
          >
            {(s) => (
              <SubtaskRow
                variant="checkbox"
                subtask={s}
                projectId={task.projectId}
                project={project}
                onStatusChange={(status) =>
                  updateSub.mutate({ id: s.id, taskId: task.id, projectId: task.projectId, patch: { status } })
                }
                onRename={(title) => updateSub.mutate({ id: s.id, taskId: task.id, projectId: task.projectId, patch: { title } })}
                onDelete={() => {
                  delSub.reset();
                  setDeleting(s);
                }}
                readOnly={readOnly}
              />
            )}
          </SortableList>
        )}
        {!readOnly && <AddSubtaskRow task={task} />}
      </div>
      {updateSub.error && <p className="text-sm text-red-text">{updateSub.error.message}</p>}
      {moveSub.error && <p className="text-sm text-red-text">Could not reorder: {moveSub.error.message}</p>}
      <ConfirmDialog
        open={deleting !== null}
        title="Move subtask to the trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        pending={delSub.isPending}
        error={delSub.error}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return;
          delSub.mutate({ id: deleting.id, taskId: task.id, projectId: task.projectId }, { onSuccess: () => setDeleting(null) });
        }}
      >
        {deleteSubtaskText(deleting?.title ?? '')}
      </ConfirmDialog>
    </section>
  );
}
