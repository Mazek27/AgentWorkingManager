import type { TaskRef } from '@awm/shared';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { XS_LEADING } from '@/components/task/linkLeading';
import { RemoveButton } from '@/components/task/RemoveButton';
import { Select } from '@/components/ui/Select';
import { statusLabel } from '@/lib/tasks/status';
import { TaskLink } from './TaskLink';

/**
 * Candidate parents: the project's tasks minus the task itself, its descendants (walked through `parentId`, so a
 * parent can never become its own descendant) and its current parent.
 */
export function parentCandidates(
  taskId: string,
  currentParentId: string | null,
  all: readonly { id: string; title: string; status: TaskRef['status']; parentId?: string | null }[],
): TaskRef[] {
  const excluded = new Set<string>([taskId]);
  if (currentParentId) excluded.add(currentParentId);
  const descendants = new Set<string>([taskId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of all) {
      if (t.parentId && descendants.has(t.parentId) && !descendants.has(t.id)) {
        descendants.add(t.id);
        grew = true;
      }
    }
  }
  return all
    .filter((t) => !excluded.has(t.id) && !descendants.has(t.id))
    .map((t) => ({ id: t.id, title: t.title, status: t.status }));
}

/** "Parent" row value: the parent task (last ancestor) with a remove button, or "none", and "Set parent" (a link-styled Select). */
export function ParentValue({
  task,
  candidates,
  pending,
  onChange,
}: {
  task: Pick<TaskDetail, 'projectId' | 'ancestors'>;
  candidates: readonly TaskRef[];
  pending: boolean;
  onChange: (parentId: string | null) => void;
}) {
  const parent = task.ancestors?.[task.ancestors.length - 1];
  return (
    <div className="flex min-w-0 flex-row flex-wrap items-center justify-end gap-x-2 gap-y-1">
      {parent ? (
        <span className="flex min-w-0 items-center gap-1.5">
          <TaskLink projectId={task.projectId} task={parent} />
          <RemoveButton
            label={`Remove parent ${parent.title}`}
            tip="Remove parent"
            className="text-xs"
            disabled={pending}
            onClick={() => onChange(null)}
          >
            ×
          </RemoveButton>
        </span>
      ) : (
        <span className="text-muted">none</span>
      )}
      {candidates.length > 0 && (
        <Select
          aria-label="Set parent"
          variant="link"
          className={XS_LEADING}
          value=""
          placeholder="Set parent"
          options={candidates.map((t) => ({ value: t.id, label: `${t.title} (${statusLabel(t.status)})` }))}
          disabled={pending}
          contentClassName="max-w-[16rem]"
          onValueChange={(id) => {
            if (id) onChange(id);
          }}
        />
      )}
    </div>
  );
}
