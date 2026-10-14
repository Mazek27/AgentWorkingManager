import { useState } from 'react';
import type { TaskRef, TaskRelationKind, TaskRelationSide } from '@awm/shared';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { XS_LEADING } from '@/components/task/linkLeading';
import { TaskLink } from '@/components/task/PropertyCard/TaskLink';
import { RemoveButton } from '@/components/task/RemoveButton';
import { Badge } from '@/components/ui/Badge';
import { Select } from '@/components/ui/Select';
import { StatusBadge } from '@/components/common/StatusBadge';
import { statusLabel } from '@/lib/tasks/status';

/** Side label of a relation seen from this task. */
export const RELATION_SIDE_LABEL: Record<TaskRelationSide, string> = {
  relates: 'relates to',
  duplicates: 'duplicate of',
  duplicatedBy: 'duplicated by',
};

/**
 * "Related" row value (CONTRACT "Task relations"): each related task as link, side chip (Meta, muted), status chip (State) and a remove button;
 * then "Add relation" (kind select, then target select) when there are candidates. "Duplicate of..." is hidden once the
 * task is already a duplicate. Changes go through the callbacks.
 */
export function RelationsValue({
  task,
  candidates,
  pending,
  onAdd,
  onRemove,
}: {
  task: Pick<TaskDetail, 'projectId' | 'relations' | 'status'>;
  candidates: readonly TaskRef[];
  pending: boolean;
  onAdd: (kind: TaskRelationKind, id: string) => void;
  onRemove: (id: string) => void;
}) {
  const [kind, setKind] = useState<TaskRelationKind | ''>('');
  // An old server (blue/green overlap) omits the field.
  const relations = task.relations ?? [];
  const isDuplicate = relations.some((r) => r.relation === 'duplicates');
  const kindOptions = [
    { value: 'relates', label: 'Relates to…' },
    ...(isDuplicate ? [] : [{ value: 'duplicates', label: 'Duplicate of…' }]),
  ];
  return (
    <div className="flex min-w-0 flex-row flex-wrap items-center justify-end gap-x-2 gap-y-1">
      {relations.length === 0 && <span className="text-muted">none</span>}
      {relations.map((r) => (
        <span key={r.id} className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
          <TaskLink projectId={task.projectId} task={r} showKey />
          <Badge className="text-muted">{RELATION_SIDE_LABEL[r.relation]}</Badge>
          <StatusBadge status={r.status} />
          <RemoveButton
            label={`Remove relation ${r.title}`}
            tip="Remove relation"
            className="text-xs"
            disabled={pending}
            onClick={() => onRemove(r.id)}
          >
            ×
          </RemoveButton>
        </span>
      ))}
      {candidates.length > 0 && (
        <>
          <Select
            aria-label="Add relation"
            variant="link"
            className={XS_LEADING}
            value={kind}
            placeholder="Add relation"
            options={kindOptions}
            disabled={pending}
            onValueChange={(k) => setKind(k === 'duplicates' || k === 'relates' ? k : '')}
          />
          {kind !== '' && (
            <Select
              aria-label={kind === 'duplicates' ? 'Duplicate of task' : 'Related task'}
              variant="link"
              className={XS_LEADING}
              value=""
              placeholder="Choose task"
              options={candidates.map((t) => ({ value: t.id, label: `${t.title} (${statusLabel(t.status)})` }))}
              disabled={pending}
              contentClassName="max-w-[16rem]"
              onValueChange={(id) => {
                if (!id) return;
                onAdd(kind, id);
                setKind('');
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
