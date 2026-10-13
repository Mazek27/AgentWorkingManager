import { Link } from 'react-router';
import type { Activity } from '@awm/shared';
import { useTick } from '@/hooks/useTick';
import { activityTone, actorLabel, describeActivity, protocolChip } from '@/lib/activity/activity';
import { taskPath } from '@/lib/nav/hrefs';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Dot } from '@/components/ui/Dot';
import { cn } from '@/lib/utils';

/**
 * Project activity feed (List tab aside, spec 3.10): one row per entry with a coloured dot (`activityTone`),
 * `<strong>actor</strong> what happened` (+ ` on <task title>` linking to the task with `linkTasks`) and the
 * relative time underneath. The task page's `ActivityCard` shares the helpers of `lib/activity.ts`.
 */
export function ActivityTimeline({
  activity,
  linkTasks = false,
  taskTitles,
  dense = false,
}: {
  activity: Activity[];
  /** Link entries to their task page (project-level feeds). */
  linkTasks?: boolean;
  /** Task titles by id for the links (the unfiltered task list); unknown ids (trashed, archived) fall back to `#<id>`. */
  taskTitles?: ReadonlyMap<string, { title: string }>;
  /** Aside rows (List tab, V03): 12px / 17px text with a 6px dot instead of 14px text and the 8px dot. */
  dense?: boolean;
}) {
  const now = useTick(30_000);
  if (activity.length === 0) {
    return <p className="text-sm text-muted">No activity yet.</p>;
  }
  return (
    <ol className="flex flex-col gap-3.5">
      {activity.map((a) => {
        const chip = protocolChip(a);
        // Trashed tasks still open (read-only, with Restore); purged ones have no taskId any more.
        const taskId = linkTasks ? a.taskId : null;
        return (
          <li key={a.id} className={cn('flex gap-2.5', dense ? 'text-[12px] leading-[17px]' : 'text-sm')}>
            <Dot tone={activityTone(a)} className={dense ? 'mt-[5px] size-1.5' : 'mt-1.5'} />
            <div className="flex min-w-0 flex-col">
              <span className="break-words">
                <strong className="font-semibold">{actorLabel(a)}</strong> {describeActivity(a)}
                {chip && (
                  <>
                    {' '}
                    <Badge tone="amber">{chip}</Badge>
                  </>
                )}
                {taskId && (
                  <>
                    {' on '}
                    <Link to={taskPath(a.projectId, taskId)} className="text-accent-text hover:underline">
                      {taskTitles?.get(taskId)?.title ?? `#${taskId}`}
                    </Link>
                  </>
                )}
              </span>
              <RelativeTime iso={a.createdAt} now={now} className="text-xs text-muted" />
            </div>
          </li>
        );
      })}
    </ol>
  );
}