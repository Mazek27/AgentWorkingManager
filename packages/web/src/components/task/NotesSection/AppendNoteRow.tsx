import { useAddNote } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { QuickAddForm } from '@/components/task/QuickAddForm';

/** "Add a note for the agent" input + Add note (POST add-note; writes one note entry). */
export function AppendNoteRow({ task }: { task: TaskDetail }) {
  const add = useAddNote();
  return (
    <QuickAddForm
      id="task-note-new"
      label="Add a note"
      placeholder="Add a note for the agent"
      maxLength={10000}
      submitLabel="Add note"
      pendingLabel="Saving..."
      size="md"
      mutation={add}
      onAdd={(text, clear) => add.mutate({ taskId: task.id, projectId: task.projectId, text }, { onSuccess: clear })}
    />
  );
}
