import type { SprintWithStats } from '@awm/shared';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { daysLeftLabel, formatHours, sprintProgress } from '@/lib/sprints/sprints';

export interface SprintProgressChipProps {
  sprint: SprintWithStats;
  /** The viewer's local day, `YYYY-MM-DD` (`todayLocal()`). */
  today: string;
}

/** Compact progress of the sprint a Board filter names: `done/total · Xh/Yh · N days left` (full numbers in the tooltip). */
export function SprintProgressChip({ sprint, today }: SprintProgressChipProps) {
  const { stats } = sprint;
  const { countPercent, minutesPercent } = sprintProgress(stats);
  const left = sprint.state === 'completed' ? 'completed' : daysLeftLabel(sprint.endDate, today);
  const detail =
    `${sprint.name}: ${countLabel(stats.done, 'task')} done of ${stats.total} (${countPercent}%), ` +
    `${formatHours(stats.doneMinutes)} of ${formatHours(stats.estimatedMinutes)} estimated` +
    `${minutesPercent !== null ? ` (${minutesPercent}%)` : ''}` +
    `${stats.unestimated > 0 ? `, ${stats.unestimated} unestimated` : ''}, ${left}.`;
  return (
    <Tip content={detail}>
      <span
        tabIndex={0}
        aria-label={detail}
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-ctl border border-line-input bg-surface px-2.5 py-[7px] text-xs font-medium text-fg"
      >
        <span>
          {stats.done}/{stats.total}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {formatHours(stats.doneMinutes)}/{formatHours(stats.estimatedMinutes)}
        </span>
        <span aria-hidden="true">·</span>
        <span>{left}</span>
      </span>
    </Tip>
  );
}
