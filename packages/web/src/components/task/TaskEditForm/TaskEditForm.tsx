import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { TaskDetail } from '@awm/shared';
import { useUpdateTask } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { editorKeyDown } from '@/lib/editorKeys';
import { DESCRIPTION_MAX_LENGTH, TITLE_MAX_LENGTH, buildTaskEditPatch, canSaveDraft } from '@/lib/taskEdit';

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

  return (
    <form
      aria-label="Edit task"
      className="flex max-w-[760px] flex-col gap-3"
      onSubmit={onSubmit}
      onKeyDown={editorKeyDown({ onSave: save, onCancel: onClose })}
    >
      <FormField id="task-edit-title" label="Title">
        <Input
          id="task-edit-title"
          ref={titleRef}
          className="font-semibold"
          value={title}
          maxLength={TITLE_MAX_LENGTH}
          required
          aria-invalid={!canSaveDraft(draft)}
          onChange={(e) => setTitle(e.target.value)}
        />
      </FormField>
      <FormField id="task-edit-description" label="Description (Markdown)">
        <Textarea
          id="task-edit-description"
          value={description}
          maxLength={DESCRIPTION_MAX_LENGTH}
          rows={Math.min(14, Math.max(4, description.split('\n').length + 1))}
          placeholder="Add description (Markdown)"
          onChange={(e) => setDescription(e.target.value)}
        />
      </FormField>
      <MutationError error={update.error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={!canSave}>
          {update.isPending ? 'Saving...' : 'Save'}
        </Button>
        <Button onClick={onClose} disabled={update.isPending}>
          Cancel
        </Button>
        <span className="text-xs text-muted">Ctrl+Enter to save, Esc to cancel</span>
      </div>
    </form>
  );
}
