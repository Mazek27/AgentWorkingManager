import type { TaskAgentRef, TaskRef, TaskWithCounts } from '@awm/shared';
import { Fragment, type KeyboardEvent, type MouseEvent, type ReactNode, useContext, useState } from 'react';
import { FieldChips } from '@/components/fields/FieldValue';
import { LabelChips } from '@/components/labels/LabelChips';
import { AutoResumeChip } from '@/components/task/AutoResumeBadge';
import { OverlapChipList } from '@/components/task/OverlapChips';
import { AgentIdleBadge } from '@/components/tasks/AgentIdleBadge';
import { CriteriaChip } from '@/components/tasks/CriteriaChip';
import { DodChip } from '@/components/tasks/DodChip';
import { DueChip, isOverdue } from '@/components/tasks/DueChip';
import { epicProgressText } from '@/components/tasks/EpicProgress';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { GateChip } from '@/components/tasks/GateChip';
import { MilestoneChip } from '@/components/tasks/MilestoneChip';
import { ModelMixChip } from '@/components/tasks/ModelMixChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { ParkedChip } from '@/components/tasks/ParkedChip';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { PrRollupChip } from '@/components/tasks/PrRollupChip';
import { ReviewVerdictChip } from '@/components/tasks/ReviewVerdictChip';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { useTick } from '@/hooks/useTick';
import { agentState } from '@/lib/agents/agents';
import { type FieldSurface, fieldsFor } from '@/lib/fields/fields';
import { countLabel, timeAgo } from '@/lib/format';
import { externalRefChip, externalRefLabel } from '@/lib/links/github';
import { localToday } from '@/lib/tasks/dueDate';
import { isParkOverdue } from '@/lib/tasks/park';
import { FieldDefsContext } from './FieldDefsContext';
import { MilestoneNamesContext } from './MilestoneNamesContext';
import { ProjectGatesContext } from './ProjectGatesContext';
import { waitingOn } from './waitingOn';

export { LABEL_CHIPS_SHOWN } from '@/components/labels/LabelChips';

/**
 * What the chips need: a task list item; description / notes are never shown (overview and card items omit them) and
 * the assignee is the compact `TaskAgentRef` (a card item's; a full item's `Agent` fits it).
 */
export type ChipTask = Omit<TaskWithCounts, 'description' | 'notes' | 'assignedAgent'> & {
  assignedAgent: TaskAgentRef | null;
};

/** Parent chip text cap: `↑ ` + at most this many characters of the parent title (then `…`). */
const PARENT_CHIP_CHARS = 24;

/** `↑ <parent title>`, truncated to PARENT_CHIP_CHARS. */
const parentChipText = (title: string) =>
  `↑ ${title.length > PARENT_CHIP_CHARS ? `${title.slice(0, PARENT_CHIP_CHARS - 1)}…` : title}`;

/** `1 linked PR` / `3 linked PRs`. */
const prCountText = (n: number) => countLabel(n, 'linked PR');

/** The `+N` chip sits inside the card `<Link>`: expand in place without following it. */
function expand(e: { preventDefault(): void; stopPropagation(): void }, set: (v: boolean) => void) {
  e.preventDefault();
  e.stopPropagation();
  set(true);
}

/** At most this many Alert chips per row (design "at most two per card"); the rest go into a `+N` Meta chip. */
export const ALERT_CHIPS_SHOWN = 2;

/** One applicable Alert chip: `name` is what the `+N` overflow tip calls it. */
interface AlertChip {
  name: string;
  node: ReactNode;
}

/**
 * The chip row of a task card / list row (spec 3.1), in the five-family order of `packages/web/CLAUDE.md` "Badges: five
 * families" (most urgent left, so Meta falls off first when the row truncates):
 *
 * 1. **Alert**: `needs input` (open questions), `3d overdue` (DueChip `only="alert"`), `orphaned`, `parked 42m, overdue` (a
 *    parked agent past its deadline), `agent idle` (only with `idleHint`: an in-progress task whose assignee is idle, not live and not yet stale). At most
 *    ALERT_CHIPS_SHOWN; the rest collapse into a neutral `+N` chip right after them whose tip names the hidden ones
 *    (`Also: orphaned`).
 * 2. **Priority**: `P0` / `P1` / `P3` square (none for `p2`).
 * 3. **State**: the caller's `state` node first (e.g. the sprint row's StatusBadge), then `parked 42m` (a
 *    parked agent within its deadline), the PR rollup (`open` / `draft` /
 *    `merged` / `closed` with the CI dot, see PrRollupChip), the latest gate check (GateChip: `gates ok` / `gates N failed`
 *    / `gates stale` / `gates skipped`; stale against `ProjectGatesContext`) and the second-model review
 *    (ReviewVerdictChip). Gate and review results are State chips (tint, 600, dot = the result), not Data rings.
 * 4. **Data**: `est S · 2h12` (estimate · actual time, amber when overrun; only with an estimate), the subtask model
 *    mix (ModelMixChip: a meter + count per model used by the subtasks; not for done tasks), the due date while
 *    not overdue (`Due today` amber while due soon, `Due Oct 20` ring), `2/3` acceptance-criteria progress (only with
 *    criteria), `auto-resumed n` (not done, after an orphan auto-resume), `waiting on N: ...`, `#142` (the linked GitHub issue), a pull-request icon with the number of linked PRs,
 *    a notes icon (`hasNotes`), `DoD checked` / `DoD c/t` (done tasks).
 * 5. **Meta**: `Epic d/t` (a task with child tasks, CONTRACT "Parent tasks (epics)"), `↑ <parent title>` (a child task
 *    whose parent is in `taskIndex`), the milestone (flag), labels (at most LABEL_CHIPS_SHOWN, then `+N`), custom field
 *    values (`FieldDefsContext`; at most FIELD_CHIPS_SHOWN, then `+N`), `started early`, `open subtasks`, `no handoff` (done without a handoff summary), `archived`.
 *
 * Renders the chips only (the caller wraps them); nothing when no chip applies.
 */
export function TaskChips({
  task,
  taskIndex,
  idleHint = false,
  fieldSurface = 'card',
  narrow = false,
  state,
}: {
  task: ChipTask;
  taskIndex?: ReadonlyMap<string, TaskRef>;
  /** Flag an in-progress task whose assignee is idle (not live, not yet stale) with an "agent idle" chip. */
  idleHint?: boolean;
  /** Which custom fields to show: those flagged `onCard` (default) or `inList` (List rows). */
  fieldSurface?: FieldSurface;
  /**
   * Narrow (mobile) card: the estimate drops its `est ` prefix, and the milestone, the parent and the labels fold into
   * one Meta `+N` chip whose tip lists them.
   */
  narrow?: boolean;
  /** A State-family chip from the caller (e.g. the task's StatusBadge), rendered first in the State slot after Priority. */
  state?: ReactNode;
}) {
  const now = useTick();
  const [expanded, setExpanded] = useState(false);
  const { subtaskCounts: c, assignedAgent: agent } = task;
  const openSubtasks = c.total - c.done;
  const waiting = !task.isReady && task.status !== 'done' ? waitingOn(task, taskIndex) : null;
  const refChip = externalRefChip(task.externalRef);
  const milestoneNames = useContext(MilestoneNamesContext);
  const fieldDefs = useContext(FieldDefsContext);
  const projectGates = useContext(ProjectGatesContext);
  const fieldItems = fieldsFor(task, fieldDefs, fieldSurface);
  const milestoneName = task.milestoneId ? milestoneNames.get(task.milestoneId) : undefined;
  const children = task.childCounts;
  const parent = task.parentId ? taskIndex?.get(task.parentId) : undefined;

  const alerts: AlertChip[] = [];
  if (task.openQuestions > 0)
    alerts.push({ name: 'needs input', node: <NeedsInputBadge count={task.openQuestions} /> });
  if (isOverdue(task, localToday(now))) alerts.push({ name: 'overdue', node: <DueChip task={task} only="alert" /> });
  if (task.orphaned) alerts.push({ name: 'orphaned', node: <OrphanedPill task={task} /> });
  if (task.status !== 'done' && task.overlaps?.length) {
    alerts.push({
      name: 'file overlap',
      node: <OverlapChipList projectId={task.projectId} overlaps={task.overlaps.slice(0, 1)} link={false} />,
    });
  }
  if (idleHint && task.status === 'in_progress' && agent && agentState(agent, now) === 'idle') {
    alerts.push({ name: 'agent idle', node: <AgentIdleBadge agent={agent} now={now} /> });
  }
  // The server removes a park when the task ends; the status check covers the optimistic "done" before the refetch.
  const parks = task.status === 'done' ? [] : (task.parked ?? []);
  const parkLate = parks.some((p) => isParkOverdue(p, now));
  if (parkLate) alerts.push({ name: 'wait overdue', node: <ParkedChip parks={parks} now={now} /> });
  // Narrow card: what folds into the `+N` Meta chip (one entry per parent / milestone / label).
  const folded: string[] = [];
  if (parent) folded.push(`Parent: ${parent.title}`);
  if (milestoneName) folded.push(`Milestone: ${milestoneName}`);
  for (const l of task.labels) folded.push(`Label: ${l.name}`);
  const hiddenAlerts = alerts.slice(ALERT_CHIPS_SHOWN);

  return (
    <>
      {/* Alert */}
      {alerts.slice(0, ALERT_CHIPS_SHOWN).map((a) => (
        <Fragment key={a.name}>{a.node}</Fragment>
      ))}
      {hiddenAlerts.length > 0 && (
        <Badge
          tone="neutral"
          aria-label={countLabel(hiddenAlerts.length, 'more alert')}
          tip={`Also: ${hiddenAlerts.map((a) => a.name).join(', ')}`}
        >
          +{hiddenAlerts.length}
        </Badge>
      )}
      {/* Priority */}
      <PriorityBadge priority={task.priority} />
      {/* State */}
      {state}
      {!parkLate && <ParkedChip parks={parks} now={now} />}
      {task.prCount > 0 && <PrRollupChip state={task.prState} checks={task.prChecks} />}
      <GateChip check={task.gateCheck} gates={projectGates} />
      <ReviewVerdictChip check={task.gateCheck} />
      {/* Data */}
      <EstimateChip estimate={task.estimate} actualMinutes={task.actualMinutes} short={narrow} />
      <ModelMixChip models={task.subtaskModels} status={task.status} />
      <DueChip task={task} only="data" />
      <CriteriaChip counts={task.criteriaCounts} status={task.status} />
      {task.status !== 'done' && !!task.autoResumeAttempts && (
        <AutoResumeChip state={{ attempt: task.autoResumeAttempts, maxAttempts: 0, gaveUp: false }} />
      )}
      {waiting && (
        <Badge tone="neutral" mono ring className="min-w-0 max-w-[min(100%,16rem)] overflow-hidden" tip={waiting.title}>
          <span className="min-w-0 truncate">{waiting.text}</span>
        </Badge>
      )}
      {refChip && (
        <Badge tone="neutral" mono ring tip={`Linked to GitHub issue ${externalRefLabel(task.externalRef)}`}>
          {refChip}
        </Badge>
      )}
      {task.prCount > 0 && (
        <Badge
          tone="neutral"
          mono
          ring
          className="gap-1"
          aria-label={prCountText(task.prCount)}
          tip={prCountText(task.prCount)}
        >
          <Icon name="git-pull-request" className="size-3" />
          {task.prCount}
        </Badge>
      )}
      {task.hasNotes && (
        <Badge tone="neutral" mono ring aria-label="Has notes" tip="Has notes">
          <Icon name="notes" className="size-3" />
        </Badge>
      )}
      {task.status === 'done' && <DodChip check={task.dodCheck} />}
      {/* Meta */}
      {children && children.total > 0 && (
        <Badge tone="neutral" className="tabular-nums" tip={epicProgressText(children)}>
          Epic {children.done}/{children.total}
        </Badge>
      )}
      {narrow && !expanded ? (
        folded.length > 0 && (
          <Badge
            tone="neutral"
            role="button"
            tabIndex={0}
            aria-expanded={false}
            aria-label={`${countLabel(folded.length, 'more detail')}, show`}
            className="cursor-pointer"
            tip={folded.join(' · ')}
            onClick={(e: MouseEvent) => expand(e, setExpanded)}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === 'Enter' || e.key === ' ') expand(e, setExpanded);
            }}
          >
            +{folded.length}
          </Badge>
        )
      ) : (
        <>
          {parent && (
            <Badge tone="neutral" className="max-w-[14rem] truncate" tip={`Parent task: ${parent.title}`}>
              {parentChipText(parent.title)}
            </Badge>
          )}
          {milestoneName && <MilestoneChip name={milestoneName} />}
          <LabelChips labels={task.labels} />
        </>
      )}
      <FieldChips items={fieldItems} />
      {waiting && task.status === 'in_progress' && (
        <Badge tone="amber" tip="Started before all of its dependencies were done">
          started early
        </Badge>
      )}
      {task.status === 'done' && openSubtasks > 0 && <Badge tone="amber">open subtasks</Badge>}
      {task.status === 'done' && !task.hasHandoff && (
        <Badge tone="amber" tip="Done without a handoff summary">
          no handoff
        </Badge>
      )}
      {task.archivedAt && (
        <Badge tone="neutral" tip={`Archived ${timeAgo(task.archivedAt, now)}`}>
          archived
        </Badge>
      )}
    </>
  );
}
