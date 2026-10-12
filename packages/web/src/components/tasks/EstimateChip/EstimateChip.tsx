import type { Estimate } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { estimateChip } from '@/lib/tasks/estimate';

/** `est S · 2h12` (estimate · actual time), amber when the actual time overran the estimate; nothing without an estimate. */
export function EstimateChip({ estimate, actualMinutes }: { estimate: Estimate | null; actualMinutes: number | null }) {
  // `== null`: list items of a server from before 0033_estimates (blue/green overlap) omit both fields.
  if (estimate == null) return null;
  const chip = estimateChip(estimate, actualMinutes ?? null);
  return (
    <Badge mono tone={chip.over ? 'amber' : 'neutral'} tip={chip.tip} aria-label={chip.tip}>
      {chip.text}
    </Badge>
  );
}
