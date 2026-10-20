import { useState } from 'react';
import { useNoteVersions, useUpdateTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { NoteEntriesList } from '@/components/task/NoteEntriesList';
import { NoteHistory } from '@/components/task/NoteHistory';
import { NotesEditor } from '@/components/task/NotesEditor';
import { TaskSection } from '@/components/task/TaskSection';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { AppendNoteRow } from './AppendNoteRow';

/** "History · 3 versions" / "History · 1 version" / "History" while the count is unknown. */
export function historyLabel(count: number | undefined): string {
  return count === undefined ? 'History' : `History · ${countLabel(count, 'version')}`;
}

/**
 * Notes of the task (spec 3.6): heading with "History · N versions" / "Edit" links (+ the Rendered / Raw toggle),
 * the rendered notes in a card, the version history when opened, the replace-all editor when editing, the note
 * entries (oldest first; older ones load on demand), and the add-note row underneath.
 */
export function NotesSection({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const update = useUpdateTask();
  const [historyOpen, setHistoryOpen] = useState(false);
  // Versions load when the history opens (no eager request for the count).
  const versions = useNoteVersions(task.id, undefined, historyOpen);
  const [editing, setEditing] = useState(false);
  const notes = task.notes?.trim() ?? '';

  const actions = (
    <div className="flex flex-wrap items-center gap-3.5">
      {notes && <MarkdownToggle />}
      <Tip content={historyOpen ? 'Hide earlier versions of the notes' : 'Show earlier versions of the notes'}>
        <Button
          variant="link"
          aria-expanded={historyOpen}
          aria-controls="task-note-history"
          onClick={() => setHistoryOpen((v) => !v)}
        >
          {historyLabel(versions.data?.length)}
        </Button>
      </Tip>
      {!readOnly && !editing && (
        <Tip content="Replace the notes text">
          <Button variant="link" onClick={() => setEditing(true)}>
            Edit
          </Button>
        </Tip>
      )}
    </div>
  );

  return (
    <TaskSection headingId="notes-heading" title="Notes" actions={actions}>
      {editing ? (
        <NotesEditor
          notes={task.notes}
          idPrefix="task"
          pending={update.isPending}
          error={update.error}
          onClose={() => setEditing(false)}
          onSave={(next) => update.mutateAsync({ id: task.id, projectId: task.projectId, patch: { notes: next } })}
        />
      ) : notes ? (
        <Card className="px-4 py-3.5 text-sm text-fg-body">
          <MarkdownText source={notes} />
        </Card>
      ) : task.noteEntries.length === 0 ? (
        <p className="text-sm text-muted">No notes yet.</p>
      ) : null}
      <div id="task-note-history">
        <NoteHistory taskId={task.id} projectId={task.projectId} currentNotes={task.notes} open={historyOpen} />
      </div>
      <NoteEntriesList
        taskId={task.id}
        entries={task.noteEntries}
        total={task.noteEntriesTotal}
        subtasks={task.subtasks}
      />
      {!readOnly && <AppendNoteRow task={task} />}
    </TaskSection>
  );
}
