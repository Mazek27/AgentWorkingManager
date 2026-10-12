import { useEffect, useState } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { MILESTONES_PAGE, useMilestonesPage } from '@/api/queries';
import { EntityListSection } from '@/components/common/EntityListSection';
import { MilestoneForm } from '@/components/milestones/MilestoneForm';
import { clampPage, pageCount } from '@/lib/common/pager';
import { MilestoneRow } from './MilestoneRow';
import { MilestonesPager } from './MilestonesPager';

/**
 * Body of the Milestones tab (`/projects/:id/milestones`): name · progress · due date rows with a progress bar (click = edit),
 * "Show tasks" (List tab filtered by the milestone), an expandable "Tasks (N)" list and "New milestone"; the create /
 * edit / delete form (`MilestoneForm`, 409 on a taken name shown inline) opens in a dialog. 10 milestones per page
 * (Previous / Next); updates live via `milestone.changed`.
 */
export function MilestonesPanel({ projectId }: { projectId: string }) {
  const [page, setPage] = useState(1);
  const milestones = useMilestonesPage(projectId, page);
  const total = milestones.data?.total ?? 0;
  const pages = pageCount(total, MILESTONES_PAGE);
  // A delete can leave the current page past the end: step back to the last one.
  useEffect(() => {
    if (milestones.data && !milestones.isPlaceholderData) {
      setPage((p) => clampPage(p, milestones.data.total, MILESTONES_PAGE));
    }
  }, [milestones.data, milestones.isPlaceholderData]);

  return (
    <EntityListSection<MilestoneWithCounts>
      headingId="h-milestones"
      title="Milestones"
      className="min-w-0 max-w-[860px]"
      intro="Groups of tasks (a release, a feature area). Assign a task to a milestone on the task page or when creating it; agents pass milestone to create_task / list_tasks."
      newLabel="New milestone"
      query={{ data: milestones.data?.items, isPending: milestones.isPending, error: milestones.error }}
      emptyText="No milestones yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {items.map((m) => (
            <MilestoneRow key={m.id} projectId={projectId} milestone={m} onEdit={() => edit(m)} />
          ))}
        </ul>
      )}
      footer={total > MILESTONES_PAGE && <MilestonesPager page={page} pages={pages} onPage={setPage} />}
      dialog={{
        title: (target) => (target === 'new' ? 'New milestone' : 'Edit milestone'),
        render: (milestone, done) => <MilestoneForm projectId={projectId} milestone={milestone} onDone={done} />,
      }}
    />
  );
}
