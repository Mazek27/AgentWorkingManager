import type { ReactNode } from 'react';
import type { MilestoneForecast, MilestoneWithCounts } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { localToday, shortDate } from '@/lib/tasks/dueDate';

/**
 * Caption under a milestone's status bar: `31 of 50 done · ETA Oct 24` (+ ` · N days of data` while the forecast is
 * uncertain), the Data chips `8 open` (ring) and `3 blocked` (amber ring, only when > 0), then the `action` slot (the
 * Show / Hide tasks toggle). The forecast comes from the row; a milestone without a due date has none: the ETA is
 * replaced by the muted text `no forecast`. The due date itself is shown next to the name.
 */
export function MilestoneCaption({
  milestone,
  forecast,
  action,
}: {
  milestone: MilestoneWithCounts;
  forecast?: MilestoneForecast;
  action?: ReactNode;
}) {
  const { total, done, blocked } = milestone.taskCounts;
  const open = total - done;
  const hasForecast = milestone.dueDate !== null;
  if (total === 0) return <span className="text-xs text-muted">no tasks</span>;
  const live = hasForecast && open > 0 && forecast;
  const eta = live && forecast.etaDate ? ` · ETA ${shortDate(forecast.etaDate, localToday())}` : '';
  const days = live && forecast.uncertain ? ` · ${forecast.points.length} days of data` : '';
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <span>
        {done} of {total} done{eta}
        {days}
      </span>
      {!hasForecast && <span>no forecast</span>}
      <span className="flex-1" />
      {open > 0 && (
        <Badge tone="neutral" mono ring>
          {open} open
        </Badge>
      )}
      {blocked > 0 && (
        <Badge tone="amber" mono ring>
          {blocked} blocked
        </Badge>
      )}
      {action}
    </span>
  );
}
