import type { PrStatus } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { useTick } from '@/hooks/useTick';
import {
  PR_CHECKS_TEXT,
  PR_CHECKS_TONE,
  PR_STATE_DOT,
  PR_STATE_TONE,
  prStatusCaption,
  prStatusTip,
  prStatusUnknown,
} from '@/lib/links/prStatus';
import { cn } from '@/lib/utils';

/**
 * State of one linked pull request (CONTRACT "PR status"): `open` green, `draft` grey, `merged` purple, `closed` red,
 * State family: the leading dot is the CI result (green passed, amber pending with a ring, red failed) while open / draft, else the state's own colour. The tooltip says
 * when it was last updated; a PR never fetched successfully is a muted `unknown` Data ring with the error as tooltip.
 */
export function PrStatusChip({ status }: { status: PrStatus }) {
  const now = useTick(60_000);
  const tip = prStatusTip(status, now);
  if (prStatusUnknown(status)) {
    return (
      <Badge
        tone="neutral"
        mono
        ring
        className="text-muted"
        tip={tip}
        aria-label={`PR #${status.number} status unknown`}
      >
        unknown
      </Badge>
    );
  }
  const live = status.state === 'open' || status.state === 'draft';
  const checks = live && status.checks !== 'none' ? status.checks : null;
  return (
    <Badge
      tone={PR_STATE_TONE[status.state]}
      semantic
      dot={checks ? PR_CHECKS_TONE[checks] : PR_STATE_DOT[status.state]}
      dotPending={checks === 'pending'}
      tip={tip}
      aria-label={`PR #${status.number} ${status.state}${checks ? `, ${PR_CHECKS_TEXT[checks].toLowerCase()}` : ''}`}
    >
      {status.state}
    </Badge>
  );
}

/**
 * Muted caption after the state chip (`Checks failed · updated 3m ago`, failed checks in red); an unknown row shows the
 * last error. Pairs with `PrStatusChip` in a PR row.
 */
export function PrStatusCaption({ status }: { status: PrStatus }) {
  const now = useTick(60_000);
  const { text, failed } = prStatusCaption(status, now);
  return <span className={cn('min-w-0 truncate text-xs', failed ? 'text-red-text' : 'text-muted')}>{text}</span>;
}
