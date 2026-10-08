import { useState } from 'react';
import { Link } from 'react-router';
import type { MilestoneWithCounts } from '@awm/shared';
import { useMilestones } from '../../api/queries';
import { btn, card, mutedText } from '../../lib/ui';
import { Loading } from '../EmptyState';
import { Modal } from '../Modal';
import { ProgressBar } from '../ProgressBar';
import { MilestoneForm, milestoneProgressText } from './MilestoneForm';

/** `null` = list, `'new'` = create form, otherwise the milestone being edited (both in a modal). */
type Editing = null | 'new' | MilestoneWithCounts;

/** The List tab filtered by a milestone (CONTRACT "Task list filters"). */
export const milestoneTasksHref = (projectId: string, milestoneId: string) =>
  `/projects/${encodeURIComponent(projectId)}/list?milestone=${encodeURIComponent(milestoneId)}`;

/**
 * Body of the Milestones tab (`/projects/:id/milestones`): name · progress · due date rows with a progress bar (click = edit),
 * "Show tasks" (List tab filtered by the milestone) and "New milestone"; the create / edit / delete form
 * (`MilestoneForm`, 409 on a taken name shown inline) opens in a modal. Updates live via `milestone.changed`.
 */
export function MilestonesPanel({ projectId }: { projectId: string }) {
  const milestones = useMilestones(projectId);
  const [editing, setEditing] = useState<Editing>(null);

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
      {milestones.data && milestones.data.length === 0 && <p className={`text-sm ${mutedText}`}>No milestones yet.</p>}
      {milestones.data && milestones.data.length > 0 && (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {milestones.data.map((m) => (
            <li key={m.id} className="flex items-center gap-3 px-3.5 py-2.5">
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
            </li>
          ))}
        </ul>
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
