import { useState } from 'react';
import type { FormEvent } from 'react';
import { TEMPLATE_STEPS_MAX, type TaskTemplate } from '@awm/shared';
import { ApiError } from '@/api/client';
import { useCreateTemplate, useDeleteTemplate, useUpdateTemplate } from '@/api/queries';
import { btn, btnDanger, btnPrimary, input, label } from '@/lib/ui';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { splitLines } from '@/lib/format';

/** Create / edit / delete form of a task template (Settings tab, Templates section; 409 on a taken name shown inline). */
export function TemplateForm({
  projectId,
  template,
  onDone,
}: {
  projectId: string;
  template: TaskTemplate | null;
  onDone: () => void;
}) {
  const create = useCreateTemplate(projectId);
  const update = useUpdateTemplate();
  const remove = useDeleteTemplate();
  const [name, setName] = useState(template?.name ?? '');
  const [description, setDescription] = useState(template?.description ?? '');
  const [steps, setSteps] = useState((template?.subtasks ?? []).join('\n'));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const lines = splitLines(steps);
  const error = create.error ?? update.error ?? remove.error;
  const nameConflict = error instanceof ApiError && error.status === 409;
  const pending = create.isPending || update.isPending || remove.isPending;
  const tooMany = lines.length > TEMPLATE_STEPS_MAX;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || lines.length === 0 || tooMany) return;
    const d = description.trim();
    if (template) {
      update.mutate(
        { id: template.id, projectId, patch: { name: n, description: d || null, subtasks: lines } },
        { onSuccess: onDone },
      );
    } else {
      create.mutate({ name: n, ...(d ? { description: d } : {}), subtasks: lines }, { onSuccess: onDone });
    }
  };

  const del = () => {
    if (!template) return;
    remove.mutate(
      { id: template.id, projectId },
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
        <label className={label} htmlFor="tpl-name">
          Name
        </label>
        <input
          id="tpl-name"
          className={input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          required
          maxLength={50}
          placeholder="feature"
        />
        {nameConflict && <p className="mt-1 text-xs text-red-text">{error.message}</p>}
      </div>
      <div>
        <label className={label} htmlFor="tpl-desc">
          Description (optional)
        </label>
        <input
          id="tpl-desc"
          className={input}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={2000}
        />
      </div>
      <div>
        <label className={label} htmlFor="tpl-steps">
          Steps (one per line, max {TEMPLATE_STEPS_MAX})
        </label>
        <textarea
          id="tpl-steps"
          className={input}
          rows={6}
          value={steps}
          onChange={(e) => setSteps(e.target.value)}
          placeholder={'Run tests\nUpdate docs\nTypecheck'}
        />
        {tooMany && <p className="mt-1 text-xs text-red-text">At most {TEMPLATE_STEPS_MAX} steps.</p>}
      </div>
      {error && !nameConflict && <p className="text-sm text-red-text">{error.message}</p>}
      <div className="flex items-center justify-between gap-2">
        <div>
          {template && (
            <button type="button" className={btnDanger} onClick={() => setConfirmDelete(true)} disabled={pending}>
              Delete
            </button>
          )}
        </div>
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={onDone}>
            Back
          </button>
          <button type="submit" className={btnPrimary} disabled={pending || !name.trim() || lines.length === 0 || tooMany}>
            {pending ? 'Saving...' : template ? 'Save' : 'Create template'}
          </button>
        </div>
      </div>
      {template && (
        <ConfirmDialog
          open={confirmDelete}
          title="Delete template"
          confirmLabel="Delete"
          pendingLabel="Deleting..."
          pending={remove.isPending}
          error={remove.error}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={del}
        >
          {`Delete template "${template.name}"? Tasks created from it are not changed.`}
        </ConfirmDialog>
      )}
    </form>
  );
}
