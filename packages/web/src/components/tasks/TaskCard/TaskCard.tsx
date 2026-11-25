import type { TaskRef } from '@awm/shared';
import { Link } from 'react-router';
import { AgentAvatar } from '@/components/common/AgentAvatar';
import { DragHandle } from '@/components/common/DragHandle';
import { StatusBadge } from '@/components/common/StatusBadge';
import { DeleteTaskButton } from '@/components/tasks/DeleteTaskButton';
import { EpicProgress } from '@/components/tasks/EpicProgress';
import { PriorityStripe } from '@/components/tasks/PriorityStripe';
import { type ChipTask, TaskChips } from '@/components/tasks/TaskChips';
import { TaskKey } from '@/components/tasks/TaskKey';
import { TaskListRow } from '@/components/tasks/TaskListRow';
import { cardVariants } from '@/components/ui/Card';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { WorkingPill } from '@/components/ui/WorkingPill';
import { useNarrow } from '@/hooks/useNarrow';
import { useTick } from '@/hooks/useTick';
import { agentPhase, showsWorkingPill } from '@/lib/agents/agentPhase';
import { taskHref } from '@/lib/nav/hrefs';
import { appTypeClasses } from '@/lib/tasks/labels';
import { cn } from '@/lib/utils';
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
  narrow,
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
  /**
   * Narrow (mobile) layout; defaults to the viewport (below `md`). The status chip moves to the top right beside the
   * key, the estimate drops `est `, and labels / milestone / parent fold into one `+N` chip. Desktop is unchanged.
   */
  narrow?: boolean;
}) {
  const now = useTick();
  const viewportNarrow = useNarrow();
  const isNarrow = narrow ?? viewportNarrow;
  const v = variant;
  const { subtaskCounts: c } = task;
  const typed = appTypeClasses(task);
  const pill = showsWorkingPill(task.assignedAgent, task, now) ? (
    <WorkingPill size="sm" className="self-start" label={agentPhase(task.assignedAgent, task, now).label} />
  ) : null;
  const chips = <TaskChips task={task} taskIndex={taskIndex} idleHint={idleHint} narrow={isNarrow} />;

  if (v === 'row') return <TaskListRow task={task} taskIndex={taskIndex} />;

  if (v === 'board') {
    return (
      <div
        className={cardVariants({
          radius: 'board',
          className: cn(
            'group relative flex items-stretch transition-shadow hover:shadow-md',
            task.status === 'done' && 'opacity-[.92]',
            task.archivedAt && 'opacity-60',
            typed?.border,
          ),
        })}
      >
        {/* Board cards: a decorative left stripe in the priority colour (none for p2); the chip row carries the label. */}
        <PriorityStripe priority={task.priority} />
        {/* Hidden until the card is hovered or the handle focused (always shown below md: no hover on touch); absolutely placed in the key row. */}
        <DragHandle
          className={cn(
            'absolute top-2 z-10 py-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 max-md:px-2 max-md:py-1 max-md:opacity-100',
            isNarrow ? 'right-24' : task.assignedAgent ? 'right-9' : 'right-2',
          )}
          tip="Drag to move (or focus, press Space, then the arrow keys)"
        />
        <Link
          to={taskHref(task)}
          data-narrow={isNarrow ? '' : undefined}
          className="flex min-w-0 flex-1 flex-col gap-2 py-[11px] pr-3 pl-3.5"
        >
          <div className="flex min-h-[18px] items-center justify-between gap-2">
            <TaskKey task={task} className="text-[11px]" />
            {isNarrow ? (
              <StatusBadge status={task.status} />
            ) : (
              task.assignedAgent && <AgentAvatar agent={task.assignedAgent} now={now} />
            )}
          </div>
          <h3 className={cn('text-sm leading-[18px] font-semibold break-words', typed?.text)}>{task.title}</h3>
          <div className="flex flex-wrap items-center gap-1.5 empty:hidden">{chips}</div>
          {pill}
          {c.total > 0 && <ProgressBar counts={c} compact />}
          {task.childCounts && <EpicProgress counts={task.childCounts} />}
          {!isNarrow && <TaskCardFooter task={task} now={now} board />}
        </Link>
      </div>
    );
  }

  return (
    <div
      className={cardVariants({
        className: cn(
          'flex items-stretch gap-1 transition-shadow hover:shadow-md',
          task.archivedAt && 'opacity-60',
          typed?.border,
        ),
      })}
    >
      <DragHandle className="my-2 ml-1 self-start py-1" />
      <Link to={taskHref(task)} className="block min-w-0 flex-1 p-3">
        {projectName !== undefined && <p className="mb-0.5 truncate text-xs font-medium text-muted">{projectName}</p>}
        {isNarrow ? (
          <div data-narrow className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <TaskKey task={task} />
              <StatusBadge status={task.status} />
            </div>
            <h3 className={cn('min-w-0 text-sm font-medium break-words', typed?.text)}>{task.title}</h3>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 empty:hidden">{chips}</div>
          </div>
        ) : (
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
            <h3 className={cn('min-w-0 text-sm font-medium break-words', typed?.text)}>
              <TaskKey task={task} className="mr-1.5 align-baseline font-normal" />
              {task.title}
            </h3>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {chips}
              <StatusBadge status={task.status} />
            </div>
          </div>
        )}
        {pill && <div className="mt-2 flex">{pill}</div>}
        {c.total > 0 && (
          <div className="mt-2">
            <ProgressBar counts={c} />
          </div>
        )}
        {task.childCounts && <EpicProgress counts={task.childCounts} className="mt-2" />}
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
