import { useProjectActivity } from '@/api/queries';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { EarlierActivity } from '@/components/activity/EarlierActivity';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { Card } from '@/components/ui/Card';
import { flattenActivity } from '@/lib/activity/activityFeed';

/**
 * The List tab's "Activity" aside (spec 3.10): the project feed (`ActivityTimeline` with task links) in a card,
 * 5 entries at a time (`useProjectActivity`); "Earlier activity" loads the next page.
 */
export function ProjectActivityPanel({
  projectId,
  taskTitles,
}: {
  projectId: string;
  /** Task titles by id for the entry links (the unfiltered task list). */
  taskTitles?: ReadonlyMap<string, { title: string }>;
}) {
  const activity = useProjectActivity(projectId);
  return (
    <aside aria-labelledby="activity-heading" className="flex min-w-0 flex-[1_1_300px] flex-col gap-2.5">
      <h2 id="activity-heading" className="text-base font-semibold">
        Activity
      </h2>
      <Card className="flex flex-col gap-3.5 p-4">
        {activity.isPending && <Loading />}
        <MutationError error={activity.error} />
        {activity.data && <ActivityTimeline activity={flattenActivity(activity.data.pages)} linkTasks taskTitles={taskTitles} />}
        <EarlierActivity feed={activity} />
      </Card>
    </aside>
  );
}
