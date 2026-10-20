import { QuestionIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { countLabel } from '@/lib/format';

/** Purple "needs input" badge (Alert family: tint + weight 600 + question icon): the task has open questions to the human. */
export interface NeedsInputBadgeProps {
  count: number;
}

export function NeedsInputBadge({ count }: NeedsInputBadgeProps) {
  if (count <= 0) return null;
  return (
    <Badge
      tone="purple"
      semantic
      icon={<QuestionIcon />}
      tip={`${countLabel(count, 'open question')} waiting for your answer`}
    >
      needs input{count > 1 ? ` (${count})` : ''}
    </Badge>
  );
}
