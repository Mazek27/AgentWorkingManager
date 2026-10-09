import { Link } from 'react-router';
import type { TaskRef } from '@awm/shared';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import { useTick } from '@/hooks/useTick';
import { cn } from '@/lib/utils';
import { cardVariants } from '@/components/ui/Card';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { DragHandle } from '@/components/common/DragHandle';
import { StatusBadge } from '@/components/common/StatusBadge';
import { TaskChips, type ChipTask } from '@/components/tasks/TaskChips';
import { DeleteTaskButton } from '@/components/tasks/DeleteTaskButton';
import { TaskListRow } from '@/components/tasks/TaskListRow';
import { taskHref } from '@/lib/hrefs';
import { PRIORITY_STYLE } from '@/lib/priority';
import { TaskCardFooter } from './TaskCardFooter';

/** What a card needs: a task list item; description / notes are never shown (overview items omit them). */
export type CardTask = ChipTask;

/**
 * `board`: the kanban card (spec 3.1: title, chip row, progress, agent + time footer, no delete button);
 * `row`: a List tab row (`TaskListRow`: one line, chips inline, agent column, no delete button); `card`: the stacked
 * card with the status badge (Overview).
 */
export type TaskCardVariant = 'board' | 'row' | 'card';

export function TaskCard({
  task,
  taskIndex,
  deletable = true,
  variant = 'card',
  projectName,
  idleHint = false,
  selected = false,
}: {
  task: CardTask;
  taskIndex?: Map<string, TaskRef>;
  /** Show the delete button (with confirm); never on board cards (delete lives on the task page). */
  deletable?: boolean;
  variant?: TaskCardVariant;
  /** Cross-project lists (overview): the project name shown above the title. */
  projectName?: string;
  /** Flag an in-progress task whose assignee is idle (not live, not yet stale) with an "agent idle" chip. */
  idleHint?: boolean;
  /** Keyboard selection (j / k): ring + `aria-current`, scrolled into view; DOM focus is not moved. */
  selected?: boolean;
}) {
  const ref = useScrollIntoViewWhen<HTMLDivElement>(selected);
  const now = useTick();
  const v = variant;
  const { subtaskCounts: c } = task;
  const chips = <TaskChips task={task} taskIndex={taskIndex} idleHint={idleHint} />;
  // Board cards: a decorative left stripe in the priority colour (none for p2); the chip row carries the label.
  const stripe = PRIORITY_STYLE[task.priority].stripe;

  if (v === 'row') return <TaskListRow task={task} taskIndex={taskIndex} selected={selected} />;

  if (v === 'board') {
    return (
      <div
        ref={ref}
        data-selected={selected || undefined}
        className={cardVariants({
          radius: 'board',
          selected,
          className: cn('relative flex items-stretch transition-shadow hover:shadow-md', task.archivedAt && 'opacity-60'),
        })}
      >
        {stripe && (
          // Inside the 1px border: the inner radius is the board radius (10px) minus the border.
          <span aria-hidden="true" className={cn('absolute inset-y-0 left-0 w-[3px] rounded-l-[9px]', stripe)} />
        )}
        <DragHandle
          className="my-2.5 ml-1 self-start py-0.5 text-dot-idle"
          tip="Drag to move (or focus, press Space, then the arrow keys)"
        />
        <Link
          to={taskHref(task)}
          aria-current={selected ? 'true' : undefined}
          className="flex min-w-0 flex-1 flex-col gap-2 p-3"
        >
          <h3 className="text-sm font-semibold break-words">{task.title}</h3>
          <div className="flex flex-wrap items-center gap-1.5 empty:hidden">{chips}</div>
          {c.total > 0 && <ProgressBar done={c.done} total={c.total} />}
          <TaskCardFooter task={task} now={now} />
        </Link>
      </div>
    );
  }

  return (
    <div
      ref={ref}
      data-selected={selected || undefined}
      className={cardVariants({
        selected,
        className: cn('flex items-stretch gap-1 transition-shadow hover:shadow-md', task.archivedAt && 'opacity-60'),
      })}
    >
      <DragHandle className="my-2 ml-1 self-start py-1" />
      <Link to={taskHref(task)} aria-current={selected ? 'true' : undefined} className="block min-w-0 flex-1 p-3">
        {projectName !== undefined && <p className="mb-0.5 truncate text-xs font-medium text-muted">{projectName}</p>}
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
          <h3 className="min-w-0 text-sm font-medium break-words">{task.title}</h3>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            {chips}
            <StatusBadge status={task.status} />
          </div>
        </div>
        {c.total > 0 && (
          <div className="mt-2">
            <ProgressBar done={c.done} total={c.total} />
          </div>
        )}
        <div className="mt-2">
          <TaskCardFooter task={task} now={now} />
        </div>
      </Link>
      {deletable && (
        <div className="py-2 pr-1">
          <DeleteTaskButton task={task} />
        </div>
      )}
    </div>
  );
}
