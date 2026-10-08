import { useState } from 'react';
import { Link } from 'react-router';
import type { TaskRef } from '@awm/shared';
import { useDeleteTask } from '../api/queries';
import { useScrollIntoViewWhen } from '../hooks/useScrollIntoViewWhen';
import { useTick } from '../hooks/useTick';
import { agentState, agentStateTitle, timeAgo } from '../lib/format';
import { deleteTaskText } from '../lib/trash';
import { card, cardBoard, selectedRing } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { LiveDot } from './LiveDot';
import { ProgressBar } from './ProgressBar';
import { DragHandle } from './SortableList';
import { StatusBadge } from './StatusBadge';
import { TaskChips, type ChipTask } from './TaskChips';
import { TaskRow } from './TaskRow';

// The chip logic lives in TaskChips; these names stay importable from here (TaskPage, the project pages).
export { MilestoneNamesContext, NeedsInputBadge } from './TaskChips';

/** What a card needs: a task list item; description / notes are never shown (overview items omit them). */
export type CardTask = ChipTask;

/**
 * `board`: the kanban card (spec 3.1: title, chip row, progress, agent + time footer, no delete button);
 * `row`: a List tab row (`TaskRow`: one line, chips inline, agent column, no delete button); `card`: the stacked
 * card with the status badge (Overview).
 */
export type TaskCardVariant = 'board' | 'row' | 'card';

/** Link target of a task card (straight to the open question when there is one). */
export function taskHref(task: Pick<CardTask, 'id' | 'projectId' | 'openQuestions'>): string {
  return `/projects/${task.projectId}/tasks/${task.id}${task.openQuestions > 0 ? '?focus=question' : ''}`;
}

/** Trash button + confirm dialog for a task card (a sibling of the card link, never inside it). */
function DeleteTaskButton({ task }: { task: CardTask }) {
  const del = useDeleteTask();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          del.reset();
          setOpen(true);
        }}
        aria-label={`Move task ${task.title} to the trash`}
        title="Move to trash"
        className="shrink-0 self-start rounded px-1.5 py-0.5 text-xs text-muted hover:bg-red-bg hover:text-red-text"
      >
        x
      </button>
      <ConfirmDialog
        open={open}
        title="Move to trash"
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        pending={del.isPending}
        error={del.error}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          del.mutate({ id: task.id, projectId: task.projectId }, { onSuccess: () => setOpen(false) })
        }
      >
        {deleteTaskText(task.title, task.subtaskCounts)}
      </ConfirmDialog>
    </>
  );
}

/** Footer of a card: agent dot + name (idle dot grey) or "Unassigned", and the relative update time. */
function CardFooter({ task, now }: { task: CardTask; now: number }) {
  const agent = task.assignedAgent;
  return (
    <div className="flex items-center justify-between gap-3 text-xs text-muted">
      {agent ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <LiveDot state={agentState(agent, now)} title={agentStateTitle(agent, now)} />
          <span className="truncate">{agent.name}</span>
        </span>
      ) : (
        <span>Unassigned</span>
      )}
      <span className="shrink-0">{timeAgo(task.updatedAt, now)}</span>
    </div>
  );
}

export function TaskCard({
  task,
  taskIndex,
  deletable = true,
  compact = false,
  variant,
  projectName,
  idleHint = false,
  selected = false,
}: {
  task: CardTask;
  taskIndex?: Map<string, TaskRef>;
  /** Show the delete button (with confirm); never on board cards (delete lives on the task page). */
  deletable?: boolean;
  /** @deprecated Use `variant="board"`. */
  compact?: boolean;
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
  const v: TaskCardVariant = variant ?? (compact ? 'board' : 'card');
  const { subtaskCounts: c } = task;
  const chips = <TaskChips task={task} taskIndex={taskIndex} idleHint={idleHint} />;

  if (v === 'row') return <TaskRow task={task} taskIndex={taskIndex} selected={selected} />;

  if (v === 'board') {
    return (
      <div
        ref={ref}
        data-selected={selected || undefined}
        className={`${cardBoard} flex items-stretch transition-shadow hover:shadow-md ${task.archivedAt ? 'opacity-60' : ''} ${selected ? selectedRing : ''}`}
      >
        <DragHandle
          className="my-2.5 ml-1 self-start py-0.5 text-dot-idle"
          title="Drag to move (or focus, press Space, then the arrow keys)"
        />
        <Link
          to={taskHref(task)}
          aria-current={selected ? 'true' : undefined}
          className="flex min-w-0 flex-1 flex-col gap-2 p-3"
        >
          <h3 className="text-sm font-semibold break-words">{task.title}</h3>
          <div className="flex flex-wrap items-center gap-1.5 empty:hidden">{chips}</div>
          {c.total > 0 && <ProgressBar done={c.done} total={c.total} />}
          <CardFooter task={task} now={now} />
        </Link>
      </div>
    );
  }

  return (
    <div
      ref={ref}
      data-selected={selected || undefined}
      className={`${card} flex items-stretch gap-1 transition-shadow hover:shadow-md ${task.archivedAt ? 'opacity-60' : ''} ${selected ? selectedRing : ''}`}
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
          <CardFooter task={task} now={now} />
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
