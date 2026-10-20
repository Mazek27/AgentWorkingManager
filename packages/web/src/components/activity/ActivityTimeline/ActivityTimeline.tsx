import type { Activity } from '@awm/shared';
import { Link } from 'react-router';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { activityTone, actorLabel, describeActivity, protocolChip } from '@/lib/activity/activity';
import { taskPath } from '@/lib/nav/hrefs';

/**
 * Project activity feed (List tab aside, spec 3.10): one row per entry with a coloured dot (`activityTone`),
 * `<strong>actor</strong> what happened` (+ ` on <task title>` linking to the task with `linkTasks`) and the
 * relative time underneath. The task page's `ActivityCard` shares the helpers of `lib/activity.ts`.
 */
export function ActivityTimeline({
  activity,
  linkTasks = false,
  taskTitles,
  compact = false,
  dense = false,
}: {
  activity: Activity[];
  /** Link entries to their task page (project-level feeds). */
  linkTasks?: boolean;
  /** Task titles by id for the links (the unfiltered task list); unknown ids (trashed, archived) fall back to `#<id>`. */
  taskTitles?: ReadonlyMap<string, { title: string }>;
  /** Task-page aside: one 12px row per entry (dot, one-line truncated text, short time right-aligned). */
  compact?: boolean;
  /** Aside rows (List tab, V03): 12px / 17px text with a 6px dot instead of 14px text and the 8px dot. */
  dense?: boolean;
}) {
  const now = useTick(30_000);
  if (activity.length === 0) {
    return <p className="text-sm text-muted">No activity yet.</p>;
  }
  if (compact) {
    return (
      <ol className="flex flex-col">
        {activity.map((a) => {
          const chip = protocolChip(a);
          const taskId = linkTasks ? a.taskId : null;
          const full = `${actorLabel(a)} ${describeActivity(a)}${chip ? ` ${chip}` : ''}${taskId ? ` on ${taskTitles?.get(taskId)?.title ?? `#${taskId}`}` : ''}`;
          return (
            <li key={a.id} className="flex items-start gap-2.5 py-2 text-xs leading-[17px] text-fg-body">
              <Dot tone={activityTone(a)} className="mt-[5px]" />
              <Tip content={full}>
                <span className="line-clamp-2 min-w-0 flex-1 break-words">
                  <strong className="font-medium">{actorLabel(a)}</strong> {describeActivity(a)}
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
              </Tip>
              <RelativeTime iso={a.createdAt} now={now} format="compact" className="shrink-0 text-xs text-muted" />
            </li>
          );
        })}
      </ol>
    );
  }
  if (dense) {
    return (
      <ol className="flex flex-col">
        {activity.map((a) => {
          const chip = protocolChip(a);
          const taskId = linkTasks ? a.taskId : null;
          return (
            <li
              key={a.id}
              className="flex items-start gap-2.5 border-b border-line px-4 py-2.5 text-[12px] leading-[17px] text-fg-body last:border-b-0"
            >
              <Dot tone={activityTone(a)} className="mt-[5px] size-1.5" />
              <span className="line-clamp-2 min-w-0 flex-1 break-words">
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
              <RelativeTime iso={a.createdAt} now={now} format="compact" className="shrink-0 text-[12px] text-muted" />
            </li>
          );
        })}
      </ol>
    );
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
