import type { Estimate } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { estimateChip } from '@/lib/tasks/estimate';

/**
 * `est S · 2h12` (estimate · actual time); nothing without an estimate. Data family (`mono ring`, weight 400): neutral is
 * transparent with the neutral ring, overrun (actual time past the estimate) is the amber tint + amber ring.
 */
export function EstimateChip({
  estimate,
  actualMinutes,
  short = false,
}: {
  estimate: Estimate | null;
  actualMinutes: number | null;
  /** Narrow card: drops the `est ` prefix (`S · 2h12`). */
  short?: boolean;
}) {
  // `== null`: list items of a server from before 0033_estimates (blue/green overlap) omit both fields.
  if (estimate == null) return null;
  const chip = estimateChip(estimate, actualMinutes ?? null);
  return (
    <Badge mono ring tone={chip.over ? 'amber' : 'neutral'} tip={chip.tip} aria-label={chip.tip}>
      {short ? chip.text.replace(/^est /, '') : chip.text}
    </Badge>
  );
}
