import { useState, type FormEvent } from 'react';
import type { TaskDetail } from '@awm/shared';
import { useAddSubtasks } from '@/api/queries';
import { btn, input } from '@/lib/ui';

/** "Add a subtask" row at the bottom of the list (Enter / Add). */
export function AddSubtaskRow({ task }: { task: TaskDetail }) {
  const add = useAddSubtasks();
  const [text, setText] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const title = text.trim();
    if (!title) return;
    add.mutate({ taskId: task.id, projectId: task.projectId, titles: [title] }, { onSuccess: () => setText('') });
  };
  return (
    <form onSubmit={submit} className="px-4 py-2.5">
      <div className="flex gap-2">
        <label htmlFor="subtask-new" className="sr-only">
          New subtask
        </label>
        <input
          id="subtask-new"
          type="text"
          className={`${input} min-w-0 flex-1 py-[7px] text-[13px]`}
          placeholder="Add a subtask"
          maxLength={300}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className={btn} disabled={add.isPending || !text.trim()}>
          {add.isPending ? 'Adding...' : 'Add'}
        </button>
      </div>
      {add.error && <p className="mt-1 text-sm text-red-text">{add.error.message}</p>}
    </form>
  );
}
