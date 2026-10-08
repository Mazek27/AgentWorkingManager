import { useState } from 'react';
import type { FormEvent } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { ApiError } from '../../api/client';
import { useCreateMilestone, useDeleteMilestone, useUpdateMilestone } from '../../api/queries';
import { btn, btnDanger, btnPrimary, input, label } from '../../lib/ui';
import { ConfirmDialog } from '../ConfirmDialog';

/** "3 of 8 done · 2 in progress · 1 blocked" (only the non-zero parts after the first). */
export function milestoneProgressText(c: MilestoneWithCounts['taskCounts']): string {
  if (c.total === 0) return 'no tasks';
  const parts = [`${c.done} of ${c.total} done`];
  if (c.in_progress > 0) parts.push(`${c.in_progress} in progress`);
  if (c.blocked > 0) parts.push(`${c.blocked} blocked`);
  return parts.join(' · ');
}

/** Create / edit / delete form of a milestone (Settings tab, Milestones section; 409 on a taken name shown inline). */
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
        {nameConflict && <p className="mt-1 text-xs text-red-text">{error.message}</p>}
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
      {error && !nameConflict && <p className="text-sm text-red-text">{error.message}</p>}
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
