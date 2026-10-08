import type { MilestoneWithCounts } from '@awm/shared';
import { useMilestones } from '@/api/queries';
import { EntityListSection } from '@/components/common/EntityListSection';
import { MilestoneForm } from '@/components/milestones/MilestoneForm';
import { MilestoneRow } from './MilestoneRow';

/**
 * Body of the Milestones tab (`/projects/:id/milestones`): name · progress · due date rows with a progress bar (click = edit),
 * "Show tasks" (List tab filtered by the milestone) and "New milestone"; the create / edit / delete form
 * (`MilestoneForm`, 409 on a taken name shown inline) opens in a dialog. Updates live via `milestone.changed`.
 */
export function MilestonesPanel({ projectId }: { projectId: string }) {
  const milestones = useMilestones(projectId);
  return (
    <EntityListSection<MilestoneWithCounts>
      headingId="h-milestones"
      title="Milestones"
      className="min-w-0 max-w-[860px]"
      intro="Groups of tasks (a release, a feature area). Assign a task to a milestone on the task page or when creating it; agents pass milestone to create_task / list_tasks."
      newLabel="New milestone"
      query={milestones}
      emptyText="No milestones yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {items.map((m) => (
            <MilestoneRow key={m.id} projectId={projectId} milestone={m} onEdit={() => edit(m)} />
          ))}
        </ul>
      )}
      dialog={{
        title: (target) => (target === 'new' ? 'New milestone' : 'Edit milestone'),
        render: (milestone, done) => <MilestoneForm projectId={projectId} milestone={milestone} onDone={done} />,
      }}
    />
  );
}
