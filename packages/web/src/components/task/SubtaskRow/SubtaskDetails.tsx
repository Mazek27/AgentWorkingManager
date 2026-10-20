import type { Project, Subtask, SubtaskStatus } from '@awm/shared';
import { useState } from 'react';
import { useAddLinks, useUpdateSubtask } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { MutationError } from '@/components/common/MutationError';
import { LinkList } from '@/components/task/LinkList';
import { NoteHistory } from '@/components/task/NoteHistory';
import { NotesEditor } from '@/components/task/NotesEditor';
import { STATUS_OPTIONS } from '@/components/task/statusOptions';
import { EstimateSelect } from '@/components/tasks/EstimateSelect';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Tip } from '@/components/ui/Tooltip';
import { removeLinkPatch } from '@/lib/links/links';
import { SubtaskEntries } from './SubtaskEntries';
import { SubtaskModelSelect } from './SubtaskModelSelect';

/**
 * Expanded details of a subtask row: status and estimate selects and Move to trash, then the notes (rendered, Edit notes,
 * history), the subtask's note entries and the linked files / commits (add via add-links, unlink via PATCH with the
 * filtered list).
 */
export function SubtaskDetails({
  id,
  subtask,
  projectId,
  project,
  readOnly,
  onStatusChange,
  onDelete,
}: {
  id: string;
  subtask: Subtask;
  projectId: string;
  project?: Project;
  readOnly: boolean;
  onStatusChange: (status: SubtaskStatus) => void;
  onDelete: () => void;
}) {
  const addLinks = useAddLinks();
  const update = useUpdateSubtask();
  const [editingNotes, setEditingNotes] = useState(false);
  const ids = { id: subtask.id, taskId: subtask.taskId, projectId };
  const notes = subtask.notes?.trim();

  return (
    <div id={id} className="px-4 pb-3">
      <div className="flex flex-wrap items-center gap-2 pl-7 text-xs">
        <label className="inline-flex items-center gap-1.5 text-muted">
          Status
          <Select
            aria-label="Subtask status"
            // leading-normal: the native select it replaces had `line-height: normal` (36px tall at 12px).
            className="text-xs leading-normal"
            value={subtask.status}
            options={STATUS_OPTIONS}
            disabled={readOnly}
            onValueChange={onStatusChange}
          />
        </label>
        <label className="inline-flex items-center gap-1.5 text-muted">
          Estimate
          <EstimateSelect
            aria-label="Subtask estimate"
            className="text-xs leading-normal"
            value={subtask.estimate ?? null}
            disabled={readOnly || update.isPending}
            onValueChange={(estimate) => update.mutate({ ...ids, patch: { estimate } })}
          />
        </label>
        <label className="inline-flex items-center gap-1.5 text-muted">
          Model
          <SubtaskModelSelect
            aria-label="Subtask model"
            className="text-xs leading-normal"
            value={subtask.model ?? null}
            disabled={readOnly || update.isPending}
            onValueChange={(model) => update.mutate({ ...ids, patch: { model } })}
          />
        </label>
        <Tip content="Move subtask to the trash">
          <button
            type="button"
            onClick={onDelete}
            disabled={readOnly}
            className="ml-auto text-red-text underline-offset-2 hover:underline disabled:opacity-50"
          >
            Move to trash
          </button>
        </Tip>
      </div>
      <div className="mt-1 space-y-2 pl-7">
        {notes && (
          <div className="rounded-ctl bg-bg p-2 text-xs text-fg-body">
            <div className="mb-1 flex justify-end">
              <MarkdownToggle />
            </div>
            <MarkdownText source={notes} />
          </div>
        )}
        {editingNotes ? (
          <NotesEditor
            notes={subtask.notes}
            idPrefix={`sub-${subtask.id}`}
            pending={update.isPending}
            onClose={() => setEditingNotes(false)}
            onSave={(next) => update.mutateAsync({ ...ids, patch: { notes: next } })}
          />
        ) : (
          <Button
            variant="subtle"
            className="border-line text-muted hover:bg-chip"
            onClick={() => setEditingNotes(true)}
          >
            Edit notes
          </Button>
        )}
        <NoteHistory
          taskId={subtask.taskId}
          projectId={projectId}
          subtaskId={subtask.id}
          currentNotes={subtask.notes}
        />
        <SubtaskEntries taskId={subtask.taskId} subtaskId={subtask.id} />
        <LinkList
          files={subtask.files}
          commits={subtask.commits}
          project={project}
          idPrefix={`sub-${subtask.id}`}
          removing={update.isPending}
          onRemove={(kind, value) => update.mutate({ ...ids, patch: removeLinkPatch(subtask, kind, value) })}
          onAdd={(links) =>
            addLinks.mutateAsync({ taskId: subtask.taskId, projectId, subtaskId: subtask.id, ...links })
          }
        />
        <MutationError error={update.error} size="xs" />
      </div>
    </div>
  );
}
