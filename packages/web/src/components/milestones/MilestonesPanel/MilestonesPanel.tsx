import { useEffect, useState } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { MILESTONES_PAGE, useMilestonesPage } from '@/api/queries';
import { EntityListSection } from '@/components/common/EntityListSection';
import { MilestoneForm } from '@/components/milestones/MilestoneForm';
import { clampPage, pageCount } from '@/lib/common/pager';
import { MilestoneRow } from './MilestoneRow';
import { MilestonesPager } from './MilestonesPager';

/**
 * Body of the Milestones tab (`/projects/:id/milestones`): a zero-padding card (`padding="none"`) with full-bleed
 * `MilestoneRow`s divided by hairlines (name click = edit, 6px status bar, caption with ETA and open / blocked chips,
 * Show / Hide tasks panel) and "New milestone"; the create / edit / delete form (`MilestoneForm`, 409 on a taken name
 * shown inline) opens in a dialog. 10 milestones per page; the centred pager (Previous / "Page X of Y" / Next) shows
 * whenever there is a milestone; updates live via `milestone.changed`.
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
      intro="Group tasks by outcome; sprints are time boxes."
      padding="none"
      newLabel="New milestone"
      query={{ data: milestones.data?.items, isPending: milestones.isPending, error: milestones.error }}
      emptyText="No milestones yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider border-t border-divider">
          {items.map((m) => (
            <MilestoneRow key={m.id} projectId={projectId} milestone={m} onEdit={() => edit(m)} />
          ))}
        </ul>
      )}
      footer={total > 0 && <MilestonesPager page={page} pages={pages} onPage={setPage} />}
      dialog={{
        title: (target) => (target === 'new' ? 'New milestone' : 'Edit milestone'),
        render: (milestone, done) => <MilestoneForm projectId={projectId} milestone={milestone} onDone={done} />,
      }}
    />
  );
}
