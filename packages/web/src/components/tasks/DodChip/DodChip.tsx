import { type DodCheck, dodSummary } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';

/**
 * Definition-of-Done chip of a done task. Data chip (`mono ring`): amber `DoD c/t` when the check has unconfirmed
 * items (never blocks the task; the tooltip lists what is missing), neutral ring `DoD checked` when every item was
 * confirmed (the canvas Data chip `DoD 4/5`: amber only when a value needs attention). Renders nothing without a check.
 */
export function DodChip({ check, className }: { check: DodCheck | null; className?: string }) {
  const s = dodSummary(check);
  if (!s) return null;
  if (s.missing.length === 0) {
    return (
      <Badge
        tone="neutral"
        mono
        ring
        className={className}
        tip={`Definition of done confirmed (${s.confirmed}/${s.total})`}
      >
        DoD checked
      </Badge>
    );
  }
  return (
    <Badge
      tone="amber"
      mono
      ring
      className={className}
      tip={`Definition of done not confirmed: ${s.missing.join('; ')}`}
    >
      DoD {s.confirmed}/{s.total}
    </Badge>
  );
}
