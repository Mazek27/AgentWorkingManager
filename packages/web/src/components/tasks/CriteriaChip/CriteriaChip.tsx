import type { CriteriaCounts, Status } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';

/**
 * Acceptance-criteria progress chip (`2/3` with a check icon), a Data chip (`mono ring`, a measured count): neutral ring
 * while criteria are open, green when all are ticked, amber when the task is done / in review with unticked criteria.
 * Renders nothing without criteria.
 */
export function CriteriaChip({
  counts,
  status,
  className,
}: {
  counts: CriteriaCounts | undefined;
  status: Status;
  className?: string;
}) {
  // `undefined`: a list item from a server without acceptance criteria (blue/green deploy window).
  if (!counts || counts.total === 0) return null;
  const complete = counts.done >= counts.total;
  const tone = complete ? 'green' : status === 'done' || status === 'in_review' ? 'amber' : 'neutral';
  const text = `Acceptance criteria: ${counts.done} of ${counts.total} ticked`;
  return (
    <Badge tone={tone} mono ring className={`gap-1 ${className ?? ''}`.trim()} aria-label={text} tip={text}>
      <Icon name="check" className="size-3" />
      {counts.done}/{counts.total}
    </Badge>
  );
}
