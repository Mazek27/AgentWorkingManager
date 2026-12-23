import type { TaskPark } from '@awm/shared';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { compactAgo } from '@/lib/format';
import { isParkOverdue, parkText } from '@/lib/tasks/park';

/**
 * `parked 42m` (State family); past a deadline `parked 42m, overdue` (Alert family: icon and words, not colour alone).
 * One chip for all parks of a task: it shows the first overdue one, else the longest wait; tip and name list all.
 */
export function ParkedChip({ parks, now }: { parks: readonly TaskPark[]; now: number }) {
  const late = parks.find((p) => isParkOverdue(p, now));
  const park = late ?? parks[0];
  if (!park) return null;
  const all = parks.map((p) => parkText(p, now)).join(' · ');
  const more = parks.length > 1 ? ` +${parks.length - 1}` : '';
  const text = `parked ${compactAgo(park.since, now)}${late ? ', overdue' : ''}${more}`;
  return late ? (
    <Badge tone="amber" semantic icon={<WarningIcon />} role="img" aria-label={all} tip={all}>
      {text}
    </Badge>
  ) : (
    <Badge tone="neutral" dot="idle" role="img" aria-label={all} tip={all}>
      {text}
    </Badge>
  );
}
