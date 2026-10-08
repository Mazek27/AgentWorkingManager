import { useState } from 'react';
import type { FormEvent } from 'react';
import { TEMPLATE_STEPS_MAX, type TaskTemplate } from '@awm/shared';
import { ApiError } from '../api/client';
import { useCreateTemplate, useDeleteTemplate, useTemplates, useUpdateTemplate } from '../api/queries';
import { splitLines } from '../lib/format';
import { btn, btnDanger, btnPrimary, input, label, mutedText } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { Loading } from './EmptyState';
import { Modal } from './Modal';

/** `null` = list view, `'new'` = create form, otherwise the template being edited. */
type Editing = null | 'new' | TaskTemplate;

/** Create / edit / delete form of a template (also used by the Settings tab's Templates section). */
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
        {nameConflict && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{error.message}</p>}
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
        {tooMany && <p className="mt-1 text-xs text-red-600 dark:text-red-400">At most {TEMPLATE_STEPS_MAX} steps.</p>}
      </div>
      {error && !nameConflict && <p className="text-sm text-red-600 dark:text-red-400">{error.message}</p>}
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

/**
 * Lists the project's task templates (named step lists that "New task" and agents' create_task `template`
 * append after their own subtasks) and creates / edits / deletes them. Updates live via `template.changed`.
 */
export function TemplatesModal({ projectId, open, onClose }: { projectId: string; open: boolean; onClose: () => void }) {
  const templates = useTemplates(projectId);
  const [editing, setEditing] = useState<Editing>(null);

  const close = () => {
    setEditing(null);
    onClose();
  };

  return (
    <Modal open={open} onClose={close} title={editing === null ? 'Templates' : editing === 'new' ? 'New template' : 'Edit template'}>
      {editing !== null ? (
        <TemplateForm
          key={editing === 'new' ? 'new' : editing.id}
          projectId={projectId}
          template={editing === 'new' ? null : editing}
          onDone={() => setEditing(null)}
        />
      ) : (
        <div className="space-y-3">
          <p className={`text-sm ${mutedText}`}>
            Standard step lists. A task created with a template gets your own subtasks first, then the template's steps.
          </p>
          {templates.isPending && <Loading />}
          {templates.error && <p className="text-sm text-red-600 dark:text-red-400">{templates.error.message}</p>}
          {templates.data && templates.data.length === 0 && <p className={`text-sm ${mutedText}`}>No templates yet.</p>}
          {templates.data && templates.data.length > 0 && (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 dark:divide-zinc-800 dark:border-zinc-800">
              {templates.data.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    className="block w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-zinc-800"
                    onClick={() => setEditing(t)}
                  >
                    <span className="text-sm font-medium">{t.name}</span>{' '}
                    <span className={`text-xs ${mutedText}`}>
                      {t.subtasks.length} step{t.subtasks.length === 1 ? '' : 's'}
                    </span>
                    {t.description && <span className={`block truncate text-xs ${mutedText}`}>{t.description}</span>}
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
              New template
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
