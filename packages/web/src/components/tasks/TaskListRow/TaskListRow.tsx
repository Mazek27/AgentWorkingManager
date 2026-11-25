import type { TaskRef } from '@awm/shared';
import { Link } from 'react-router';
import { AgentDot } from '@/components/common/AgentDot';
import { DragHandle } from '@/components/common/DragHandle';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { type ChipTask, TaskChips } from '@/components/tasks/TaskChips';
import { TaskKey } from '@/components/tasks/TaskKey';
import { Checkbox } from '@/components/ui/Checkbox';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { agentState } from '@/lib/agents/agents';
import { taskHref } from '@/lib/nav/hrefs';
import { appTypeClasses } from '@/lib/tasks/labels';
import { cn } from '@/lib/utils';

/**
 * A row of the List tab (spec 3.10): selection checkbox (optional) · drag handle · title (600; done tasks in the body colour) over a 220px subtask
 * progress · chips (`TaskChips`) · status chip · agent column (130px: dot + name, or "Unassigned") · relative time
 * (70px, right). The row is one link to the task page; the handle is a sibling button, never inside the link. On
 * narrow screens the cells wrap under the title instead of scrolling sideways. The delete action lives on the task
 * page.
 */
export function TaskListRow({
  task,
  taskIndex,
  reorderable = true,
  reorderHint = 'Clear the filters to reorder',
  selection,
}: {
  task: ChipTask;
  /** Dependency / question titles by id (the unfiltered task list). */
  taskIndex?: ReadonlyMap<string, TaskRef>;
  /** False while a filter is active: an inert handle glyph keeps the columns aligned (`DragHandle` renders nothing). */
  reorderable?: boolean;
  /** The inert handle's tooltip: what to undo to reorder (`reorderHint()`). */
  reorderHint?: string;
  /**
   * Bulk selection (List tab): a checkbox before the handle, a sibling of the link and outside the drag handle, so it
   * never starts a drag. `onToggle(shift)` gets whether Shift was held (range selection). Omitted = no checkbox.
   */
  selection?: { selected: boolean; onToggle: (shift: boolean) => void };
}) {
  const now = useTick();
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const done = task.status === 'done';
  const typed = appTypeClasses(task);
  const mutedAgent = done || !agent || agentState(agent, now) === 'stale';
  return (
    <div
      className={cn(
        'flex items-center gap-2.5 px-4 py-2.5 transition-colors hover:bg-bg',
        task.archivedAt && 'opacity-60',
        selection?.selected && 'bg-accent-row',
        typed && cn('border-l-2', typed.border),
      )}
    >
      {selection && (
        <Checkbox
          checked={selection.selected}
          aria-label={`Select ${task.title}`}
          // Shift+click would otherwise extend the page's text selection.
          onMouseDown={(e) => {
            if (e.shiftKey) e.preventDefault();
          }}
          onClick={(e) => selection.onToggle(e.shiftKey)}
        />
      )}
      {reorderable ? (
        <DragHandle className="-ml-1 py-0.5" />
      ) : (
        <Tip content={reorderHint}>
          <span aria-hidden="true" className="-ml-1 select-none px-1 py-0.5 text-muted opacity-40">
            {'⠿'}
          </span>
        </Tip>
      )}
      <Link to={taskHref(task)} className="flex min-w-0 flex-1 flex-wrap items-center gap-3 md:flex-nowrap">
        <span className="flex min-w-0 flex-[1_1_260px] flex-col gap-[5px]">
          <span className="flex min-w-0 items-center gap-2 text-[13px]">
            <TaskKey task={task} className="shrink-0 text-[11px] font-normal" />
            <Tip content={task.title}>
              <span className={cn('truncate font-semibold', done && 'text-fg-body', typed?.text)}>{task.title}</span>
            </Tip>
          </span>
          {c.total > 0 && <ProgressBar bare counts={c} className="w-full max-w-[220px]" />}
        </span>
        {/* md+: a fixed 210px track. min-w-0 keeps a wide chip (`waiting on 1: <title>`) from widening the cell and
            shifting the row's columns; the chip truncates inside it instead. */}
        <span className="flex flex-wrap items-center gap-1.5 md:min-w-0 md:flex-[0_0_210px]">
          <TaskChips task={task} taskIndex={taskIndex} idleHint fieldSurface="list" />
        </span>
        <span className="flex shrink-0 items-center md:w-24">
          <StatusBadge status={task.status} />
        </span>
        <span
          className={cn(
            'flex shrink-0 items-center gap-1.5 text-[12px] md:w-[130px]',
            mutedAgent ? 'text-muted' : 'text-fg-body',
          )}
        >
          {agent ? (
            <>
              {!done && <AgentDot agent={agent} now={now} />}
              <span className="truncate">{agent.name}</span>
            </>
          ) : (
            <span>Unassigned</span>
          )}
        </span>
        <RelativeTime
          iso={task.updatedAt}
          now={now}
          className="shrink-0 text-[12px] text-muted md:w-[70px] md:text-right"
        />
      </Link>
    </div>
  );
}
