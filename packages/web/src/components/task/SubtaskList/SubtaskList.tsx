import type { Project, Subtask } from '@awm/shared';
import { useDeleteSubtask, useMoveSubtask, useUpdateSubtask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { SortableList } from '@/components/common/SortableList';
import { SubtaskRow } from '@/components/task/SubtaskRow';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { useConfirm } from '@/hooks/useConfirm';
import { deleteSubtaskText } from '@/lib/tasks/trash';
import { AddSubtaskRow } from './AddSubtaskRow';

/**
 * Subtasks of the task (spec 3.6): heading + 200px thin (4px) progress, a white list of checkbox rows (drag to reorder,
 * double-click to rename, Details for status / notes / links / trash) and the "Add a subtask" row.
 */
export function SubtaskList({
  task,
  project,
  readOnly = false,
}: {
  task: TaskDetail;
  project?: Project;
  readOnly?: boolean;
}) {
  const updateSub = useUpdateSubtask();
  const delSub = useDeleteSubtask();
  const moveSub = useMoveSubtask();
  const deleting = useConfirm<Subtask>();
  const ids = { taskId: task.id, projectId: task.projectId };
  const { total } = task.subtaskCounts;

  return (
    <TaskSection
      headingId="subtasks-heading"
      title="Subtasks"
      headerClassName="flex-nowrap justify-start gap-3"
      actions={
        total > 0 ? <ProgressBar thin counts={task.subtaskCounts} className="w-[200px] flex-row-reverse" /> : null
      }
    >
      <Card className="overflow-hidden">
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
            onMove={(id, beforeId) => moveSub.mutate({ id, beforeId, ...ids })}
          >
            {(s) => (
              <SubtaskRow
                subtask={s}
                projectId={task.projectId}
                project={project}
                onStatusChange={(status) => updateSub.mutate({ id: s.id, ...ids, patch: { status } })}
                onRename={(title) => updateSub.mutate({ id: s.id, ...ids, patch: { title } })}
                onDelete={() => deleting.ask(s)}
                readOnly={readOnly}
                entryCount={task.noteEntries.filter((e) => e.subtaskId === s.id).length}
                // `?.`: a server from before 0033_estimates (blue/green overlap) sends no subtaskActualMinutes.
                actualMinutes={task.subtaskActualMinutes?.[s.id] ?? null}
              />
            )}
          </SortableList>
        )}
        {!readOnly && <AddSubtaskRow task={task} />}
      </Card>
      <MutationError error={updateSub.error} />
      <MutationError error={moveSub.error} prefix="Could not reorder: " />
      <ConfirmDialog
        {...deleting.dialogProps}
        title="Move subtask to the trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        mutation={delSub}
        onConfirm={() => {
          if (deleting.target) delSub.mutate({ id: deleting.target.id, ...ids }, { onSuccess: deleting.close });
        }}
      >
        {deleteSubtaskText(deleting.target?.title ?? '')}
      </ConfirmDialog>
    </TaskSection>
  );
}
