import type { TaskDetail } from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { DodChip } from '@/components/tasks/DodChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { Badge } from '@/components/ui/Badge';

/** State chips under the title: needs input, orphaned, dependency state, DoD, archived, missing handoff. */
export function TaskFlags({ task, now }: { task: TaskDetail; now: number }) {
  const openSubtasks = task.subtasks.filter((s) => s.status !== 'done').length;
  const done = task.status === 'done';
  const started = task.status === 'in_progress';
  const flags = [
    <OrphanedPill key="orphaned" task={task} />,
    <NeedsInputBadge key="needs-input" count={task.openQuestions} />,
    !task.isReady && !done ? (
      <Badge
        key="deps"
        tone={started ? 'amber' : 'neutral'}
        tip="Agents cannot start this task until every task it is blocked by is done; you can."
      >
        {started ? 'started early' : 'waiting on dependencies'}
      </Badge>
    ) : null,
    done && openSubtasks > 0 ? (
      <Badge key="open-subtasks" tone="amber">
        done with open subtasks
      </Badge>
    ) : null,
    done ? <DodChip key="dod" check={task.dodCheck} /> : null,
    task.archivedAt ? (
      <Badge key="archived" tip="Hidden from the task list and from agents; Unarchive (or reopening it) restores it">
        <span>
          Archived <RelativeTime iso={task.archivedAt} now={now} tooltip={false} />
        </span>
      </Badge>
    ) : null,
    done && !task.summary ? (
      <Badge key="no-handoff" tone="amber" tip="The task was finished without a handoff summary (changed / files / remaining)">
        no handoff
      </Badge>
    ) : null,
  ].filter(Boolean);
  if (flags.length === 0) return null;
  return <div className="flex flex-wrap items-center gap-2">{flags}</div>;
}
