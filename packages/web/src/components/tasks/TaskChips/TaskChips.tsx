import { useContext } from 'react';
import type { TaskRef, TaskWithCounts } from '@awm/shared';
import { useTick } from '@/hooks/useTick';
import { externalRefChip, externalRefLabel } from '@/lib/github';
import { LabelChip } from '@/components/labels/LabelChip';
import { DodChip } from '@/components/tasks/DodChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { agentState } from '@/lib/agents';
import { countLabel, timeAgo } from '@/lib/format';
import { MilestoneNamesContext } from './MilestoneNamesContext';
import { waitingOn } from './waitingOn';

/** Label chips shown on a card / row; the rest collapse into a "+N" chip listing their names. */
export const LABEL_CHIPS_SHOWN = 3;

/** What the chips need: a task list item; description / notes are never shown (overview items omit them). */
export type ChipTask = Omit<TaskWithCounts, 'description' | 'notes'>;

/** `1 linked PR` / `3 linked PRs`. */
const prCountText = (n: number) => countLabel(n, 'linked PR');

/**
 * The chip row of a task card / row (spec 3.1): priority (`P0` red / `P1` amber / `P3` neutral; none for `p2`),
 * `waiting on N: ...` (neutral), `#142` (mono id of the linked GitHub issue), a pull-request icon with the number of
 * linked PRs, `needs input` (purple, 600), `agent idle` (amber, with `idleHint`), `DoD checked` / `DoD c/t` (done tasks),
 * plus milestone, labels (at most LABEL_CHIPS_SHOWN, then `+N`), `started early`, `open subtasks`, `archived` and `orphaned`. Renders the chips only (the caller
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
      <PriorityBadge priority={task.priority} />
      {waiting && (
        <Badge tone="neutral" className="max-w-[16rem] truncate" tip={waiting.title}>
          {waiting.text}
        </Badge>
      )}
      {refChip && (
        <Badge mono tip={`Linked to GitHub issue ${externalRefLabel(task.externalRef)}`}>
          {refChip}
        </Badge>
      )}
      {task.prCount > 0 && (
        <Badge tone="neutral" className="gap-1" aria-label={prCountText(task.prCount)} tip={prCountText(task.prCount)}>
          <Icon name="git-pull-request" className="size-3" />
          {task.prCount}
        </Badge>
      )}
      <NeedsInputBadge count={task.openQuestions} />
      {idleHint && task.status === 'in_progress' && agent && agentState(agent, now) === 'idle' && (
        <Badge
          tone="amber"
          tip={`${agent.name} has not called the server for ${timeAgo(agent.lastSeenAt, now).replace(' ago', '')}`}
        >
          agent idle
        </Badge>
      )}
      {task.status === 'done' && <DodChip check={task.dodCheck} />}
      {milestoneName && (
        <Badge tone="accent" className="max-w-[10rem] truncate" tip={`Milestone: ${milestoneName}`}>
          {milestoneName}
        </Badge>
      )}
      {task.labels.slice(0, LABEL_CHIPS_SHOWN).map((l) => (
        <LabelChip key={l.id} label={l} />
      ))}
      {task.labels.length > LABEL_CHIPS_SHOWN && (
        <Badge
          tone="neutral"
          tip={task.labels
            .slice(LABEL_CHIPS_SHOWN)
            .map((l) => l.name)
            .join(', ')}
          aria-label={`${task.labels.length - LABEL_CHIPS_SHOWN} more labels`}
        >
          +{task.labels.length - LABEL_CHIPS_SHOWN}
        </Badge>
      )}
      {waiting && task.status === 'in_progress' && (
        <Badge tone="amber" tip="Started before all of its dependencies were done">
          started early
        </Badge>
      )}
      {task.status === 'done' && openSubtasks > 0 && <Badge tone="amber">open subtasks</Badge>}
      {task.archivedAt && (
        <Badge tone="neutral" tip={`Archived ${timeAgo(task.archivedAt, now)}`}>
          archived
        </Badge>
      )}
      <OrphanedPill task={task} />
    </>
  );
}
