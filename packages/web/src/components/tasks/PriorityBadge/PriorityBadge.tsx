import type { Priority } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';

export interface PriorityBadgeProps {
  priority: Priority;
  /** Also draw `P2` (muted ring like `P3`): a swimlane header names its lane. Cards never pass it. */
  showNormal?: boolean;
}

/**
 * Priority family: square `P0` (red solid) / `P1` (amber tint) / `P3` (neutral ring, muted text), weight 600, label as
 * tooltip; nothing for `p2` unless `showNormal` (swimlane header: `P2` as a muted ring).
 */
export function PriorityBadge({ priority, showNormal = false }: PriorityBadgeProps) {
  const style = PRIORITY_STYLE[priority];
  if (!style.badge && !showNormal) return null;
  const muted = priority === 'p3' || (priority === 'p2' && showNormal);
  return (
    <Badge
      shape="square"
      tone={style.badge ?? 'neutral'}
      solid={priority === 'p0'}
      ring={muted}
      className={muted ? 'text-muted' : undefined}
      tip={`Priority: ${style.label}`}
      aria-label={`Priority: ${style.label}`}
    >
      {style.short}
    </Badge>
  );
}
