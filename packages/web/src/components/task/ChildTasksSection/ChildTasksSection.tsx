import { useCreateTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { TaskLink } from '@/components/task/PropertyCard/TaskLink';
import { QuickAddForm } from '@/components/task/QuickAddForm';
import { TaskSection } from '@/components/task/TaskSection';
import { EpicProgress } from '@/components/tasks/EpicProgress';
import { Card } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';

/** `3 child tasks are still open.` (singular: `1 child task is still open.`). */
export const openChildrenWarning = (open: number): string =>
  `${open} child ${open === 1 ? 'task is' : 'tasks are'} still open.`;

/**
 * Child tasks of an epic (CONTRACT "Parent tasks (epics)"): progress, the child list (status dot / check + link), the
 * "Add child task" form (hidden read-only) and an amber warning when the task is done / in review with open children.
 * Always rendered, so the add form is reachable on a task without children.
 */
export function ChildTasksSection({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const create = useCreateTask(task.projectId);
  // `?? []`: a server from before 0042 (blue/green overlap) sends no children / childCounts.
  const children = task.children ?? [];
  const open = children.filter((c) => c.status !== 'done').length;
  const warn = (task.status === 'done' || task.status === 'in_review') && open > 0;
  return (
    <TaskSection
      headingId="child-tasks-heading"
      title="Child tasks"
      headerClassName="flex-nowrap gap-4"
      actions={
        task.childCounts && task.childCounts.total > 0 ? (
          <EpicProgress counts={task.childCounts} compact className="w-[200px]" />
        ) : null
      }
    >
      {warn && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-sm text-amber-text">
          {openChildrenWarning(open)}
        </p>
      )}
      <Card className="overflow-hidden">
        {children.length === 0 ? (
          <p className="px-4 py-[11px] text-sm text-muted">
            No child tasks yet. Child tasks are full tasks with their own status and assignee; steps are above.
          </p>
        ) : (
          <ul className="divide-y divide-divider">
            {children.map((c) => (
              <li key={c.id} className="flex min-w-0 items-center gap-2 px-4 py-2 text-sm">
                {c.status === 'done' ? (
                  <Tip content="Done">
                    <span className="font-bold text-green" role="img" aria-label="Done">
                      ✓
                    </span>
                  </Tip>
                ) : (
                  <Dot tone={STATUS_STYLE[c.status].dot} label={statusLabel(c.status)} />
                )}
                <TaskLink projectId={task.projectId} task={c} />
              </li>
            ))}
          </ul>
        )}
        {!readOnly && (
          <QuickAddForm
            id="child-task-new"
            label="New child task"
            placeholder="Add child task"
            maxLength={300}
            submitLabel="Add"
            pendingLabel="Adding..."
            mutation={create}
            className="border-t border-divider px-4 py-2.5"
            onAdd={(title, clear) => create.mutate({ title, parentId: task.id }, { onSuccess: clear })}
          />
        )}
      </Card>
    </TaskSection>
  );
}
