import type { Activity } from '@awm/shared';
import { ActivityTimeline } from '@/components/activity/ActivityTimeline';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';

/** Activity of a task (aside of the task page): the activity timeline in a card. */
export function ActivityCard({ activity }: { activity: Activity[] }) {
  return (
    <TaskSection headingId="task-activity-heading" title="Activity">
      <Card className="p-4">
        <ActivityTimeline activity={activity} />
      </Card>
    </TaskSection>
  );
}
