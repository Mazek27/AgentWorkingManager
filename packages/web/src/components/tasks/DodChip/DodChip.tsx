import { dodSummary, type DodCheck } from '@awm/shared';
import { Chip } from '@/components/ui/Chip';

/**
 * Definition-of-Done chip of a done task. Amber `DoD c/t` when the check has unconfirmed items (never blocks the
 * task; the tooltip lists what is missing), green `DoD checked` when every item was confirmed. Renders nothing
 * without a check.
 */
export function DodChip({ check, className = '' }: { check: DodCheck | null; className?: string }) {
  const s = dodSummary(check);
  if (!s) return null;
  if (s.missing.length === 0) {
    return (
      <Chip tone="green" className={className} title={`Definition of done confirmed (${s.confirmed}/${s.total})`}>
        DoD checked
      </Chip>
    );
  }
  return (
    <Chip tone="amber" className={className} title={`Definition of done not confirmed: ${s.missing.join('; ')}`}>
      DoD {s.confirmed}/{s.total}
    </Chip>
  );
}
