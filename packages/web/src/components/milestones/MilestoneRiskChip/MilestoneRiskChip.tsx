import type { MilestoneRisk, MilestoneWithCounts } from '@awm/shared';
import { useMilestoneForecast } from '@/api/queries';
import { Badge } from '@/components/ui/Badge';
import { forecastSummary, riskDot, riskLabel, riskTone, showsRisk } from '@/lib/projects/forecast';

/** The risk chip itself, hook-free (MilestonesAtRisk already has the risk): State family, `?` at 60% opacity. */
export function MilestoneRiskBadge({ risk, uncertain, tip }: { risk: MilestoneRisk; uncertain: boolean; tip?: string }) {
  return (
    <Badge tone={riskTone(risk)} semantic dot={riskDot(risk)} tip={tip} data-risk={risk}>
      {riskLabel(risk)}
      {uncertain && <span className="opacity-60"> ?</span>}
    </Badge>
  );
}

/**
 * Risk chip next to a milestone's name: "On track" / "At risk" / "Late" (+ "?" when the forecast rests on < 3 days
 * of data); the tooltip has the ETA against the due date. Only milestones with a due date and open work get one.
 */
export function MilestoneRiskChip({ projectId, milestone }: { projectId: string; milestone: MilestoneWithCounts }) {
  const wanted = milestone.dueDate !== null && milestone.taskCounts.done < milestone.taskCounts.total;
  const { data } = useMilestoneForecast(projectId, milestone.id, wanted);
  if (!wanted || !data || !showsRisk(data)) return null;
  return <MilestoneRiskBadge risk={data.risk} uncertain={data.uncertain} tip={forecastSummary(data)} />;
}
