import { gateSummary, staleCommandGates, type GateCheck, type ProjectGates } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';

/** `gate: detail` of each failed result, joined by `; ` (the tooltip of a red chip). */
export function failedGateText(check: Pick<GateCheck, 'results'>): string {
  return check.results
    .filter((r) => r.status === 'fail')
    .map((r) => `${r.gate}: ${r.detail}`)
    .join('; ');
}

/** The project gate commands a check is compared with (`Project.gates`); absent = staleness not judged. */
export type GateCommandsSource = Pick<ProjectGates, 'buildCommand' | 'testCommand'> | null | undefined;

/** `build command` / `build and test commands`: the stale command gates of `staleCommandGates`, for a sentence. */
export function staleCommandsText(stale: readonly string[]): string {
  return `${stale.join(' and ')} command${stale.length === 1 ? '' : 's'}`;
}

/**
 * Data chip (`mono ring`) of the task's latest gate check (CONTRACT "Gates"): neutral ring `gates ok`, red ring `gates N failed` (the tooltip lists
 * the failed gates with their details), neutral ring `gates stale` when nothing failed but the project's build / test command
 * changed since the check (`gates`, see `staleCommandGates`), neutral ring `gates skipped` when every gate was skipped.
 * Only a failure is coloured; ok / skipped / stale are the same neutral ring (the label and tooltip tell them apart).
 * Nothing without a check.
 */
export function GateChip({ check, gates, className }: { check: GateCheck | null | undefined; gates?: GateCommandsSource; className?: string }) {
  const s = gateSummary(check);
  if (!check || !s) return null;
  // A stub check (no results) only carries a second-model review: ReviewVerdictChip shows that.
  if (check.results.length === 0) return null;
  const sha7 = check.sha.slice(0, 7);
  if (s.failed > 0) {
    return (
      <Badge tone="red" mono ring className={className} tip={`Gates failed at ${sha7}: ${failedGateText(check)}`}>
        gates {s.failed} failed
      </Badge>
    );
  }
  const stale = staleCommandGates(check, gates);
  if (stale.length > 0) {
    return (
      <Badge tone="neutral" mono ring className={className} tip={`The ${staleCommandsText(stale)} changed since the gate check at ${sha7}; run awm-gate again`}>
        gates stale
      </Badge>
    );
  }
  if (s.passed === 0) {
    return (
      <Badge tone="neutral" mono ring className={className} tip={`Gates skipped at ${sha7}`}>
        gates skipped
      </Badge>
    );
  }
  return (
    <Badge tone="neutral" mono ring className={className} tip={`Gates passed at ${sha7} vs ${check.base}`}>
      gates ok
    </Badge>
  );
}
