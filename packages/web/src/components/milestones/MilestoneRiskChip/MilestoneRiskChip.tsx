import type { MilestoneForecast, MilestoneRisk, MilestoneWithCounts } from '@awm/shared';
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
 * of data); the tooltip has the ETA against the due date. Only milestones with a due date and open work get one; the
 * row fetches the forecast and passes it in.
 */
export function MilestoneRiskChip({ milestone, forecast }: { milestone: MilestoneWithCounts; forecast?: MilestoneForecast }) {
  const wanted = milestone.dueDate !== null && milestone.taskCounts.done < milestone.taskCounts.total;
  if (!wanted || !forecast || !showsRisk(forecast)) return null;
  return <MilestoneRiskBadge risk={forecast.risk} uncertain={forecast.uncertain} tip={forecastSummary(forecast)} />;
}
