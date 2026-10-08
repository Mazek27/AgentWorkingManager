import { Chip } from '@/components/ui/Chip';

/** Purple "needs input" badge (weight 600): the task has open questions to the human. */
export interface NeedsInputBadgeProps {
  count: number;
}

export function NeedsInputBadge({ count }: NeedsInputBadgeProps) {
  if (count <= 0) return null;
  return (
    <Chip tone="purple" semantic title={`${count} open question${count === 1 ? '' : 's'} waiting for your answer`}>
      needs input{count > 1 ? ` (${count})` : ''}
    </Chip>
  );
}
