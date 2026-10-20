import type { SprintStats } from '@awm/shared';
import { Tip } from '@/components/ui/Tooltip';
import { hoursLeft, sprintHoursCaption, sprintTasksCaption } from '@/lib/sprints/sprints';

export interface SprintBarsProps {
  stats: SprintStats;
  /** Tasks in progress or in review (from the page). */
  inProgress: number;
}

interface Segment {
  status: 'done' | 'in_progress';
  value: number;
}

/** Percent of `total`, one decimal, clamped to 0..100. */
const pct = (value: number, total: number) =>
  total > 0 ? Math.min(100, Math.max(0, Math.round((value / total) * 1000) / 10)) : 0;

/**
 * A 6px progress track (V09): filled from the left with done (green), then in progress (accent); the rest stays the
 * light `chip` track, so the work left never reads as a solid segment.
 */
function ProgressTrack({ segments, total, label }: { segments: Segment[]; total: number; label: string }) {
  return (
    <Tip content={label}>
      <div role="img" aria-label={label} className="flex h-1.5 w-full overflow-hidden rounded-[3px] bg-chip">
        {segments.map((s) =>
          s.value > 0 ? (
            <div
              key={s.status}
              data-status={s.status}
              className={s.status === 'done' ? 'bg-green' : 'bg-accent'}
              style={{ width: `${pct(s.value, total)}%` }}
            />
          ) : null,
        )}
      </div>
    </Tip>
  );
}

/** Two captioned 6px bars of the active sprint: tasks (done, in progress over the to-do track) and estimated hours (done over the hours left). */
export function SprintBars({ stats, inProgress }: SprintBarsProps) {
  const tasksCaption = sprintTasksCaption(stats, inProgress);
  const hoursCaption = stats.estimatedMinutes === 0 ? 'Hours: no estimates yet' : sprintHoursCaption(stats);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <ProgressTrack
          label={tasksCaption}
          total={stats.total}
          segments={[
            { status: 'done', value: stats.done },
            { status: 'in_progress', value: Math.min(inProgress, Math.max(0, stats.total - stats.done)) },
          ]}
        />
        <p className="text-xs text-muted">{tasksCaption}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        {stats.estimatedMinutes > 0 && (
          <ProgressTrack
            label={hoursCaption}
            total={stats.doneMinutes + hoursLeft(stats)}
            segments={[{ status: 'done', value: stats.doneMinutes }]}
          />
        )}
        <p className="text-xs text-muted">{hoursCaption}</p>
      </div>
    </div>
  );
}
