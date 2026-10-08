import type { TaskDetail } from '@awm/shared';
import { useAddNote } from '@/api/queries';
import { QuickAddForm } from '@/components/task/QuickAddForm';

/** "Append a note for the agent" input + Add note (POST add-note; appends a timestamped paragraph). */
export function AppendNoteRow({ task }: { task: TaskDetail }) {
  const add = useAddNote();
  return (
    <QuickAddForm
      id="task-note-new"
      label="Append a note"
      placeholder="Append a note for the agent"
      maxLength={10000}
      submitLabel="Add note"
      pendingLabel="Saving..."
      size="md"
      mutation={add}
      onAdd={(text, clear) => add.mutate({ taskId: task.id, projectId: task.projectId, text }, { onSuccess: clear })}
    />
  );
}
