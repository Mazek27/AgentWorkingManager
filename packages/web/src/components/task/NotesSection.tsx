import { useState } from 'react';
import type { FormEvent } from 'react';
import type { TaskDetail } from '@awm/shared';
import { useAddNote, useNoteVersions, useUpdateTask } from '../../api/queries';
import { btn, btnLink, card, input } from '../../lib/ui';
import { MarkdownText, MarkdownToggle } from '../MarkdownText';
import { NoteHistory } from '../NoteHistory';
import { NotesEditor } from '../NotesEditor';
import { NoteEntriesList } from './NoteEntriesList';

/** "History · 3 versions" / "History · 1 version" / "History" while the count is unknown. */
export function historyLabel(count: number | undefined): string {
  if (count === undefined) return 'History';
  return `History · ${count} version${count === 1 ? '' : 's'}`;
}

/** "Append a note for the agent" input + Add note (POST add-note; writes one note entry). */
function AppendNoteRow({ task }: { task: TaskDetail }) {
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

/**
 * Notes of the task (spec 3.6): heading with "History · N versions" / "Edit" links (+ the Rendered / Raw toggle),
 * the rendered notes in a card, the version history when opened, the replace-all editor when editing, and the
 * append row underneath.
 */
export function NotesSection({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const update = useUpdateTask();
  const versions = useNoteVersions(task.id, undefined, true);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const notes = task.notes?.trim() ?? '';

  return (
    <section aria-labelledby="notes-heading" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="notes-heading" className="text-base font-semibold">
          Notes
        </h2>
        <div className="flex flex-wrap items-center gap-3.5">
          {notes && <MarkdownToggle />}
          <button
            type="button"
            className={btnLink}
            aria-expanded={historyOpen}
            aria-controls="task-note-history"
            onClick={() => setHistoryOpen((v) => !v)}
            title={historyOpen ? 'Hide earlier versions of the notes' : 'Show earlier versions of the notes'}
          >
            {historyLabel(versions.data?.length)}
          </button>
          {!readOnly && !editing && (
            <button type="button" className={btnLink} onClick={() => setEditing(true)} title="Replace the notes text">
              Edit
            </button>
          )}
        </div>
      </div>
      {editing ? (
        <NotesEditor
          open
          notes={task.notes}
          idPrefix="task"
          pending={update.isPending}
          error={update.error}
          onClose={() => setEditing(false)}
          onSave={(next) => update.mutateAsync({ id: task.id, projectId: task.projectId, patch: { notes: next } })}
        />
      ) : notes ? (
        <div className={`${card} px-4 py-3.5 text-sm text-fg-body`}>
          <MarkdownText source={notes} />
        </div>
      ) : task.noteEntries.length === 0 ? (
        <p className="text-sm text-muted">No notes yet.</p>
      ) : null}
      <div id="task-note-history">
        <NoteHistory taskId={task.id} projectId={task.projectId} currentNotes={task.notes} className="" open={historyOpen} />
      </div>
      <NoteEntriesList entries={task.noteEntries} total={task.noteEntriesTotal} documents={task.documents} subtasks={task.subtasks} />
      {!readOnly && <AppendNoteRow task={task} />}
    </section>
  );
}
