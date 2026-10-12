import type { Priority } from '@awm/shared';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';
import { cn } from '@/lib/utils';

/**
 * The decorative left stripe of a board card in the priority colour (none for `p2`). The card must be `relative`;
 * inside its 1px border the inner radius is the board radius (10px) minus the border.
 */
export function PriorityStripe({ priority }: { priority: Priority }) {
  const stripe = PRIORITY_STYLE[priority].stripe;
  if (!stripe) return null;
  return (
    <span
      aria-hidden="true"
      data-priority-stripe={priority}
      className={cn('absolute inset-y-0 left-0 w-[3px] rounded-l-[9px]', stripe)}
    />
  );
}
