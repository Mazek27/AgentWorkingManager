import type { TaskLabelRef } from '@awm/shared';
import { LabelChip } from '@/components/labels/LabelChip';
import { Badge } from '@/components/ui/Badge';

/** Label chips shown on a card / row; the rest collapse into a "+N" chip listing their names. */
export const LABEL_CHIPS_SHOWN = 3;

/** A task's labels as chips: at most LABEL_CHIPS_SHOWN, then `+N` with the other names as tooltip. Chips only. */
export function LabelChips({ labels }: { labels: readonly TaskLabelRef[] }) {
  const rest = labels.slice(LABEL_CHIPS_SHOWN);
  return (
    <>
      {labels.slice(0, LABEL_CHIPS_SHOWN).map((l) => (
        <LabelChip key={l.id} label={l} />
      ))}
      {rest.length > 0 && (
        <Badge tone="neutral" tip={rest.map((l) => l.name).join(', ')} aria-label={`${rest.length} more labels`}>
          +{rest.length}
        </Badge>
      )}
    </>
  );
}
