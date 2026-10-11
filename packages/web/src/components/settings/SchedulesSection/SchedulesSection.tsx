import type { Schedule } from '@awm/shared';
import { useSchedules } from '@/api/queries';
import { useTick } from '@/hooks/useTick';
import { EntityListSection } from '@/components/common/EntityListSection';
import { ScheduleForm } from '@/components/settings/ScheduleForm';
import { ScheduleRow } from './ScheduleRow';

/**
 * "Recurring tasks" section of the Settings tab (CONTRACT "Recurring tasks"): one row per schedule with its next 3
 * runs and "Run now"; the create / edit / delete form (`ScheduleForm`, live next-runs preview) opens in a dialog.
 * Updates live via `schedule.changed`.
 */
export function SchedulesSection({ projectId }: { projectId: string }) {
  const schedules = useSchedules(projectId);
  const now = useTick(30_000);
  return (
    <EntityListSection<Schedule>
      id="schedules"
      title="Recurring tasks"
      intro="Cron schedules that create a task on every run, titled with the run's date, with the template's steps and the milestone. While the previous run's task is still open, the new one is blocked by it. Agents use set_schedule / list_schedules / run_schedule."
      newLabel="New schedule"
      query={schedules}
      emptyText="No recurring tasks yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {items.map((s) => (
            <ScheduleRow key={s.id} schedule={s} now={now} onEdit={() => edit(s)} />
          ))}
        </ul>
      )}
      dialog={{
        title: (target) => (target === 'new' ? 'New schedule' : 'Edit schedule'),
        wide: true,
        render: (schedule, done) => <ScheduleForm projectId={projectId} schedule={schedule} onDone={done} />,
      }}
    />
  );
}
