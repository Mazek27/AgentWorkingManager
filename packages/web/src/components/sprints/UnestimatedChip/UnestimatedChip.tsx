import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';

/** Alert chip of an open task without an estimate (it does not count towards the planned hours). */
export function UnestimatedChip() {
  return (
    <Badge tone="amber" semantic icon={<WarningIcon />} tip="No estimate: it does not count towards the planned hours">
      unestimated
    </Badge>
  );
}
