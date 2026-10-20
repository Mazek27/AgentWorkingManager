import type { TimeTravelBoard as Board, Status, TimeTravelTask } from '@awm/shared';
import { Link } from 'react-router';
import { CheckIcon, DashedCircleIcon, WarningIcon } from '@/components/common/BadgeIcons';
import { LabelChips } from '@/components/labels/LabelChips';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { PriorityStripe } from '@/components/tasks/PriorityStripe';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { countLabel } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';
import { STATUS_STYLE } from '@/lib/tasks/status';
import { fieldsText, timeTravelColumns, timeTravelStatusLabel } from '@/lib/tasks/timeTravel';
import { cn } from '@/lib/utils';

/** `2/3 subtasks done` from per-status counts; null without subtasks. */
function subtaskText(counts: Record<string, number>): string | null {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  return `${counts.done ?? 0}/${countLabel(total, 'subtask')} done`;
}

/**
 * One read-only card: priority stripe, title (link to the task as it is now), the priority and label chips of the
 * moment (like a board card), what differs from now (Alert chips: `changed` amber, `removed since` red), what the log
 * cannot tell (Meta chips: `unknown`, `archived`, deleted labels).
 */
function TimeTravelCard({ projectId, task }: { projectId: string; task: TimeTravelTask }) {
  const subs = subtaskText(task.subtaskCounts);
  return (
    <Card
      radius="board"
      data-task-id={task.id}
      data-change={task.change ?? 'same'}
      className={cn(
        'relative p-3',
        task.change === 'removed' && 'border-red-button/60',
        task.change === 'changed' && 'border-amber-bar/60',
      )}
    >
      <PriorityStripe priority={task.priority} />
      <div className="flex flex-col gap-1.5">
        <Link to={taskPath(projectId, task.id)} className="text-sm font-medium text-fg hover:underline">
          {task.title}
        </Link>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
          {task.change === 'removed' && (
            <Badge tone="red" semantic icon={<DashedCircleIcon />} tip="In the trash now; a restore brings it back">
              removed since
            </Badge>
          )}
          {task.change === 'changed' && (
            <Badge
              tone="amber"
              semantic
              icon={<WarningIcon />}
              tip={`Different now: ${fieldsText(task.changedFields)}`}
            >
              changed: {fieldsText(task.changedFields)}
            </Badge>
          )}
          <PriorityBadge priority={task.priority} />
          <LabelChips labels={task.labels} />
          {task.deletedLabels > 0 && (
            <Badge tip="Labels the task had then that were deleted since; a restore cannot put them back">
              {countLabel(task.deletedLabels, 'deleted label')}
            </Badge>
          )}
          {task.archived && <Badge>archived</Badge>}
          {task.unknown.length > 0 && (
            <Badge tip="The activity log has no earlier value for these fields; shown as they are now">
              unknown: {fieldsText(task.unknown)}
            </Badge>
          )}
          {subs && <span>{subs}</span>}
        </div>
      </div>
    </Card>
  );
}

/**
 * The board at a past moment, read only (CONTRACT "Time travel"): one column per status (unknown statuses get their
 * own), cards marked `changed` / `removed since` against now, then the tasks added since (a restore moves them to
 * the trash).
 */
export function TimeTravelBoard({ projectId, board }: { projectId: string; board: Board }) {
  const columns = timeTravelColumns(board.tasks);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {columns.map((col) => (
          <section
            key={col.status}
            aria-label={`${col.label} (${col.tasks.length})`}
            data-column={col.status}
            className="flex min-w-0 flex-col gap-2"
          >
            <header className="flex items-center justify-between gap-2 px-1 pb-1">
              <span className="flex items-center gap-2 text-sm font-semibold">
                <Dot tone={col.status in STATUS_STYLE ? STATUS_STYLE[col.status as Status].dot : 'neutral'} square />
                {col.label}
              </span>
              <span className="text-[13px] text-muted tabular-nums">{col.tasks.length}</span>
            </header>
            {col.tasks.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted">No tasks</p>
            ) : (
              col.tasks.map((t) => <TimeTravelCard key={t.id} projectId={projectId} task={t} />)
            )}
          </section>
        ))}
      </div>
      {board.added.length > 0 && (
        <section aria-label={`Added since (${board.added.length})`} className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">Added since ({board.added.length})</h3>
          <ul className="flex flex-col gap-1 text-sm">
            {board.added.map((t) => (
              <li key={t.id} data-task-id={t.id} className="flex items-center gap-2">
                <Badge tone="green" semantic icon={<CheckIcon />}>
                  added
                </Badge>
                <Link to={taskPath(projectId, t.id)} className="hover:underline">
                  {t.title}
                </Link>
                <span className="text-xs text-muted">{timeTravelStatusLabel(t.status)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
