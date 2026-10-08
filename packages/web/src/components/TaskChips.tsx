import { createContext, useContext } from 'react';
import type { TaskRef, TaskWithCounts } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { externalRefChip, externalRefLabel } from '../lib/github';
import { DodChip } from './DodChip';
import { OrphanedPill } from './OrphanedPill';
import { Chip } from './ui/Chip';
import { agentState } from '@/lib/agents';
import { timeAgo } from '@/lib/format';

/**
 * Milestone names by id for the cards of a page (provided by the Board / List pages); a card shows a chip with
 * the name of its milestone when known. The default (empty) map shows nothing.
 */
export const MilestoneNamesContext = createContext<ReadonlyMap<string, string>>(new Map());

/** What the chips need: a task list item; description / notes are never shown (overview items omit them). */
export type ChipTask = Omit<TaskWithCounts, 'description' | 'notes'>;

/** "waiting on N" chip text and tooltip: unfinished prerequisites, named via `index` when known. */
export function waitingOn(task: Pick<ChipTask, 'blockedBy'>, index?: ReadonlyMap<string, TaskRef>) {
  const open = task.blockedBy.filter((id) => index?.get(id)?.status !== 'done');
  const ids = open.length > 0 ? open : task.blockedBy;
  const names = ids.map((id) => index?.get(id)?.title ?? `#${id}`);
  const shown = names.slice(0, 2).join(', ');
  const more = names.length > 2 ? ` +${names.length - 2}` : '';
  return { text: `waiting on ${ids.length}: ${shown}${more}`, title: `Waiting on: ${names.join(', ')}` };
}

/** Purple "needs input" badge (weight 600): the task has open questions to the human. */
export function NeedsInputBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <Chip tone="purple" semantic title={`${count} open question${count === 1 ? '' : 's'} waiting for your answer`}>
      needs input{count > 1 ? ` (${count})` : ''}
    </Chip>
  );
}

/**
 * The chip row of a task card / row (spec 3.1): `waiting on N: ...` (neutral), `#142` (mono id of the linked GitHub
 * issue), `needs input` (purple, 600), `agent idle` (amber, with `idleHint`), `DoD checked` / `DoD c/t` (done tasks),
 * plus milestone, `started early`, `open subtasks`, `archived` and `orphaned`. Renders the chips only (the caller
 * wraps them); nothing when no chip applies.
 */
export function TaskChips({
  task,
  taskIndex,
  idleHint = false,
}: {
  task: ChipTask;
  taskIndex?: ReadonlyMap<string, TaskRef>;
  /** Flag an in-progress task whose assignee is idle (not live, not yet stale) with an "agent idle" chip. */
  idleHint?: boolean;
}) {
  const now = useTick();
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const openSubtasks = c.total - c.done;
  const waiting = !task.isReady && task.status !== 'done' ? waitingOn(task, taskIndex) : null;
  const refChip = externalRefChip(task.externalRef);
  const milestoneNames = useContext(MilestoneNamesContext);
  const milestoneName = task.milestoneId ? milestoneNames.get(task.milestoneId) : undefined;
  return (
    <>
      {waiting && (
        <Chip tone="neutral" className="max-w-[16rem] truncate" title={waiting.title}>
          {waiting.text}
        </Chip>
      )}
      {refChip && (
        <Chip mono title={`Linked to GitHub issue ${externalRefLabel(task.externalRef)}`}>
          {refChip}
        </Chip>
      )}
      <NeedsInputBadge count={task.openQuestions} />
      {idleHint && task.status === 'in_progress' && agent && agentState(agent, now) === 'idle' && (
        <Chip
          tone="amber"
          title={`${agent.name} has not called the server for ${timeAgo(agent.lastSeenAt, now).replace(' ago', '')}`}
        >
          agent idle
        </Chip>
      )}
      {task.status === 'done' && <DodChip check={task.dodCheck} />}
      {milestoneName && (
        <Chip tone="accent" className="max-w-[10rem] truncate" title={`Milestone: ${milestoneName}`}>
          {milestoneName}
        </Chip>
      )}
      {waiting && task.status === 'in_progress' && (
        <Chip tone="amber" title="Started before all of its dependencies were done">
          started early
        </Chip>
      )}
      {task.status === 'done' && openSubtasks > 0 && <Chip tone="amber">open subtasks</Chip>}
      {task.archivedAt && (
        <Chip tone="neutral" title={`Archived ${timeAgo(task.archivedAt, now)}`}>
          archived
        </Chip>
      )}
      <OrphanedPill task={task} />
    </>
  );
}
