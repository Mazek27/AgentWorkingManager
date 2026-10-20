import { useAddSubtasks } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { QuickAddForm } from '@/components/task/QuickAddForm';

/** "Add a subtask" row at the bottom of the list (Enter / Add). */
export function AddSubtaskRow({ task }: { task: TaskDetail }) {
  const add = useAddSubtasks();
  return (
    <QuickAddForm
      id="subtask-new"
      label="New subtask"
      placeholder="Add a subtask"
      maxLength={300}
      submitLabel="Add"
      pendingLabel="Adding..."
      mutation={add}
      className="px-4 py-2.5"
      onAdd={(title, clear) =>
        add.mutate({ taskId: task.id, projectId: task.projectId, titles: [title] }, { onSuccess: clear })
      }
    />
  );
}
