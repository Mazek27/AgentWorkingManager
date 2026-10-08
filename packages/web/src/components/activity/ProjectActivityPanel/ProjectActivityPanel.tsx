import { useState } from 'react';
import { useProjectActivity } from '@/api/queries';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ACTIVITY_PAGE, hasEarlierActivity, nextActivityLimit } from '@/lib/activityFeed';

/**
 * The List tab's "Activity" aside (spec 3.10): the project feed (`ActivityTimeline` with task links) in a card,
 * a page at a time; "Earlier activity" grows the limit (`lib/activityFeed`).
 */
export function ProjectActivityPanel({
  projectId,
  taskTitles,
}: {
  projectId: string;
  /** Task titles by id for the entry links (the unfiltered task list). */
  taskTitles?: ReadonlyMap<string, { title: string }>;
}) {
  const [limit, setLimit] = useState(ACTIVITY_PAGE);
  const activity = useProjectActivity(projectId, limit);
  return (
    <aside aria-labelledby="activity-heading" className="flex min-w-0 flex-[1_1_300px] flex-col gap-2.5">
      <h2 id="activity-heading" className="text-base font-semibold">
        Activity
      </h2>
      <Card className="flex flex-col gap-3.5 p-4">
        {activity.isPending && <Loading />}
        <MutationError error={activity.error} />
        {activity.data && <ActivityTimeline activity={activity.data} linkTasks taskTitles={taskTitles} />}
        {activity.data && hasEarlierActivity(activity.data.length, limit) && (
          <Button
            variant="link"
            className="self-start"
            disabled={activity.isPlaceholderData}
            onClick={() => setLimit((l) => nextActivityLimit(l))}
          >
            {activity.isPlaceholderData ? 'Loading...' : 'Earlier activity'}
          </Button>
        )}
      </Card>
    </aside>
  );
}
