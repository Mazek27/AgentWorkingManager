import type { PrStatus } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Dot } from '@/components/ui/Dot';
import { useTick } from '@/hooks/useTick';
import { PR_CHECKS_TEXT, PR_CHECKS_TONE, PR_STATE_TONE, prStatusTip, prStatusUnknown } from '@/lib/links/prStatus';

/**
 * State of one linked pull request (CONTRACT "PR status"): `open` green, `draft` grey, `merged` purple, `closed` red,
 * with a CI dot (green passed, amber pending, red failed; none without checks) while open / draft. The tooltip says
 * when it was last updated; a PR never fetched successfully is a muted `unknown` with the error as tooltip.
 */
export function PrStatusChip({ status }: { status: PrStatus }) {
  const now = useTick(60_000);
  const tip = prStatusTip(status, now);
  if (prStatusUnknown(status)) {
    return (
      <Badge tone="neutral" className="text-muted" tip={tip} aria-label={`PR #${status.number} status unknown`}>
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
      className="gap-1"
      tip={tip}
      aria-label={`PR #${status.number} ${status.state}${checks ? `, ${PR_CHECKS_TEXT[checks].toLowerCase()}` : ''}`}
    >
      {checks && <Dot tone={PR_CHECKS_TONE[checks]} />}
      {status.state}
    </Badge>
  );
}
