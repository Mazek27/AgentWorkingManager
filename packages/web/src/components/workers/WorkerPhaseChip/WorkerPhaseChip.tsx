import { WORKER_DEFAULTS, type WorkerPhase } from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import type { BadgeTone, DotTone } from '@/lib/common/tones';
import { cn } from '@/lib/utils';
import { PHASE_LABEL, PHASE_TONE, type RunClock, silentMinutes } from '@/lib/workers/workers';

/** Leading dot per chip tone (State family). */
const TONE_DOT: Partial<Record<BadgeTone, DotTone>> = {
  accent: 'accent',
  green: 'green',
  purple: 'purple',
  amber: 'amber',
  neutral: 'todo',
};

const NO_PULSE: ReadonlySet<WorkerPhase> = new Set(['review', 'waiting', 'paused']);

/**
 * Phase of a worker run plus the time in it (`RelativeTime`). The dot (only) pulses while the run is live; it turns amber, keeps the label and reads `· no output Nm` once the run was silent for `WORKER_DEFAULTS.silenceWarnMin`. `waiting` and `paused` have
 * their own tones and never warn.
 */
export function WorkerPhaseChip({ run, now, className }: { run: RunClock; now: number; className?: string }) {
  const silent = silentMinutes(run, now);
  const tone = silent !== null ? 'amber' : PHASE_TONE[run.phase];
  // Terminal / parked phases (in review, waiting for you, paused) never pulse; neither does a silent run.
  const live = run.outcome === null && silent === null && !NO_PULSE.has(run.phase);
  return (
    <Badge
      tone={tone}
      semantic
      dot={TONE_DOT[tone] ?? 'todo'}
      dotPulse={live}
      data-phase={run.phase}
      data-silent={silent !== null ? '' : undefined}
      tip={
        silent !== null
          ? `No output for ${silent} min (warns after ${WORKER_DEFAULTS.silenceWarnMin} min)`
          : `Worker phase: ${PHASE_LABEL[run.phase]}`
      }
      className={cn('gap-1.5', className)}
    >
      <span>{PHASE_LABEL[run.phase]}</span>
      {silent !== null ? (
        <span className="font-normal">· no output {silent}m</span>
      ) : (
        <RelativeTime iso={run.phaseAt} now={now} format="compact" className="font-normal" />
      )}
    </Badge>
  );
}
