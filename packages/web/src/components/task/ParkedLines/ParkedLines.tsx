import type { TaskDetail } from '@/api/queries/taskDetail';
import { PauseIcon, WarningIcon } from '@/components/common/BadgeIcons';
import { isParkOverdue, parkText } from '@/lib/tasks/park';
import { cn } from '@/lib/utils';

/** One line per parked agent on the task page; amber with a warning icon and "Wait overdue" past the deadline. */
export function ParkedLines({ task, now }: { task: TaskDetail; now: number }) {
  if (task.status === 'done' || !task.parked?.length) return null;
  return (
    <ul aria-label="Parked agents" className="flex flex-col gap-1">
      {task.parked.map((park) => {
        const late = isParkOverdue(park, now);
        const Icon = late ? WarningIcon : PauseIcon;
        return (
          <li
            key={park.agentId}
            className={cn(
              'flex min-w-0 items-start gap-2 text-sm',
              late ? 'rounded-board border border-amber-bar/60 bg-amber-chip px-4 py-3 text-amber-text' : 'text-muted',
            )}
          >
            <Icon className="mt-1" />
            <span className="min-w-0 break-words">
              {parkText(park, now)} <span className="opacity-80">({park.agentName})</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
