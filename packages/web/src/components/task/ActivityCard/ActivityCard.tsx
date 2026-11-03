import { useTaskActivity } from '@/api/queries';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { EarlierActivity } from '@/components/activity/EarlierActivity';
import { MutationError } from '@/components/common/MutationError';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { Card } from '@/components/ui/Card';
import { flattenActivity } from '@/lib/activity/activityFeed';

/**
 * Activity of a task (aside of the task page): the activity timeline in a card, 5 entries at a time
 * (`useTaskActivity`); "Earlier activity" fetches the next page. A task in the trash needs `includeDeleted`.
 */
export function ActivityCard({ taskId, includeDeleted = false }: { taskId: string; includeDeleted?: boolean }) {
  const feed = useTaskActivity(taskId, includeDeleted);
  return (
    <Card as="section" aria-labelledby="task-activity-heading" className="flex flex-col px-4 py-3">
      <h2 id="task-activity-heading" className="mb-1 text-sm font-semibold">
        Activity
      </h2>
      {feed.isPending ? (
        <RowsSkeleton rows={3} />
      ) : feed.error ? (
        <MutationError error={feed.error} />
      ) : (
        <ActivityTimeline compact activity={flattenActivity(feed.data?.pages)} />
      )}
      <EarlierActivity feed={feed} className="mt-3" />
    </Card>
  );
}
