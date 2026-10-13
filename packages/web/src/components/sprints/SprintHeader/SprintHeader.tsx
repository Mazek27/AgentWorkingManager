import type { SprintWithStats } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { Tip } from '@/components/ui/Tooltip';
import { SectionCard } from '@/components/common/SectionCard';
import { countLabel } from '@/lib/format';
import { daysLeftLabel, formatHours, formatSprintRange, sprintProgress } from '@/lib/sprints/sprints';

export interface SprintHeaderProps {
  sprint: SprintWithStats;
  /** The viewer's local day, `YYYY-MM-DD` (`todayLocal()`). */
  today: string;
  onComplete: () => void;
  onEdit: () => void;
}

/** The active sprint: name, goal, date range, days left, progress (tasks done, hours estimated) and Complete / Edit. */
export function SprintHeader({ sprint, today, onComplete, onEdit }: SprintHeaderProps) {
  const { stats } = sprint;
  const { minutesPercent } = sprintProgress(stats);
  return (
    <SectionCard
      headingId="h-active-sprint"
      title={sprint.name}
      action={
        <div className="flex flex-wrap gap-2">
          <Button onClick={onEdit}>Edit</Button>
          <Button variant="primary" onClick={onComplete}>
            Complete sprint
          </Button>
        </div>
      }
    >
      {sprint.goal && <p className="text-sm text-fg-body">{sprint.goal}</p>}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
        <span>{formatSprintRange(sprint.startDate, sprint.endDate)}</span>
        <span className="font-medium text-fg">{daysLeftLabel(sprint.endDate, today)}</span>
      </p>
      {stats.total === 0 ? (
        <p className="text-sm text-muted">No tasks in this sprint yet. Plan some in the Planning view.</p>
      ) : (
        <div className="flex flex-col gap-1">
          <ProgressBar className="w-full max-w-[420px]" counts={{ todo: stats.open, done: stats.done, total: stats.total }} />
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            <span>
              {countLabel(stats.done, 'task')} done of {stats.total}
            </span>
            <span>
              {formatHours(stats.doneMinutes)} / {formatHours(stats.estimatedMinutes)} estimated
              {minutesPercent !== null ? ` (${minutesPercent}%)` : ''}
            </span>
            {stats.unestimated > 0 && (
              <Tip content="Tasks without an estimate count in the task numbers but not in the hours.">
                <span tabIndex={0} className="cursor-default underline decoration-dotted underline-offset-2">
                  {stats.unestimated} unestimated
                </span>
              </Tip>
            )}
          </p>
        </div>
      )}
    </SectionCard>
  );
}
