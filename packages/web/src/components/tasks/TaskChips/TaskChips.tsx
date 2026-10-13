import { useContext } from 'react';
import type { TaskRef, TaskWithCounts } from '@awm/shared';
import { useTick } from '@/hooks/useTick';
import { externalRefChip, externalRefLabel } from '@/lib/links/github';
import { FieldChips } from '@/components/fields/FieldValue';
import { LabelChips } from '@/components/labels/LabelChips';
import { DodChip } from '@/components/tasks/DodChip';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { agentState } from '@/lib/agents/agents';
import { fieldsFor, type FieldSurface } from '@/lib/fields/fields';
import { countLabel, timeAgo } from '@/lib/format';
import { FieldDefsContext } from './FieldDefsContext';
import { MilestoneNamesContext } from './MilestoneNamesContext';
import { waitingOn } from './waitingOn';

export { LABEL_CHIPS_SHOWN } from '@/components/labels/LabelChips';

/** What the chips need: a task list item; description / notes are never shown (overview items omit them). */
export type ChipTask = Omit<TaskWithCounts, 'description' | 'notes'>;

/** `1 linked PR` / `3 linked PRs`. */
const prCountText = (n: number) => countLabel(n, 'linked PR');

/**
 * The chip row of a task card / row (spec 3.1): priority (`P0` red / `P1` amber / `P3` neutral; none for `p2`), `est S · 2h12`
 * (estimate · actual time, amber when overrun; only with an estimate),
 * `waiting on N: ...` (neutral), `#142` (mono id of the linked GitHub issue), a pull-request icon with the number of
 * linked PRs, a notes icon (`hasNotes`), `needs input` (purple, 600), `agent idle` (amber, with `idleHint`), `DoD checked` / `DoD c/t` (done tasks),
 * plus milestone, labels (at most LABEL_CHIPS_SHOWN, then `+N`), custom field values (`FieldDefsContext`; at most FIELD_CHIPS_SHOWN, then `+N`), `started early`, `open subtasks`, `archived` and `orphaned`. Renders the chips only (the caller
 * wraps them); nothing when no chip applies.
 */
export function TaskChips({
  task,
  taskIndex,
  idleHint = false,
  fieldSurface = 'card',
}: {
  task: ChipTask;
  taskIndex?: ReadonlyMap<string, TaskRef>;
  /** Flag an in-progress task whose assignee is idle (not live, not yet stale) with an "agent idle" chip. */
  idleHint?: boolean;
  /** Which custom fields to show: those flagged `onCard` (default) or `inList` (List rows). */
  fieldSurface?: FieldSurface;
}) {
  const now = useTick();
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const openSubtasks = c.total - c.done;
  const waiting = !task.isReady && task.status !== 'done' ? waitingOn(task, taskIndex) : null;
  const refChip = externalRefChip(task.externalRef);
  const milestoneNames = useContext(MilestoneNamesContext);
  const fieldDefs = useContext(FieldDefsContext);
  const fieldItems = fieldsFor(task, fieldDefs, fieldSurface);
  const milestoneName = task.milestoneId ? milestoneNames.get(task.milestoneId) : undefined;
  return (
    <>
      <PriorityBadge priority={task.priority} />
      <EstimateChip estimate={task.estimate} actualMinutes={task.actualMinutes} />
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
      {task.hasNotes && (
        <Badge tone="neutral" aria-label="Has notes" tip="Has notes">
          <Icon name="notes" className="size-3" />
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
      <LabelChips labels={task.labels} />
      <FieldChips items={fieldItems} />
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
