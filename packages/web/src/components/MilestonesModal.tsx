import { useState } from 'react';
import type { FormEvent } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { ApiError } from '../api/client';
import { useCreateMilestone, useDeleteMilestone, useMilestones, useUpdateMilestone } from '../api/queries';
import { btn, btnDanger, btnPrimary, input, label, mutedText } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { Loading } from './EmptyState';
import { Modal } from './Modal';
import { ProgressBar } from './ProgressBar';

/** `null` = list view, `'new'` = create form, otherwise the milestone being edited. */
type Editing = null | 'new' | MilestoneWithCounts;

/** "3 of 8 done · 2 in progress · 1 blocked" (only the non-zero parts after the first). */
export function milestoneProgressText(c: MilestoneWithCounts['taskCounts']): string {
  if (c.total === 0) return 'no tasks';
  const parts = [`${c.done} of ${c.total} done`];
  if (c.in_progress > 0) parts.push(`${c.in_progress} in progress`);
  if (c.blocked > 0) parts.push(`${c.blocked} blocked`);
  return parts.join(' · ');
}

/** Create / edit / delete form of a milestone (also used by the Settings tab's Milestones section). */
export function MilestoneForm({
  projectId,
  milestone,
  onDone,
}: {
  projectId: string;
  milestone: MilestoneWithCounts | null;
  onDone: () => void;
}) {
  const create = useCreateMilestone(projectId);
  const update = useUpdateMilestone();
  const remove = useDeleteMilestone();
  const [name, setName] = useState(milestone?.name ?? '');
  const [description, setDescription] = useState(milestone?.description ?? '');
  const [dueDate, setDueDate] = useState(milestone?.dueDate ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const error = create.error ?? update.error ?? remove.error;
  const nameConflict = error instanceof ApiError && error.status === 409;
  const pending = create.isPending || update.isPending || remove.isPending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    const d = description.trim();
    if (milestone) {
      update.mutate(
        { id: milestone.id, projectId, patch: { name: n, description: d || null, dueDate: dueDate || null } },
        { onSuccess: onDone },
      );
    } else {
      create.mutate({ name: n, ...(d ? { description: d } : {}), ...(dueDate ? { dueDate } : {}) }, { onSuccess: onDone });
    }
  };

  const del = () => {
    if (!milestone) return;
    remove.mutate(
      { id: milestone.id, projectId },
      {
        onSuccess: () => {
          setConfirmDelete(false);
          onDone();
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <label className={label} htmlFor="ms-name">
          Name
        </label>
        <input
          id="ms-name"
          className={input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          required
          maxLength={80}
          placeholder="v1.0"
        />
        {nameConflict && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{error.message}</p>}
      </div>
      <div>
        <label className={label} htmlFor="ms-desc">
          Description (optional)
        </label>
        <input
          id="ms-desc"
          className={input}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={2000}
        />
      </div>
      <div>
        <label className={label} htmlFor="ms-due">
          Due date (optional)
        </label>
        <input id="ms-due" type="date" className={`${input} w-auto`} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
      </div>
      {error && !nameConflict && <p className="text-sm text-red-600 dark:text-red-400">{error.message}</p>}
      <div className="flex items-center justify-between gap-2">
        <div>
          {milestone && (
            <button type="button" className={btnDanger} onClick={() => setConfirmDelete(true)} disabled={pending}>
              Delete
            </button>
          )}
        </div>
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={onDone}>
            Back
          </button>
          <button type="submit" className={btnPrimary} disabled={pending || !name.trim()}>
            {pending ? 'Saving...' : milestone ? 'Save' : 'Create milestone'}
          </button>
        </div>
      </div>
      {milestone && (
        <ConfirmDialog
          open={confirmDelete}
          title="Delete milestone"
          confirmLabel="Delete"
          pendingLabel="Deleting..."
          pending={remove.isPending}
          error={remove.error}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={del}
        >
          {milestone.taskCounts.total > 0
            ? `Delete milestone "${milestone.name}"? Its ${milestone.taskCounts.total} task${milestone.taskCounts.total === 1 ? '' : 's'} stay and are left without a milestone.`
            : `Delete milestone "${milestone.name}"?`}
        </ConfirmDialog>
      )}
    </form>
  );
}

/**
 * Lists the project's milestones (named groups of tasks: a release, a feature area) with their progress, and
 * creates / edits / deletes them. "Show tasks" filters the task list by the milestone. Updates live via
 * `milestone.changed` (and `task.changed` for the counts).
 */
export function MilestonesModal({
  projectId,
  open,
  onClose,
  onShowTasks,
}: {
  projectId: string;
  open: boolean;
  onClose: () => void;
  /** Filter the task list by this milestone id (the modal closes). */
  onShowTasks: (milestoneId: string) => void;
}) {
  const milestones = useMilestones(projectId);
  const [editing, setEditing] = useState<Editing>(null);

  const close = () => {
    setEditing(null);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title={editing === null ? 'Milestones' : editing === 'new' ? 'New milestone' : 'Edit milestone'}
    >
      {editing !== null ? (
        <MilestoneForm
          key={editing === 'new' ? 'new' : editing.id}
          projectId={projectId}
          milestone={editing === 'new' ? null : editing}
          onDone={() => setEditing(null)}
        />
      ) : (
        <div className="space-y-3">
          <p className={`text-sm ${mutedText}`}>
            Groups of tasks (a release, a feature area). Assign a task to a milestone on the task page or when creating
            it; agents pass <code>milestone</code> to create_task / list_tasks.
          </p>
          {milestones.isPending && <Loading />}
          {milestones.error && <p className="text-sm text-red-600 dark:text-red-400">{milestones.error.message}</p>}
          {milestones.data && milestones.data.length === 0 && <p className={`text-sm ${mutedText}`}>No milestones yet.</p>}
          {milestones.data && milestones.data.length > 0 && (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 dark:divide-zinc-800 dark:border-zinc-800">
              {milestones.data.map((m) => (
                <li key={m.id} className="flex items-start gap-2 px-3 py-2">
                  <button
                    type="button"
                    className="min-w-0 flex-1 rounded text-left hover:bg-slate-50 dark:hover:bg-zinc-800"
                    onClick={() => setEditing(m)}
                    title="Edit"
                  >
                    <span className="text-sm font-medium">{m.name}</span>{' '}
                    <span className={`text-xs ${mutedText}`}>
                      {milestoneProgressText(m.taskCounts)}
                      {m.dueDate ? ` · due ${m.dueDate}` : ''}
                    </span>
                    {m.description && <span className={`block truncate text-xs ${mutedText}`}>{m.description}</span>}
                    {m.taskCounts.total > 0 && (
                      <span className="mt-1 block">
                        <ProgressBar done={m.taskCounts.done} total={m.taskCounts.total} />
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`${btn} shrink-0`}
                    onClick={() => {
                      onShowTasks(m.id);
                      close();
                    }}
                    title="Filter the task list by this milestone"
                  >
                    Show tasks
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" className={btn} onClick={close}>
              Close
            </button>
            <button type="button" className={btnPrimary} onClick={() => setEditing('new')}>
              New milestone
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
