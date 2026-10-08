import { createContext, useContext, useState } from 'react';
import { Link } from 'react-router';
import type { TaskRef, TaskWithCounts } from '@awm/shared';
import { useDeleteTask } from '../api/queries';
import { useScrollIntoViewWhen } from '../hooks/useScrollIntoViewWhen';
import { useTick } from '../hooks/useTick';
import { agentState, agentStateTitle, timeAgo } from '../lib/format';
import { externalRefChip, externalRefLabel } from '../lib/github';
import { deleteTaskText } from '../lib/trash';
import { card, selectedRing } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { DodChip } from './DodChip';
import { LiveDot } from './LiveDot';
import { OrphanedPill } from './OrphanedPill';
import { ProgressBar } from './ProgressBar';
import { DragHandle } from './SortableList';
import { StatusBadge } from './StatusBadge';

const chip = 'whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium';

/**
 * Milestone names by id for the cards of a page (provided by ProjectPage); a card shows a chip with the name of
 * its milestone when known. The default (empty) map shows nothing.
 */
export const MilestoneNamesContext = createContext<ReadonlyMap<string, string>>(new Map());

/** What a card needs: a task list item; description / notes are never shown (overview items omit them). */
export type CardTask = Omit<TaskWithCounts, 'description' | 'notes'>;

/** "waiting on N" chip text and tooltip: unfinished prerequisites, named via `index` when known. */
function waitingOn(task: CardTask, index?: Map<string, TaskRef>) {
  const open = task.blockedBy.filter((id) => index?.get(id)?.status !== 'done');
  const ids = open.length > 0 ? open : task.blockedBy;
  const names = ids.map((id) => index?.get(id)?.title ?? `#${id}`);
  const shown = names.slice(0, 2).join(', ');
  const more = names.length > 2 ? ` +${names.length - 2}` : '';
  return { text: `waiting on ${ids.length}: ${shown}${more}`, title: `Waiting on: ${names.join(', ')}` };
}

/** Link target of a task card (straight to the open question when there is one). */
export function taskHref(task: Pick<CardTask, 'id' | 'projectId' | 'openQuestions'>): string {
  return `/projects/${task.projectId}/tasks/${task.id}${task.openQuestions > 0 ? '?focus=question' : ''}`;
}

/** Violet "needs input" badge: the task has open questions to the human. */
export function NeedsInputBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      className={`${chip} bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200`}
      title={`${count} open question${count === 1 ? '' : 's'} waiting for your answer`}
    >
      needs input{count > 1 ? ` (${count})` : ''}
    </span>
  );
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
        className="shrink-0 self-start rounded px-1.5 py-0.5 text-xs text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:text-red-400 dark:text-zinc-500 dark:hover:bg-red-950"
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

export function TaskCard({
  task,
  taskIndex,
  deletable = true,
  compact = false,
  projectName,
  idleHint = false,
  selected = false,
}: {
  task: CardTask;
  taskIndex?: Map<string, TaskRef>;
  /** Show the delete button (with confirm). */
  deletable?: boolean;
  /** Board card: no status badge (the column states it), chips wrap under the title. */
  compact?: boolean;
  /** Cross-project lists (overview): the project name shown above the title. */
  projectName?: string;
  /** Flag an in-progress task whose assignee is idle (not live, not yet stale) with an "agent idle" chip. */
  idleHint?: boolean;
  /** Keyboard selection (j / k): ring + `aria-current`, scrolled into view; DOM focus is not moved. */
  selected?: boolean;
}) {
  const ref = useScrollIntoViewWhen<HTMLDivElement>(selected);
  const now = useTick();
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const openSubtasks = c.total - c.done;
  const waiting = !task.isReady && task.status !== 'done' ? waitingOn(task, taskIndex) : null;
  const refChip = externalRefChip(task.externalRef);
  const milestoneName = task.milestoneId ? useContext(MilestoneNamesContext).get(task.milestoneId) : undefined;
  const chips = (
    <>
      {milestoneName && (
        <span
          className={`${chip} max-w-[10rem] truncate bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200`}
          title={`Milestone: ${milestoneName}`}
        >
          {milestoneName}
        </span>
      )}
      {refChip && (
        <span
          className={`${chip} bg-slate-100 font-mono text-slate-700 dark:bg-zinc-800 dark:text-zinc-300`}
          title={`Linked to GitHub issue ${externalRefLabel(task.externalRef)}`}
        >
          {refChip}
        </span>
      )}
      {waiting && (
        <span
          className={`${chip} max-w-[16rem] truncate bg-slate-100 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300`}
          title={waiting.title}
        >
          {waiting.text}
        </span>
      )}
      {waiting && task.status === 'in_progress' && (
        <span
          className={`${chip} bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200`}
          title="Started before all of its dependencies were done"
        >
          started early
        </span>
      )}
      {task.status === 'done' && openSubtasks > 0 && (
        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          open subtasks
        </span>
      )}
      {task.status === 'done' && <DodChip check={task.dodCheck} />}
      {task.archivedAt && (
        <span
          className={`${chip} bg-slate-200 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400`}
          title={`Archived ${timeAgo(task.archivedAt, now)}`}
        >
          archived
        </span>
      )}
      {idleHint && task.status === 'in_progress' && agent && agentState(agent, now) === 'idle' && (
        <span
          className={`${chip} bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200`}
          title={`${agent.name} has not called the server for ${timeAgo(agent.lastSeenAt, now).replace(' ago', '')}`}
        >
          agent idle
        </span>
      )}
      <OrphanedPill task={task} />
      <NeedsInputBadge count={task.openQuestions} />
    </>
  );
  return (
    <div
      ref={ref}
      data-selected={selected || undefined}
      className={`${card} flex items-stretch gap-1 transition-shadow hover:shadow-md ${task.archivedAt ? 'opacity-60' : ''} ${selected ? selectedRing : ''}`}
    >
      <DragHandle className="my-2 ml-1 self-start py-1" title={compact ? 'Drag to move (or focus, press Space, then the arrow keys)' : undefined} />
      <Link
        to={taskHref(task)}
        aria-current={selected ? 'true' : undefined}
        className={`block min-w-0 flex-1 ${compact ? 'p-2.5' : 'p-3'}`}
      >
        {projectName !== undefined && (
          <p className="mb-0.5 truncate text-xs font-medium text-slate-500 dark:text-zinc-400">{projectName}</p>
        )}
        {compact ? (
          <>
            <h3 className="text-sm font-medium break-words">{task.title}</h3>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">{chips}</div>
          </>
        ) : (
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
            <h3 className="min-w-0 text-sm font-medium break-words">{task.title}</h3>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {chips}
              <StatusBadge status={task.status} />
            </div>
          </div>
        )}
        {c.total > 0 && (
          <div className="mt-2">
            <ProgressBar done={c.done} total={c.total} />
          </div>
        )}
        <div className="mt-2 flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-zinc-400">
          {agent ? (
            <span className="inline-flex items-center gap-1.5">
              <LiveDot state={agentState(agent, now)} title={agentStateTitle(agent, now)} />
              {agent.name}
            </span>
          ) : (
            <span>Unassigned</span>
          )}
          <span>{timeAgo(task.updatedAt, now)}</span>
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
