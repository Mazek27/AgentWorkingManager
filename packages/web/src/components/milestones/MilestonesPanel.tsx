import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { MilestoneWithCounts } from '@awm/shared';
import { MILESTONES_PAGE, useMilestoneTasks, useMilestonesPage } from '../../api/queries';
import { clampPage, pageCount } from '../../lib/pager';
import { flattenTaskPages } from '../../lib/taskPages';
import { btn, btnLink, card, mutedText } from '../../lib/ui';
import { Loading } from '../EmptyState';
import { Modal } from '../Modal';
import { ProgressBar } from '../ProgressBar';
import { StatusBadge } from '../StatusBadge';
import { taskHref } from '../TaskCard';
import { MilestoneForm, milestoneProgressText } from './MilestoneForm';

/** `null` = list, `'new'` = create form, otherwise the milestone being edited (both in a modal). */
type Editing = null | 'new' | MilestoneWithCounts;

/** The List tab filtered by a milestone (CONTRACT "Task list filters"). */
export const milestoneTasksHref = (projectId: string, milestoneId: string) =>
  `/projects/${encodeURIComponent(projectId)}/list?milestone=${encodeURIComponent(milestoneId)}`;

/**
 * Body of the Milestones tab (`/projects/:id/milestones`): name · progress · due date rows with a progress bar (click = edit),
 * "Show tasks" (List tab filtered by the milestone), an expandable "Tasks (N)" list and "New milestone"; the create / edit /
 * delete form (`MilestoneForm`, 409 on a taken name shown inline) opens in a modal. 10 milestones per page
 * (Previous / Next); updates live via `milestone.changed`.
 */
export function MilestonesPanel({ projectId }: { projectId: string }) {
  const [page, setPage] = useState(1);
  const milestones = useMilestonesPage(projectId, page);
  const [editing, setEditing] = useState<Editing>(null);
  const total = milestones.data?.total ?? 0;
  const pages = pageCount(total, MILESTONES_PAGE);
  // A delete can leave the current page past the end: step back to the last one.
  useEffect(() => {
    if (milestones.data && !milestones.isPlaceholderData) {
      setPage((p) => clampPage(p, milestones.data.total, MILESTONES_PAGE));
    }
  }, [milestones.data, milestones.isPlaceholderData]);

  return (
    <section aria-labelledby="h-milestones" className={`${card} flex min-w-0 max-w-[860px] flex-col gap-3 p-5`}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="h-milestones" className="text-base font-semibold">
          Milestones
        </h2>
        <button type="button" className={btn} onClick={() => setEditing('new')}>
          New milestone
        </button>
      </div>
      <p className="text-[13px] text-muted">
        Groups of tasks (a release, a feature area). Assign a task to a milestone on the task page or when creating it; agents pass milestone to
        create_task / list_tasks.
      </p>
      {milestones.isPending && <Loading />}
      {milestones.error && (
        <p role="alert" className="text-sm text-red-text">
          {milestones.error.message}
        </p>
      )}
      {milestones.data && milestones.data.items.length === 0 && <p className={`text-sm ${mutedText}`}>No milestones yet.</p>}
      {milestones.data && milestones.data.items.length > 0 && (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {milestones.data.items.map((m) => (
            <li key={m.id} className="flex flex-col">
              <div className="flex items-center gap-3 px-3.5 py-2.5">
                <button
                  type="button"
                  className="min-w-0 flex-1 rounded-ctl text-left transition-colors hover:bg-bg"
                  onClick={() => setEditing(m)}
                  title="Edit milestone"
                >
                  <span className="font-semibold">{m.name}</span>{' '}
                  <span className={`text-xs ${mutedText}`}>
                    {milestoneProgressText(m.taskCounts)}
                    {m.dueDate ? ` · due ${m.dueDate}` : ''}
                  </span>
                  {m.description && <span className={`block truncate text-xs ${mutedText}`}>{m.description}</span>}
                  {m.taskCounts.total > 0 && (
                    <span className="mt-1 block max-w-[220px]">
                      <ProgressBar done={m.taskCounts.done} total={m.taskCounts.total} />
                    </span>
                  )}
                </button>
                <Link to={milestoneTasksHref(projectId, m.id)} className={`${btn} shrink-0`} title="Open the List tab filtered by this milestone">
                  Show tasks
                </Link>
              </div>
              <MilestoneTasks projectId={projectId} milestone={m} />
            </li>
          ))}
        </ul>
      )}
      {total > MILESTONES_PAGE && (
        <nav aria-label="Milestones pages" className="flex items-center justify-between gap-3">
          <button type="button" className={btn} disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            Previous
          </button>
          <span className={`text-[13px] ${mutedText}`}>
            Page {page} of {pages}
          </span>
          <button type="button" className={btn} disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))}>
            Next
          </button>
        </nav>
      )}
      <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'New milestone' : 'Edit milestone'}>
        {editing !== null && (
          <MilestoneForm
            key={editing === 'new' ? 'new' : editing.id}
            projectId={projectId}
            milestone={editing === 'new' ? null : editing}
            onDone={() => setEditing(null)}
          />
        )}
      </Modal>
    </section>
  );
}

/**
 * Expand toggle ("Tasks (N)") of a milestone row; the task list (10 per page, "Load more") mounts, and so
 * fetches, only while it is open.
 */
export function MilestoneTasks({
  projectId,
  milestone,
  defaultOpen = false,
}: {
  projectId: string;
  milestone: MilestoneWithCounts;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const listId = `milestone-tasks-${milestone.id}`;
  return (
    <div className="px-3.5 pb-2.5">
      <button type="button" className={btnLink} aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} Tasks ({milestone.taskCounts.total})
      </button>
      {open && <MilestoneTaskList id={listId} projectId={projectId} milestoneId={milestone.id} />}
    </div>
  );
}

function MilestoneTaskList({ id, projectId, milestoneId }: { id: string; projectId: string; milestoneId: string }) {
  const tasks = useMilestoneTasks(projectId, milestoneId, true);
  const items = useMemo(() => flattenTaskPages(tasks.data?.pages), [tasks.data]);
  return (
    <div id={id} className="mt-1.5 flex flex-col gap-1.5">
      {tasks.isPending && <Loading />}
      {tasks.error && (
        <p role="alert" className="text-sm text-red-text">
          {tasks.error.message}
        </p>
      )}
      {tasks.data && items.length === 0 && <p className={`text-xs ${mutedText}`}>No tasks.</p>}
      {items.length > 0 && (
        <ul className="flex flex-col gap-1">
          {items.map((t) => (
            <li key={t.id} className={`flex items-center gap-2 text-sm ${t.archivedAt ? 'opacity-60' : ''}`}>
              <StatusBadge status={t.status} />
              <Link to={taskHref(t)} className="min-w-0 truncate hover:underline" title={t.title}>
                {t.title}
              </Link>
              {t.archivedAt && <span className={`shrink-0 text-xs ${mutedText}`}>archived</span>}
            </li>
          ))}
        </ul>
      )}
      {tasks.hasNextPage && (
        <button
          type="button"
          className={`${btnLink} self-start`}
          disabled={tasks.isFetchingNextPage}
          onClick={() => void tasks.fetchNextPage({ cancelRefetch: false })}
        >
          {tasks.isFetchingNextPage ? 'Loading...' : 'Load more'}
        </button>
      )}
    </div>
  );
}
