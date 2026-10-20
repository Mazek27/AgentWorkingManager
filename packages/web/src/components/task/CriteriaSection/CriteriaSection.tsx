import { CRITERION_TEXT_MAX } from '@awm/shared';
import { useAddCriteria, useMoveCriterion, useRemoveCriterion, useUpdateCriterion } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MutationError } from '@/components/common/MutationError';
import { SortableList } from '@/components/common/SortableList';
import { CriterionRow } from '@/components/task/CriteriaSection/CriterionRow';
import { QuickAddForm } from '@/components/task/QuickAddForm';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { cn } from '@/lib/utils';

/**
 * Acceptance criteria of the task: `done/total` in the heading (amber when a done / in-review task still has
 * unticked ones), a progress bar, checkbox rows (double-click to edit) and the "Add a criterion" form.
 */
export function CriteriaSection({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const add = useAddCriteria();
  const update = useUpdateCriterion();
  const remove = useRemoveCriterion();
  const move = useMoveCriterion();
  const ids = { taskId: task.id, projectId: task.projectId };
  const { total, done } = task.criteriaCounts;
  const unmet = (task.status === 'done' || task.status === 'in_review') && done < total;

  return (
    <TaskSection
      headingId="criteria-heading"
      title={
        <>
          Acceptance criteria
          {total > 0 && (
            <span className={cn('ml-2 text-sm font-normal tabular-nums', unmet ? 'text-amber-text' : 'text-muted')}>
              {done}/{total}
            </span>
          )}
        </>
      }
      headerClassName="flex-nowrap gap-4"
      actions={
        total > 0 ? (
          <ProgressBar counts={{ total, done, todo: total - done, in_progress: 0, blocked: 0 }} className="w-[200px]" />
        ) : null
      }
    >
      <Card className="overflow-hidden">
        {task.criteria.length === 0 ? (
          <p className={cn('px-4 py-[11px] text-sm text-muted', !readOnly && 'border-b border-divider')}>
            No acceptance criteria yet.
          </p>
        ) : (
          <SortableList
            items={task.criteria}
            label="Criterion"
            disabled={readOnly}
            as="ul"
            itemAs="li"
            className={cn('divide-y divide-divider', !readOnly && 'border-b border-divider')}
            onMove={(id, beforeId) => move.mutate({ id, beforeId, ...ids })}
          >
            {(c) => (
              <CriterionRow
                criterion={c}
                readOnly={readOnly}
                onToggle={(d) => update.mutate({ id: c.id, ...ids, patch: { done: d } })}
                onEdit={(text) => update.mutate({ id: c.id, ...ids, patch: { text } })}
                onRemove={() => remove.mutate({ id: c.id, ...ids })}
              />
            )}
          </SortableList>
        )}
        {!readOnly && (
          <QuickAddForm
            id="add-criterion"
            label="New acceptance criterion"
            placeholder="Add a criterion, e.g. 'Export works offline'"
            maxLength={CRITERION_TEXT_MAX}
            submitLabel="Add"
            pendingLabel="Adding..."
            mutation={add}
            className="px-4 py-2.5"
            onAdd={(text, clear) => add.mutate({ ...ids, texts: [text] }, { onSuccess: clear })}
          />
        )}
      </Card>
      <MutationError error={update.error} />
      <MutationError error={remove.error} prefix="Could not remove: " />
      <MutationError error={move.error} prefix="Could not reorder: " />
    </TaskSection>
  );
}
