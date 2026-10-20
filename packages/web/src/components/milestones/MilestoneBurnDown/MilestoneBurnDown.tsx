import type { MilestoneWithCounts } from '@awm/shared';
import { useState } from 'react';
import { useMilestoneForecast } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { BurnDownChart } from '@/components/milestones/BurnDownChart';
import { Button } from '@/components/ui/Button';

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
