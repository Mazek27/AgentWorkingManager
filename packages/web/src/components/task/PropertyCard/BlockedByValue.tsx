import type { TaskDetail, TaskRef } from '@awm/shared';
import { XS_LEADING } from '@/components/task/linkLeading';
import { RemoveButton } from '@/components/task/RemoveButton';
import { Dot } from '@/components/ui/Dot';
import { Select } from '@/components/ui/Select';
import { Tip } from '@/components/ui/Tooltip';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { TaskLink } from '@/components/task/TaskLink';

/**
 * "Blocked by" row value: each prerequisite (a check when done, else its status dot) with a remove button, and
 * "Add dependency" (a link-styled Select of the candidates) when there are any.
 */
export function BlockedByValue({
  task,
  candidates,
  pending,
  onAdd,
  onRemove,
}: {
  task: Pick<TaskDetail, 'projectId' | 'blockedByTasks'>;
  candidates: readonly TaskRef[];
  pending: boolean;
  onAdd: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      {task.blockedByTasks.length === 0 && <span className="text-muted">none</span>}
      {task.blockedByTasks.map((t) => (
        <span key={t.id} className="flex min-w-0 items-center gap-1.5">
          {t.status === 'done' ? (
            <Tip content="Done">
              <span className="font-bold text-green" role="img" aria-label="Done">
                ✓
              </span>
            </Tip>
          ) : (
            <Dot tone={STATUS_STYLE[t.status].dot} label={statusLabel(t.status)} />
          )}
          <TaskLink projectId={task.projectId} task={t} />
          <RemoveButton
            label={`Remove dependency ${t.title}`}
            tip="Remove dependency"
            className="text-xs"
            disabled={pending}
            onClick={() => onRemove(t.id)}
          >
            ×
          </RemoveButton>
        </span>
      ))}
      {candidates.length > 0 && (
        <Select
          aria-label="Add dependency"
          variant="link"
          className={XS_LEADING}
          value=""
          placeholder="Add dependency"
          options={candidates.map((t) => ({ value: t.id, label: `${t.title} (${statusLabel(t.status)})` }))}
          disabled={pending}
          contentClassName="max-w-[16rem]"
          onValueChange={(id) => {
            if (id) onAdd(id);
          }}
        />
      )}
    </div>
  );
}
