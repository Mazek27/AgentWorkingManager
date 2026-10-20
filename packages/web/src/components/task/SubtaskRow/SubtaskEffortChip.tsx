import type { Effort, SubtaskModel } from '@awm/shared';
import { ClockIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { effortChipText, effortRanOn, effortTip } from '@/lib/tasks/effort';

/**
 * Measured effort of a subtask (CONTRACT "Subtask effort"): a bare mono measurement `12m · 34k` with a clock icon
 * whose tooltip has the token breakdown and the absolute time it was measured; nothing without a measurement. When the
 * measured model tier differs from the planned one the text is amber and says so: `22m · 88k · ran on opus`.
 */
export function SubtaskEffortChip({
  effort,
  plannedModel,
}: {
  effort: Effort | null | undefined;
  plannedModel?: SubtaskModel | null;
}) {
  if (!effort) return null;
  const ranOn = effortRanOn(effort, plannedModel);
  const text = effortChipText(effort) + (ranOn ? ` · ran on ${ranOn}` : '');
  return (
    <Badge
      bare
      mono
      tone={ranOn ? 'amber' : 'neutral'}
      icon={<ClockIcon />}
      tip={effortTip(effort)}
      aria-label={`Effort: ${text}`}
      className="shrink-0"
    >
      {text}
    </Badge>
  );
}
