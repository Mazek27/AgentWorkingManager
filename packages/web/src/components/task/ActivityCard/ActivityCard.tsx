import { useTaskActivity } from '@/api/queries';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { EarlierActivity } from '@/components/activity/EarlierActivity';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';
import { flattenActivity } from '@/lib/activity/activityFeed';

/**
 * Activity of a task (aside of the task page): the activity timeline in a card, 5 entries at a time
 * (`useTaskActivity`); "Earlier activity" fetches the next page. A task in the trash needs `includeDeleted`.
 */
export function ActivityCard({ taskId, includeDeleted = false }: { taskId: string; includeDeleted?: boolean }) {
  const feed = useTaskActivity(taskId, includeDeleted);
  return (
    <TaskSection headingId="task-activity-heading" title="Activity">
      <Card className="flex flex-col p-4">
        {feed.isPending ? (
          <Loading />
        ) : feed.error ? (
          <MutationError error={feed.error} />
        ) : (
          <ActivityTimeline activity={flattenActivity(feed.data?.pages)} />
        )}
        <EarlierActivity feed={feed} className="mt-3" />
      </Card>
    </TaskSection>
  );
}
