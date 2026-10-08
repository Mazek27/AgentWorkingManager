import { useState } from 'react';
import type { Project, Status, Subtask } from '@awm/shared';
import { useAddLinks, useUpdateSubtask } from '../api/queries';
import { statusLabel } from '../lib/format';
import { InlineText } from './InlineText';
import { LinkList, linkCountText } from './LinkList';
import { MarkdownText, MarkdownToggle } from './MarkdownText';
import { NoteHistory } from './NoteHistory';
import { NotesEditor } from './NotesEditor';
import { DragHandle } from './SortableList';

const NEXT: Record<Status, Status> = {
  todo: 'in_progress',
  in_progress: 'done',
  done: 'todo',
  blocked: 'in_progress',
};

const MARK: Record<Status, string> = {
  todo: '',
  in_progress: '~',
  done: '✓',
  blocked: '!',
};

const MARK_CLASSES: Record<Status, string> = {
  todo: 'border-slate-300 text-transparent dark:border-zinc-600',
  in_progress: 'border-blue-500 bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300',
  done: 'border-emerald-500 bg-emerald-500 text-white',
  blocked: 'border-amber-500 bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
};

const without = (list: string[], value: string) => list.filter((x) => x !== value);

/** Notes and linked files/commits of a subtask (add via add-links, unlink via PATCH with the filtered list). */
function SubtaskDetails({ subtask, projectId, project }: { subtask: Subtask; projectId: string; project?: Project }) {
  const addLinks = useAddLinks();
  const update = useUpdateSubtask();
  return (
    <div className="mt-1 space-y-2 pl-7">
      {subtask.notes?.trim() && (
        <div className="rounded bg-slate-50 p-2 text-xs text-slate-700 dark:bg-zinc-800 dark:text-zinc-300">
          <div className="mb-1 flex justify-end">
            <MarkdownToggle />
          </div>
          <MarkdownText source={subtask.notes.trim()} />
        </div>
      )}
      <NotesEditor
        notes={subtask.notes}
        idPrefix={`sub-${subtask.id}`}
        pending={update.isPending}
        buttonClassName="rounded border border-slate-200 px-1.5 py-0.5 text-xs text-slate-600 hover:bg-slate-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        onSave={(notes) =>
          update.mutateAsync({ id: subtask.id, taskId: subtask.taskId, projectId, patch: { notes } })
        }
      />
      <NoteHistory taskId={subtask.taskId} projectId={projectId} subtaskId={subtask.id} currentNotes={subtask.notes} className="" />
      <LinkList
        files={subtask.files}
        commits={subtask.commits}
        project={project}
        idPrefix={`sub-${subtask.id}`}
        removing={update.isPending}
        onRemove={(kind, value) =>
          update.mutate({
            id: subtask.id,
            taskId: subtask.taskId,
            projectId,
            patch: kind === 'files' ? { files: without(subtask.files, value) } : { commits: without(subtask.commits, value) },
          })
        }
        onAdd={(links) => addLinks.mutateAsync({ taskId: subtask.taskId, projectId, subtaskId: subtask.id, ...links })}
      />
      {update.error && <p className="text-xs text-red-600 dark:text-red-400">{update.error.message}</p>}
    </div>
  );
}

export function SubtaskRow({
  subtask,
  projectId,
  project,
  onStatusChange,
  onRename,
  onDelete,
  readOnly = false,
}: {
  subtask: Subtask;
  projectId: string;
  /** For file/commit link targets (rootPath, repoUrl). */
  project?: Project;
  onStatusChange: (status: Status) => void;
  /** Saves a new title (never blank). */
  onRename: (title: string) => void;
  /** Asks the parent to confirm and delete. */
  onDelete: () => void;
  /** The task is in the trash: no inline title editing (the page disables the buttons). */
  readOnly?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { status } = subtask;
  const blocked = status === 'blocked';
  const linkCount = linkCountText(subtask);

  return (
    <div className="px-3 py-2">
      <div className="flex items-center gap-2">
        <DragHandle className="-ml-2" />
        <button
          type="button"
          onClick={() => onStatusChange(NEXT[status])}
          title={`${statusLabel(status)} - click for ${statusLabel(NEXT[status])}`}
          aria-label={`Status: ${statusLabel(status)}. Click to change.`}
          className={`flex size-5 shrink-0 items-center justify-center rounded border text-xs font-bold leading-none ${MARK_CLASSES[status]}`}
        >
          {MARK[status] || ' '}
        </button>
        <div className="min-w-0 flex-1">
          <InlineText
            value={subtask.title}
            required
            maxLength={300}
            label="Subtask title"
            activation="dblclick"
            editButton
            disabled={readOnly}
            onSave={(title) => {
              if (title) onRename(title);
            }}
            className={`break-words text-sm ${status === 'done' ? 'text-slate-400 line-through dark:text-zinc-500' : ''}`}
            inputClassName="py-0.5"
          />
        </div>
        {linkCount && (
          <span
            className="hidden whitespace-nowrap rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600 sm:inline dark:bg-zinc-800 dark:text-zinc-400"
            title="Linked files and commits"
          >
            {linkCount}
          </span>
        )}
        <span className="hidden text-xs text-slate-400 sm:inline dark:text-zinc-500">
          {statusLabel(status)}
        </span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className={`rounded border px-1.5 py-0.5 text-xs ${subtask.notes || linkCount ? 'border-blue-200 text-blue-700 dark:border-blue-900 dark:text-blue-300' : 'border-slate-200 text-slate-500 dark:border-zinc-700 dark:text-zinc-400'} hover:bg-slate-100 dark:hover:bg-zinc-800`}
          title={expanded ? 'Hide notes and links' : 'Show notes and linked files/commits'}
        >
          {expanded ? 'Hide' : 'Details'}
        </button>
        <button
          type="button"
          onClick={() => onStatusChange(blocked ? 'todo' : 'blocked')}
          className={`rounded border px-1.5 py-0.5 text-xs ${blocked ? 'border-amber-400 bg-amber-100 text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200' : 'border-slate-200 text-slate-500 hover:bg-slate-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'}`}
          title={blocked ? 'Unblock' : 'Mark as blocked'}
        >
          {blocked ? 'Unblock' : 'Block'}
        </button>
        <button
          type="button"
          onClick={onDelete}
          className="rounded px-1.5 py-0.5 text-xs text-slate-400 hover:bg-red-50 hover:text-red-600 dark:text-zinc-500 dark:hover:text-red-400 dark:hover:bg-red-950"
          title="Move subtask to the trash"
          aria-label="Move subtask to the trash"
        >
          x
        </button>
      </div>
      {expanded && <SubtaskDetails subtask={subtask} projectId={projectId} project={project} />}
    </div>
  );
}
