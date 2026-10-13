import type { PrChecks, PrState } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { PR_CHECKS_TEXT, PR_CHECKS_TONE, PR_STATE_DOT, PR_STATE_TONE } from '@/lib/links/prStatus';

/**
 * PR rollup of a card / list row (CONTRACT "PR status"): the task's PRs in one state chip (`open` beats `draft`, then
 * `merged`, then `closed`) with the worst CI result of its open PRs as a dot. Nothing without a rollup (no GitHub, no
 * status yet, or an older server that does not send one).
 */
export function PrRollupChip({ state, checks }: { state?: PrState | null; checks?: PrChecks | null }) {
  if (!state) return null;
  const dot = checks && checks !== 'none' ? checks : null;
  const text = `Pull requests: ${state}${dot ? `, ${PR_CHECKS_TEXT[dot].toLowerCase()}` : ''}`;
  return (
    <Badge
      tone={PR_STATE_TONE[state]}
      semantic
      dot={dot ? PR_CHECKS_TONE[dot] : PR_STATE_DOT[state]}
      dotPending={dot === 'pending'}
      aria-label={text}
      tip={text}
    >
      {state}
    </Badge>
  );
}
