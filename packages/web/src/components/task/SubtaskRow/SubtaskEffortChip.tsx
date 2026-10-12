import type { Effort } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { effortChipText, effortTip } from '@/lib/tasks/effort';

/**
 * Measured effort of a subtask (CONTRACT "Subtask effort"): a mono chip `12m · 34k tok` whose tooltip has the token
 * breakdown and the absolute time it was measured; nothing without a measurement.
 */
export function SubtaskEffortChip({ effort }: { effort: Effort | null | undefined }) {
  if (!effort) return null;
  const text = effortChipText(effort);
  return (
    <Badge mono tip={effortTip(effort)} aria-label={`Effort: ${text}`} className="shrink-0">
      {text}
    </Badge>
  );
}
