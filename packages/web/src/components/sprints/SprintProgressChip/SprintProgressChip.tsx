import type { SprintWithStats } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { daysLeftLabel, formatHours, isSprintBehind, sprintProgress } from '@/lib/sprints/sprints';

export interface SprintProgressChipProps {
  sprint: SprintWithStats;
  /** The viewer's local day, `YYYY-MM-DD` (`todayLocal()`). */
  today: string;
}

/**
 * Compact progress of the sprint a Board filter names: `done/total · Xh/Yh · N days left` (full numbers in the tooltip),
 * mono numbers. A control-shaped pill (same box as the `Select` button next to it) in the neutral Data ring; amber
 * (tint + amber ring) while the sprint is behind (`isSprintBehind`). A completed sprint is plain muted text,
 * `31/31 · completed`. `tabIndex` only lets keyboard users reach the tooltip.
 */
export function SprintProgressChip({ sprint, today }: SprintProgressChipProps) {
  const { stats } = sprint;
  const { countPercent, minutesPercent } = sprintProgress(stats);
  const completed = sprint.state === 'completed';
  const left = completed ? 'completed' : daysLeftLabel(sprint.endDate, today);
  const detail =
    `${sprint.name}: ${countLabel(stats.done, 'task')} done of ${stats.total} (${countPercent}%), ` +
    `${formatHours(stats.doneMinutes)} of ${formatHours(stats.estimatedMinutes)} estimated` +
    `${minutesPercent !== null ? ` (${minutesPercent}%)` : ''}` +
    `${stats.unestimated > 0 ? `, ${stats.unestimated} unestimated` : ''}, ${left}.`;
  const counts = (
    <span className="font-mono">
      {stats.done}/{stats.total}
    </span>
  );
  if (completed) {
    return (
      <Tip content={detail}>
        <span
          tabIndex={0}
          aria-label={detail}
          className="inline-flex items-center gap-1.5 text-[13px] leading-[19px] text-muted"
        >
          {counts}
          <span aria-hidden="true">·</span>
          <span>completed</span>
        </span>
      </Tip>
    );
  }
  const behind = isSprintBehind(sprint, today);
  return (
    <Badge
      tone={behind ? 'amber' : 'neutral'}
      ring
      tip={detail}
      tabIndex={0}
      aria-label={detail}
      data-behind={behind ? 'true' : undefined}
      className="gap-1.5 px-3 py-[7px] text-[13px] leading-[19px]"
    >
      {counts}
      <span aria-hidden="true">·</span>
      <span className="font-mono">
        {formatHours(stats.doneMinutes)}/{formatHours(stats.estimatedMinutes)}
      </span>
      <span aria-hidden="true">·</span>
      <span>{left}</span>
    </Badge>
  );
}
