import type { Status } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';

/** State-family status badge (tint, weight 600, leading dot = `STATUS_STYLE[status].dot`): todo neutral, in progress blue, blocked amber, done green. */
export function StatusBadge({ status, className }: { status: Status; className?: string }) {
  return (
    <Badge tone={STATUS_STYLE[status].badge} dot={STATUS_STYLE[status].dot} semantic className={className}>
      {statusLabel(status)}
    </Badge>
  );
}
