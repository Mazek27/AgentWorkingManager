import type { Priority } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';

export interface PriorityBadgeProps {
  priority: Priority;
}

/** Small `P0` / `P1` / `P3` chip (red / amber / neutral, weight 600) with the label as tooltip; nothing for `p2`. */
export function PriorityBadge({ priority }: PriorityBadgeProps) {
  const style = PRIORITY_STYLE[priority];
  if (!style.badge) return null;
  return (
    <Badge tone={style.badge} semantic tip={`Priority: ${style.label}`} aria-label={`Priority: ${style.label}`}>
      {style.short}
    </Badge>
  );
}
