import type { Priority } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';

export interface PriorityBadgeProps {
  priority: Priority;
}

/**
 * Priority family: square `P0` (red solid) / `P1` (amber tint) / `P3` (neutral ring, muted text), weight 600, label as
 * tooltip; nothing for `p2`.
 */
export function PriorityBadge({ priority }: PriorityBadgeProps) {
  const style = PRIORITY_STYLE[priority];
  if (!style.badge) return null;
  return (
    <Badge
      shape="square"
      tone={style.badge}
      solid={priority === 'p0'}
      ring={priority === 'p3'}
      className={priority === 'p3' ? 'text-muted' : undefined}
      tip={`Priority: ${style.label}`} aria-label={`Priority: ${style.label}`}
    >
      {style.short}
    </Badge>
  );
}
