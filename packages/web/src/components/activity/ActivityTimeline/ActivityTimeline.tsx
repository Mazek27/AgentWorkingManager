import { Link } from 'react-router';
import type { Activity } from '@awm/shared';
import { useTick } from '@/hooks/useTick';
import { activityTone, actorLabel, describeActivity, protocolChip } from '@/lib/activity';
import { taskPath } from '@/lib/hrefs';
import { Chip } from '@/components/ui/Chip';
import { Dot } from '@/components/ui/Dot';
import { timeAgo } from '@/lib/format';

/**
 * Project activity feed (List tab aside, spec 3.10): one row per entry with a coloured dot (`activityTone`),
 * `<strong>actor</strong> what happened` (+ ` on <task title>` linking to the task with `linkTasks`) and the
 * relative time underneath. The task page's `ActivityCard` shares the helpers of `lib/activity.ts`.
 */
export function ActivityTimeline({
  activity,
  linkTasks = false,
  taskTitles,
}: {
  activity: Activity[];
  /** Link entries to their task page (project-level feeds). */
  linkTasks?: boolean;
  /** Task titles by id for the links (the unfiltered task list); unknown ids (trashed, archived) fall back to `#<id>`. */
  taskTitles?: ReadonlyMap<string, { title: string }>;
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
          <li key={a.id} className="flex gap-2.5 text-sm">
            <Dot tone={activityTone(a)} className="mt-1.5" />
            <div className="flex min-w-0 flex-col">
              <span className="break-words">
                <strong className="font-semibold">{actorLabel(a)}</strong> {describeActivity(a)}
                {chip && (
                  <>
                    {' '}
                    <Chip tone="amber">{chip}</Chip>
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
              <time dateTime={a.createdAt} className="text-xs text-muted" title={new Date(a.createdAt).toLocaleString()}>
                {timeAgo(a.createdAt, now)}
              </time>
            </div>
          </li>
        );
      })}
    </ol>
  );
}