import { useTaskActivity } from '../../api/queries';
import { useTick } from '../../hooks/useTick';
import { activityTone } from '../../lib/activityTone';
import { timeAgo } from '../../lib/format';
import { flattenActivity } from '../../lib/activityFeed';
import { btnLink, card } from '../../lib/ui';
import { actorLabel, describeActivity, protocolChip } from '../ActivityTimeline';
import { Chip } from '../ui/Chip';
import { Dot } from '../ui/Dot';
import { Loading } from '../EmptyState';

/**
 * Activity of a task (aside of the task page): one row per entry with a coloured dot (`activityTone`),
 * `<strong>actor</strong> what happened` and the relative time underneath. Loads 5 entries at a time
 * (`useTaskActivity`); "Earlier activity" fetches the next page.
 */
export function ActivityCard({ taskId, includeDeleted = false }: { taskId: string; includeDeleted?: boolean }) {
  const now = useTick(30_000);
  const feed = useTaskActivity(taskId, includeDeleted);
  const activity = flattenActivity(feed.data?.pages);
  return (
    <section aria-labelledby="task-activity-heading" className="flex flex-col gap-2.5">
      <h2 id="task-activity-heading" className="text-base font-semibold">
        Activity
      </h2>
      <div className={`${card} flex flex-col p-4`}>
        {feed.isPending ? (
          <Loading />
        ) : feed.error ? (
          <p role="alert" className="text-sm text-red-text">
            {feed.error.message}
          </p>
        ) : activity.length === 0 ? (
          <p className="text-sm text-muted">No activity yet.</p>
        ) : (
          <ol className="flex flex-col gap-3.5">
            {activity.map((a) => {
              const chip = protocolChip(a);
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
                    </span>
                    <time dateTime={a.createdAt} className="text-xs text-muted" title={new Date(a.createdAt).toLocaleString()}>
                      {timeAgo(a.createdAt, now)}
                    </time>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {feed.hasNextPage && (
          <button
            type="button"
            className={`${btnLink} mt-3 self-start`}
            disabled={feed.isFetchingNextPage}
            onClick={() => void feed.fetchNextPage({ cancelRefetch: false })}
          >
            {feed.isFetchingNextPage ? 'Loading...' : 'Earlier activity'}
          </button>
        )}
      </div>
    </section>
  );
}
