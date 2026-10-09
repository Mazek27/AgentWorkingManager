import { useState } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { useMilestoneForecast } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { BurnDownChart } from '@/components/milestones/BurnDownChart';
import { forecastSummary, riskLabel, riskTone, showsRisk } from '@/lib/forecast';

/**
 * Risk chip next to a milestone's name: "On track" / "At risk" / "Late" (+ "?" when the forecast rests on < 3 days
 * of data); the tooltip has the ETA against the due date. Only milestones with a due date and open work get one.
 */
export function MilestoneRiskChip({ projectId, milestone }: { projectId: string; milestone: MilestoneWithCounts }) {
  const wanted = milestone.dueDate !== null && milestone.taskCounts.done < milestone.taskCounts.total;
  const { data } = useMilestoneForecast(projectId, milestone.id, wanted);
  if (!wanted || !data || !showsRisk(data)) return null;
  return (
    <Badge tone={riskTone(data.risk)} semantic tip={forecastSummary(data)} data-risk={data.risk}>
      {riskLabel(data.risk)}
      {data.uncertain ? ' ?' : ''}
    </Badge>
  );
}

/** Expand toggle ("Burn-down") of a milestone row; the chart mounts, and so fetches, only while it is open. */
export function MilestoneBurnDown({
  projectId,
  milestone,
  defaultOpen = false,
}: {
  projectId: string;
  milestone: MilestoneWithCounts;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = `milestone-burndown-${milestone.id}`;
  return (
    <div className="px-3.5 pb-2.5">
      <Button variant="link" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} Burn-down
      </Button>
      {open && <BurnDownPanel id={panelId} projectId={projectId} milestoneId={milestone.id} />}
    </div>
  );
}

function BurnDownPanel({ id, projectId, milestoneId }: { id: string; projectId: string; milestoneId: string }) {
  const { data, isPending, error } = useMilestoneForecast(projectId, milestoneId, true);
  return (
    <div id={id} className="mt-1.5">
      {isPending && <Loading />}
      <MutationError error={error} />
      {data && <BurnDownChart forecast={data} />}
    </div>
  );
}
