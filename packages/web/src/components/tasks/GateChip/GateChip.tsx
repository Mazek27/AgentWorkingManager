import { gateSummary, type GateCheck } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';

/** `gate: detail` of each failed result, joined by `; ` (the tooltip of a red chip). */
export function failedGateText(check: Pick<GateCheck, 'results'>): string {
  return check.results
    .filter((r) => r.status === 'fail')
    .map((r) => `${r.gate}: ${r.detail}`)
    .join('; ');
}

/**
 * Chip of the task's latest gate check (CONTRACT "Gates"): green `gates ok`, red `gates N failed` (the tooltip lists
 * the failed gates with their details), neutral `gates skipped` when every gate was skipped. Nothing without a check.
 */
export function GateChip({ check, className }: { check: GateCheck | null | undefined; className?: string }) {
  const s = gateSummary(check);
  if (!check || !s) return null;
  // A stub check (no results) only carries a second-model review: ReviewVerdictChip shows that.
  if (check.results.length === 0) return null;
  const sha7 = check.sha.slice(0, 7);
  if (s.failed > 0) {
    return (
      <Badge tone="red" className={className} tip={`Gates failed at ${sha7}: ${failedGateText(check)}`}>
        gates {s.failed} failed
      </Badge>
    );
  }
  if (s.passed === 0) {
    return (
      <Badge tone="neutral" className={className} tip={`Gates skipped at ${sha7}`}>
        gates skipped
      </Badge>
    );
  }
  return (
    <Badge tone="green" className={className} tip={`Gates passed at ${sha7} vs ${check.base}`}>
      gates ok
    </Badge>
  );
}
