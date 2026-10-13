import type { SprintStats } from '@awm/shared';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { hoursLeft, sprintHoursCaption, sprintTasksCaption } from '@/lib/sprints/sprints';

export interface SprintBarsProps {
  stats: SprintStats;
  /** Tasks in progress or in review (from the page). */
  inProgress: number;
}

/** Two captioned 6px bars of the active sprint: tasks (done / in progress / to do) and estimated hours (done / left). */
export function SprintBars({ stats, inProgress }: SprintBarsProps) {
  const tasksCaption = sprintTasksCaption(stats, inProgress);
  const hoursCaption = stats.estimatedMinutes === 0 ? 'Hours: no estimates yet' : sprintHoursCaption(stats);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <StatusStackBar
          size="xs"
          palette="projects"
          label={tasksCaption}
          values={{ done: stats.done, in_progress: inProgress, todo: Math.max(0, stats.total - stats.done - inProgress) }}
        />
        <p className="text-xs text-muted">{tasksCaption}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        {stats.estimatedMinutes > 0 && (
          <StatusStackBar size="xs" palette="projects" label={hoursCaption} values={{ done: stats.doneMinutes, todo: hoursLeft(stats) }} />
        )}
        <p className="text-xs text-muted">{hoursCaption}</p>
      </div>
    </div>
  );
}
