import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { TaskDetail } from '@awm/shared';
import { useUpdateTask } from '../../api/queries';
import { DESCRIPTION_MAX_LENGTH, TITLE_MAX_LENGTH, buildTaskEditPatch, canSaveDraft } from '../../lib/taskEdit';
import { btn, btnPrimary, input, label } from '../../lib/ui';

/**
 * Edit mode of the task page header: title input + description textarea with Save / Cancel. The draft and the base
 * it is compared against are captured when the form mounts, so an SSE refresh of the task never clobbers the draft.
 * Esc cancels, Ctrl/Cmd+Enter (and Enter in the title) saves; an error keeps the form open.
 */
export function TaskEditForm({ task, onClose }: { task: TaskDetail; onClose: () => void }) {
  const update = useUpdateTask();
  const [base] = useState(() => ({ title: task.title, description: task.description }));
  const [title, setTitle] = useState(base.title);
  const [description, setDescription] = useState(base.description ?? '');
  const titleRef = useRef<HTMLInputElement>(null);
  const draft = { title, description };
  const canSave = canSaveDraft(draft) && !update.isPending;

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const save = () => {
    if (!canSave) return;
    const patch = buildTaskEditPatch(base, draft);
    if (!patch) {
      onClose();
      return;
    }
    update.mutate({ id: task.id, projectId: task.projectId, patch }, { onSuccess: onClose });
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    save();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      save();
    }
  };

  return (
    <form aria-label="Edit task" className="flex max-w-[760px] flex-col gap-3" onSubmit={onSubmit} onKeyDown={onKeyDown}>
      <div>
        <label htmlFor="task-edit-title" className={label}>
          Title
        </label>
        <input
          id="task-edit-title"
          ref={titleRef}
          className={`${input} text-lg font-semibold`}
          value={title}
          maxLength={TITLE_MAX_LENGTH}
          required
          aria-invalid={!canSaveDraft(draft)}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div>
        <label htmlFor="task-edit-description" className={label}>
          Description (Markdown)
        </label>
        <textarea
          id="task-edit-description"
          className={input}
          value={description}
          maxLength={DESCRIPTION_MAX_LENGTH}
          rows={Math.min(14, Math.max(4, description.split('\n').length + 1))}
          placeholder="Add description (Markdown)"
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      {update.error && (
        <p role="alert" className="text-sm text-red-text">
          {update.error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={btnPrimary} disabled={!canSave}>
          {update.isPending ? 'Saving...' : 'Save'}
        </button>
        <button type="button" className={btn} onClick={onClose} disabled={update.isPending}>
          Cancel
        </button>
        <span className="text-xs text-muted">Ctrl+Enter to save, Esc to cancel</span>
      </div>
    </form>
  );
}
