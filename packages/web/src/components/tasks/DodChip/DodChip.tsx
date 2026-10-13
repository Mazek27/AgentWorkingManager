import { dodSummary, type DodCheck } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';

/**
 * Definition-of-Done chip of a done task. Data chip (`mono ring`): neutral `DoD c/t` when the check has unconfirmed items (never blocks the
 * task; the tooltip lists what is missing), green-tint `DoD checked` when every item was confirmed. Renders nothing
 * without a check.
 */
export function DodChip({ check, className }: { check: DodCheck | null; className?: string }) {
  const s = dodSummary(check);
  if (!s) return null;
  if (s.missing.length === 0) {
    return (
      <Badge tone="green" mono className={className} tip={`Definition of done confirmed (${s.confirmed}/${s.total})`}>
        DoD checked
      </Badge>
    );
  }
  return (
    <Badge tone="neutral" mono ring className={className} tip={`Definition of done not confirmed: ${s.missing.join('; ')}`}>
      DoD {s.confirmed}/{s.total}
    </Badge>
  );
}
