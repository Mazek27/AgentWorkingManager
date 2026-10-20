import type { SprintWithStats } from '@awm/shared';
import { SprintBars } from '@/components/sprints/SprintBars';
import { SprintProgressChip } from '@/components/sprints/SprintProgressChip';
import { Button } from '@/components/ui/Button';
import { cardVariants } from '@/components/ui/Card';
import { formatSprintRange } from '@/lib/sprints/sprints';

export interface SprintHeaderProps {
  sprint: SprintWithStats;
  /** The viewer's local day, `YYYY-MM-DD` (`todayLocal()`). */
  today: string;
  /** Tasks of the sprint in progress or in review. */
  inProgress?: number;
  onComplete: () => void;
  onEdit: () => void;
}

/** The active sprint card: name, date range, progress chip and Edit / Complete in one row, the goal, then the tasks and hours bars. */
export function SprintHeader({ sprint, today, inProgress = 0, onComplete, onEdit }: SprintHeaderProps) {
  const { stats } = sprint;
  return (
    <section aria-labelledby="h-active-sprint" className={`${cardVariants()} flex flex-col gap-3 px-5 py-[18px]`}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="h-active-sprint" className="text-lg font-bold">
          {sprint.name}
        </h2>
        <span className="text-[13px] text-muted">{formatSprintRange(sprint.startDate, sprint.endDate)}</span>
        <SprintProgressChip sprint={sprint} today={today} />
        <div className="flex-1" />
        <Button size="sm" onClick={onEdit}>
          Edit
        </Button>
        <Button size="sm" aria-label="Complete sprint" onClick={onComplete}>
          Complete
        </Button>
      </div>
      {sprint.goal && <p className="text-[13px] text-muted">{sprint.goal}</p>}
      {stats.total === 0 ? (
        <p className="text-sm text-muted">No tasks in this sprint yet. Plan some in the Planning view.</p>
      ) : (
        <SprintBars stats={stats} inProgress={inProgress} />
      )}
    </section>
  );
}
