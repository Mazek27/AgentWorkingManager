import { useState, type FormEvent } from 'react';
import type { TaskDetail } from '@awm/shared';
import { useAddNote } from '@/api/queries';
import { btn, input } from '@/lib/ui';

/** "Append a note for the agent" input + Add note (POST add-note; appends a timestamped paragraph). */
export function AppendNoteRow({ task }: { task: TaskDetail }) {
  const add = useAddNote();
  const [text, setText] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    add.mutate({ taskId: task.id, projectId: task.projectId, text: t }, { onSuccess: () => setText('') });
  };
  return (
    <form onSubmit={submit}>
      <div className="flex gap-2">
        <label htmlFor="task-note-new" className="sr-only">
          Append a note
        </label>
        <input
          id="task-note-new"
          type="text"
          className={`${input} min-w-0 flex-1 px-3 py-[9px]`}
          placeholder="Append a note for the agent"
          maxLength={10000}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className={`${btn} px-3.5 py-[9px]`} disabled={add.isPending || !text.trim()}>
          {add.isPending ? 'Saving...' : 'Add note'}
        </button>
      </div>
      {add.error && <p className="mt-1 text-sm text-red-text">{add.error.message}</p>}
    </form>
  );
}
