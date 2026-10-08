import { useState } from 'react';
import { Link } from 'react-router';
import type { MilestoneWithCounts } from '@awm/shared';
import { useMilestones } from '../../api/queries';
import { btn, mutedText } from '../../lib/ui';
import { Loading } from '../EmptyState';
import { MilestoneForm, milestoneProgressText } from '../MilestonesModal';
import { Modal } from '../Modal';
import { ProgressBar } from '../ProgressBar';
import { SettingsSection } from './SettingsSection';

/** `null` = list, `'new'` = create form, otherwise the milestone being edited (both in a modal). */
type Editing = null | 'new' | MilestoneWithCounts;

/** The List tab filtered by a milestone (CONTRACT "Task list filters"). */
export const milestoneTasksHref = (projectId: string, milestoneId: string) =>
  `/projects/${encodeURIComponent(projectId)}/list?milestone=${encodeURIComponent(milestoneId)}`;

/**
 * "Milestones" section of the Settings tab: name · progress · due date rows with a progress bar (click = edit),
 * "Show tasks" (List tab filtered by the milestone) and "New milestone"; the create / edit / delete form
 * (`MilestoneForm`, 409 on a taken name shown inline) opens in a modal. Updates live via `milestone.changed`.
 */
export function MilestonesSection({ projectId }: { projectId: string }) {
  const milestones = useMilestones(projectId);
  const [editing, setEditing] = useState<Editing>(null);

  return (
    <SettingsSection
      id="milestones"
      title="Milestones"
      action={
        <button type="button" className={btn} onClick={() => setEditing('new')}>
          New milestone
        </button>
      }
      intro="Groups of tasks (a release, a feature area). Assign a task to a milestone on the task page or when creating it; agents pass milestone to create_task / list_tasks."
    >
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
    </SettingsSection>
  );
}
