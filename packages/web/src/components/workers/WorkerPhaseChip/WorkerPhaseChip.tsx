import { WORKER_DEFAULTS } from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import type { BadgeTone, DotTone } from '@/lib/common/tones';
import { PHASE_LABEL, PHASE_TONE, silentMinutes, type RunClock } from '@/lib/workers/workers';
import { cn } from '@/lib/utils';

/** Leading dot per chip tone (State family). */
const TONE_DOT: Partial<Record<BadgeTone, DotTone>> = { accent: 'accent', green: 'green', purple: 'purple', amber: 'amber', neutral: 'todo' };

/**
 * Phase of a worker run plus the time in it (`RelativeTime`). A running chip pulses; it turns amber with a "no
 * output for N min" tip once the run was silent for `WORKER_DEFAULTS.silenceWarnMin`. `waiting` and `paused` have
 * their own tones and never warn.
 */
export function WorkerPhaseChip({ run, now, className }: { run: RunClock; now: number; className?: string }) {
  const silent = silentMinutes(run, now);
  const tone = silent !== null ? 'amber' : PHASE_TONE[run.phase];
  const running = run.outcome === null && silent === null && run.phase !== 'waiting' && run.phase !== 'paused';
  return (
    <Badge
      tone={tone}
      semantic
      dot={TONE_DOT[tone] ?? 'todo'}
      data-phase={run.phase}
      data-silent={silent !== null ? '' : undefined}
      tip={
        silent !== null
          ? `No output for ${silent} min (warns after ${WORKER_DEFAULTS.silenceWarnMin} min)`
          : `Worker phase: ${PHASE_LABEL[run.phase]}`
      }
      className={cn('gap-1.5', running && 'animate-pulse', className)}
    >
      <span>{PHASE_LABEL[run.phase]}</span>
      <RelativeTime iso={run.phaseAt} now={now} format="compact" className="font-normal" />
    </Badge>
  );
}
