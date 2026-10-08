import { useState } from 'react';
import type { TaskDetail } from '@awm/shared';
import { useNoteVersions, useUpdateTask } from '@/api/queries';
import { btnLink, card } from '@/lib/ui';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { NoteHistory } from '@/components/task/NoteHistory';
import { NotesEditor } from '@/components/task/NotesEditor';
import { AppendNoteRow } from './AppendNoteRow';

/** "History · 3 versions" / "History · 1 version" / "History" while the count is unknown. */
export function historyLabel(count: number | undefined): string {
  if (count === undefined) return 'History';
  return `History · ${count} version${count === 1 ? '' : 's'}`;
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
      ) : (
        <p className="text-sm text-muted">No notes yet.</p>
      )}
      <div id="task-note-history">
        <NoteHistory taskId={task.id} projectId={task.projectId} currentNotes={task.notes} className="" open={historyOpen} />
      </div>
      {!readOnly && <AppendNoteRow task={task} />}
    </section>
  );
}
