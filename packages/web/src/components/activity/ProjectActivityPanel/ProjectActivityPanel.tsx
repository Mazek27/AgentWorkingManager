import { useProjectActivity } from '@/api/queries';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { EarlierActivity } from '@/components/activity/EarlierActivity';
import { CardHeader } from '@/components/common/CardHeader';
import { MutationError } from '@/components/common/MutationError';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { Card } from '@/components/ui/Card';
import { flattenActivity } from '@/lib/activity/activityFeed';
import { cn } from '@/lib/utils';

/**
 * The List tab's "Activity" aside (spec 3.10): the project feed (`ActivityTimeline` with task links) in a card with
 * an in-card `CardHeader`, 5 entries at a time (`useProjectActivity`); "Earlier activity" loads the next page.
 * Rows are the timeline's `dense` variant (12px / 17px, 6px dot).
 */
export function ProjectActivityPanel({
  projectId,
  taskTitles,
  className,
}: {
  projectId: string;
  /** Task titles by id for the entry links (the unfiltered task list). */
  taskTitles?: ReadonlyMap<string, { title: string }>;
  /** Sizing of the aside in its parent row (the List page: `flex-1 min-w-[300px] lg:max-w-[300px]`). */
  className?: string;
}) {
  const activity = useProjectActivity(projectId);
  return (
    <aside aria-labelledby="activity-heading" className={cn('flex min-w-0 flex-col', className)}>
      <Card className="flex flex-col overflow-hidden">
        <CardHeader as="h2" id="activity-heading" title="Activity" />
        <div className="flex flex-col">
          {activity.isPending && (
            <div className="p-4">
              <RowsSkeleton rows={4} />
            </div>
          )}
          <MutationError error={activity.error} />
          {activity.data && (
            <ActivityTimeline activity={flattenActivity(activity.data.pages)} linkTasks taskTitles={taskTitles} dense />
          )}
          <EarlierActivity feed={activity} className="mx-4 my-2" />
        </div>
      </Card>
    </aside>
  );
}
