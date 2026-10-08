import type { TaskDetail } from '@awm/shared';
import { DodChip } from '@/components/tasks/DodChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { Chip } from '@/components/ui/Chip';
import { timeAgo } from '@/lib/format';

/** State chips under the title: needs input, orphaned, dependency state, DoD, archived, missing handoff. */
export function TaskFlags({ task, now }: { task: TaskDetail; now: number }) {
  const openSubtasks = task.subtasks.filter((s) => s.status !== 'done').length;
  const done = task.status === 'done';
  const flags = [
    <OrphanedPill key="orphaned" task={task} />,
    <NeedsInputBadge key="needs-input" count={task.openQuestions} />,
    !task.isReady && !done ? (
      <Chip
        key="deps"
        tone={task.status === 'in_progress' ? 'amber' : 'neutral'}
        title="Agents cannot start this task until every task it is blocked by is done; you can."
      >
        {task.status === 'in_progress' ? 'started early' : 'waiting on dependencies'}
      </Chip>
    ) : null,
    done && openSubtasks > 0 ? (
      <Chip key="open-subtasks" tone="amber">
        done with open subtasks
      </Chip>
    ) : null,
    done ? <DodChip key="dod" check={task.dodCheck} /> : null,
    task.archivedAt ? (
      <Chip key="archived" title="Hidden from the task list and from agents; Unarchive (or reopening it) restores it">
        Archived {timeAgo(task.archivedAt, now)}
      </Chip>
    ) : null,
    done && !task.summary ? (
      <Chip key="no-handoff" tone="amber" title="The task was finished without a handoff summary (changed / files / remaining)">
        no handoff
      </Chip>
    ) : null,
  ].filter(Boolean);
  if (flags.length === 0) return null;
  return <div className="flex flex-wrap items-center gap-2">{flags}</div>;
}
