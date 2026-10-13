import type { MilestoneWithCounts } from '@awm/shared';
import { useMilestoneForecast } from '@/api/queries';
import { Badge } from '@/components/ui/Badge';
import { forecastSummary, riskDot, riskLabel, riskTone, showsRisk } from '@/lib/projects/forecast';

/**
 * Risk chip next to a milestone's name: "On track" / "At risk" / "Late" (+ "?" when the forecast rests on < 3 days
 * of data); the tooltip has the ETA against the due date. Only milestones with a due date and open work get one.
 */
export function MilestoneRiskChip({ projectId, milestone }: { projectId: string; milestone: MilestoneWithCounts }) {
  const wanted = milestone.dueDate !== null && milestone.taskCounts.done < milestone.taskCounts.total;
  const { data } = useMilestoneForecast(projectId, milestone.id, wanted);
  if (!wanted || !data || !showsRisk(data)) return null;
  return (
    <Badge tone={riskTone(data.risk)} semantic dot={riskDot(data.risk)} tip={forecastSummary(data)} data-risk={data.risk}>
      {riskLabel(data.risk)}
      {data.uncertain ? ' ?' : ''}
    </Badge>
  );
}
