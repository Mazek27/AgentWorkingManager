import type { TaskRef } from '@awm/shared';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { StatusBadge } from '@/components/common/StatusBadge';
import { XS_LEADING } from '@/components/task/linkLeading';
import { RemoveButton } from '@/components/task/RemoveButton';
import { Select } from '@/components/ui/Select';
import { statusLabel } from '@/lib/tasks/status';
import { TaskLink } from './TaskLink';

/**
 * "Blocked by" row value: each prerequisite (task key link + status chip) with a remove button, and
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
    <div className="flex min-w-0 flex-row flex-wrap items-center justify-end gap-x-2 gap-y-1">
      {task.blockedByTasks.length === 0 && <span className="text-muted">none</span>}
      {task.blockedByTasks.map((t) => (
        <span key={t.id} className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
          <TaskLink projectId={task.projectId} task={t} showKey />
          <StatusBadge status={t.status} />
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
