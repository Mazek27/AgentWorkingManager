import { Link } from 'react-router';
import type { TaskRef } from '@awm/shared';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import { useTick } from '@/hooks/useTick';
import { AgentDot } from '@/components/common/AgentDot';
import { DragHandle } from '@/components/common/DragHandle';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { selectedRowClass } from '@/components/ui/Card';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { Tip } from '@/components/ui/Tooltip';
import { TaskChips, type ChipTask } from '@/components/tasks/TaskChips';
import { taskHref } from '@/lib/hrefs';
import { cn } from '@/lib/utils';

/**
 * A row of the List tab (spec 3.10): drag handle · title (600; done tasks in the body colour) over a 220px subtask
 * progress · chips (`TaskChips`) · status chip · agent column (130px: dot + name, or "Unassigned") · relative time
 * (70px, right). The row is one link to the task page; the handle is a sibling button, never inside the link. On
 * narrow screens the cells wrap under the title instead of scrolling sideways. `selected` (j / k): accent inset
 * bar + `aria-current`, scrolled into view; DOM focus is not moved. The delete action lives on the task page.
 */
export function TaskListRow({
  task,
  taskIndex,
  selected = false,
  reorderable = true,
}: {
  task: ChipTask;
  /** Dependency / question titles by id (the unfiltered task list). */
  taskIndex?: ReadonlyMap<string, TaskRef>;
  selected?: boolean;
  /** False while a filter is active: an inert handle glyph keeps the columns aligned (`DragHandle` renders nothing). */
  reorderable?: boolean;
}) {
  const ref = useScrollIntoViewWhen<HTMLDivElement>(selected);
  const now = useTick();
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const done = task.status === 'done';
  return (
    <div
      ref={ref}
      data-selected={selected || undefined}
      className={cn('flex items-center gap-3 px-4 py-3 transition-colors hover:bg-bg', task.archivedAt && 'opacity-60', selected && selectedRowClass)}
    >
      {reorderable ? (
        <DragHandle className="-ml-1 py-0.5" />
      ) : (
        <Tip content="Clear the filters to reorder">
          <span aria-hidden="true" className="-ml-1 select-none px-1 py-0.5 text-dot-idle opacity-50">
            {'⠿'}
          </span>
        </Tip>
      )}
      <Link
        to={taskHref(task)}
        aria-current={selected ? 'true' : undefined}
        className="flex min-w-0 flex-1 flex-wrap items-center gap-3"
      >
        <span className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
          <span className={cn('break-words font-semibold', done && 'text-fg-body')}>{task.title}</span>
          {c.total > 0 && <ProgressBar done={c.done} total={c.total} className="max-w-[220px]" />}
        </span>
        <TaskChips task={task} taskIndex={taskIndex} idleHint />
        <StatusBadge status={task.status} />
        <span className={cn('flex w-[130px] shrink-0 items-center gap-1.5 text-[13px]', done ? 'text-muted' : 'text-fg-body')}>
          {agent ? (
            <>
              {!done && <AgentDot agent={agent} now={now} />}
              <span className="truncate">{agent.name}</span>
            </>
          ) : (
            <span className="text-muted">Unassigned</span>
          )}
        </span>
        <RelativeTime iso={task.updatedAt} now={now} className="w-[70px] shrink-0 text-right text-[13px] text-muted" />
      </Link>
    </div>
  );
}