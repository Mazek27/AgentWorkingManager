import type { WorkerOutcome } from '@awm/shared';
import { CheckIcon, CrossIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import type { DotTone } from '@/lib/common/tones';
import { OUTCOME_ICON, OUTCOME_LABEL, OUTCOME_TONE } from '@/lib/workers/workers';

const TONE_DOT: Record<string, DotTone> = { green: 'green', red: 'red', amber: 'amber', neutral: 'todo' };

/**
 * Outcome of a finished worker run (State family): green with a check for a run that reached review, red with a
 * cross for a failure, other outcomes tint + dot (`stopped` neutral).
 */
export function WorkerOutcomeChip({ outcome }: { outcome: WorkerOutcome }) {
  const tone = OUTCOME_TONE[outcome];
  const kind = OUTCOME_ICON[outcome];
  const icon = kind === 'check' ? <CheckIcon /> : kind === 'cross' ? <CrossIcon /> : undefined;
  return (
    <Badge tone={tone} semantic icon={icon} dot={icon ? undefined : (TONE_DOT[tone] ?? 'todo')} data-outcome={outcome}>
      {OUTCOME_LABEL[outcome]}
    </Badge>
  );
}
