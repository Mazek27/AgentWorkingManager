import type { MilestoneWithCounts } from '@awm/shared';
import { useMilestoneForecast } from '@/api/queries';
import { Badge } from '@/components/ui/Badge';
import { localToday, shortDate } from '@/lib/tasks/dueDate';

/**
 * Caption under a milestone's progress bar: `31 of 50 done · ETA Oct 24 · due 2026-10-30` plus the Data chips `8 open` (ring) and
 * `3 blocked` (amber ring, only when > 0). A milestone without a due date has no forecast: the ETA is replaced by the
 * muted text `no forecast` (no risk chip either, see MilestoneRiskChip).
 */
export function MilestoneCaption({ projectId, milestone }: { projectId: string; milestone: MilestoneWithCounts }) {
  const { total, done, blocked } = milestone.taskCounts;
  const open = total - done;
  const hasForecast = milestone.dueDate !== null;
  const { data } = useMilestoneForecast(projectId, milestone.id, hasForecast && open > 0);
  if (total === 0) return <span className="text-xs text-muted">no tasks</span>;
  const eta = hasForecast && open > 0 && data?.etaDate ? ` · ETA ${shortDate(data.etaDate, localToday())}` : '';
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <span>
        {done} of {total} done{eta}
        {milestone.dueDate ? ` · due ${milestone.dueDate}` : ''}
      </span>
      {!hasForecast && <span>no forecast</span>}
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
    </span>
  );
}
