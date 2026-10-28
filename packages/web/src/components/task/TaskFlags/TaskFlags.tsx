import type { TaskDetail } from '@/api/queries/taskDetail';
import { ArchiveIcon, ArrowIcon, WarningIcon } from '@/components/common/BadgeIcons';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { OverlapChips } from '@/components/task/OverlapChips';
import { DodChip } from '@/components/tasks/DodChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { Badge } from '@/components/ui/Badge';

/**
 * Chips under the task title, in the chip-row family order (`packages/web/CLAUDE.md` "Badges: five families"):
 * State (status), Alert (`needs input`, `orphaned`, `no handoff`, `N open subtasks`, `started early · blocked by N`), Data (`waiting on N`, DoD), Meta (`Archived <age>`).
 */
export function TaskFlags({ task, now }: { task: TaskDetail; now: number }) {
  const openSubtasks = task.subtasks.filter((s) => s.status !== 'done').length;
  const done = task.status === 'done';
  const started = task.status === 'in_progress';
  const depsTip = 'Agents cannot start this task until every task it is blocked by is done; you can.';
  // `blockedByTasks` may be missing on an old server (blue/green overlap).
  const blockers = (task.blockedByTasks ?? []).filter((t) => t.status !== 'done').length;
  const waiting = !task.isReady && !done;
  const flags = [
    <StatusBadge key="status" status={task.status} />,
    // Alert
    <NeedsInputBadge key="needs-input" count={task.openQuestions} />,
    <OrphanedPill key="orphaned" task={task} />,
    <OverlapChips
      key="overlaps"
      taskId={task.id}
      projectId={task.projectId}
      includeDeleted={task.deletedAt !== null}
    />,
    done && !task.summary ? (
      <Badge
        key="no-handoff"
        tone="amber"
        semantic
        icon={<WarningIcon />}
        tip="The task was finished without a handoff summary (changed / files / remaining)"
      >
        no handoff
      </Badge>
    ) : null,
    done && openSubtasks > 0 ? (
      <Badge
        key="open-subtasks"
        tone="amber"
        semantic
        icon={<WarningIcon />}
        tip="The task is done but some of its subtasks are not"
      >
        {openSubtasks} open {openSubtasks === 1 ? 'subtask' : 'subtasks'}
      </Badge>
    ) : null,
    waiting && started ? (
      <Badge key="deps" tone="amber" semantic icon={<ArrowIcon />} tip={depsTip}>
        started early{blockers > 0 ? ` · blocked by ${blockers}` : ''}
      </Badge>
    ) : null,
    // Data
    waiting && !started ? (
      <Badge key="deps" tone="neutral" mono ring tip={depsTip}>
        {blockers > 0 ? `waiting on ${blockers}` : 'waiting on dependencies'}
      </Badge>
    ) : null,
    done ? <DodChip key="dod" check={task.dodCheck} /> : null,
    // Meta
    task.archivedAt ? (
      <Badge
        key="archived"
        tone="neutral"
        icon={<ArchiveIcon />}
        tip="Hidden from the task list and from agents; Unarchive (or reopening it) restores it"
      >
        <span>
          Archived <RelativeTime iso={task.archivedAt} now={now} tooltip={false} />
        </span>
      </Badge>
    ) : null,
  ].filter(Boolean);
  if (flags.length === 0) return null;
  return <div className="flex flex-wrap items-center gap-2">{flags}</div>;
}
