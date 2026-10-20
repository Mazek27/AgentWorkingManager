import { FlagIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/utils';

export interface MilestoneChipProps {
  /** Milestone name; the chip is cut at 10rem with `Milestone: <name>` as tooltip. */
  name: string;
  className?: string;
}

/** Meta family chip for a task's milestone: neutral tint, weight 400, no ring, leading FlagIcon. */
export function MilestoneChip({ name, className }: MilestoneChipProps) {
  return (
    <Badge
      tone="neutral"
      icon={<FlagIcon />}
      tip={`Milestone: ${name}`}
      className={cn('max-w-[10rem] truncate', className)}
    >
      {name}
    </Badge>
  );
}
