import type { Status } from '@awm/shared';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { Badge } from '@/components/ui/Badge';

/** Semantic status badge (weight 600): todo neutral, in progress blue, blocked amber, done green. */
export function StatusBadge({ status, className }: { status: Status; className?: string }) {
  return (
    <Badge tone={STATUS_STYLE[status].badge} semantic className={className}>
      {statusLabel(status)}
    </Badge>
  );
}
