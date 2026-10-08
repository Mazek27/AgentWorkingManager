import { useState } from 'react';
import { STATUSES } from '@awm/shared';
import type { Project, Status, Subtask } from '@awm/shared';
import { useAddLinks, useUpdateSubtask } from '../api/queries';
import { statusLabel } from '../lib/format';
import { commitHref, shortSha } from '../lib/links';
import { input } from '../lib/ui';
import { InlineText } from './InlineText';
import { LinkList, linkCountText } from './LinkList';
import { MarkdownText, MarkdownToggle } from './MarkdownText';
import { NoteHistory } from './NoteHistory';
import { NotesEditor } from './NotesEditor';
import { DragHandle } from './SortableList';
import { Chip } from './ui/Chip';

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
  todo: 'border-line-input text-transparent',
  in_progress: 'border-accent bg-accent-chip text-accent-text',
  done: 'border-green bg-green text-white',
  blocked: 'border-amber bg-amber-chip text-amber-text',
};

const without = (list: string[], value: string) => list.filter((x) => x !== value);

/** Notes and linked files/commits of a subtask (add via add-links, unlink via PATCH with the filtered list). */
function SubtaskDetails({
  subtask,
  projectId,
  project,
  linkVariant = 'chips',
}: {
  subtask: Subtask;
  projectId: string;
  project?: Project;
  linkVariant?: 'chips' | 'table';
}) {
  const addLinks = useAddLinks();
  const update = useUpdateSubtask();
  return (
    <div className="mt-1 space-y-2 pl-7">
      {subtask.notes?.trim() && (
        <div className="rounded-ctl bg-bg p-2 text-xs text-fg-body">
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
        buttonClassName="rounded border border-line px-1.5 py-0.5 text-xs text-muted hover:bg-chip"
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
        variant={linkVariant}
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
      {update.error && <p className="text-xs text-red-text">{update.error.message}</p>}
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
  variant = 'default',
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
  /**
   * `checkbox` (task page, spec 3.6): a 16px checkbox toggles done, in-progress rows are highlighted with an
   * "In progress" chip, the latest commit links on the right; the status select, Block, notes, links and the
   * trash button live in the expanded details.
   */
  variant?: 'default' | 'checkbox';
}) {
  const [expanded, setExpanded] = useState(false);
  const { status } = subtask;
  const blocked = status === 'blocked';
  const linkCount = linkCountText(subtask);

  if (variant === 'checkbox') {
    const done = status === 'done';
    const inProgress = status === 'in_progress';
    const lastCommit = subtask.commits[subtask.commits.length - 1];
    const commitUrl = lastCommit ? commitHref(lastCommit, project?.repoUrl) : null;
    const detailsId = `sub-${subtask.id}-details`;
    return (
      <div className={inProgress ? 'bg-accent-row' : ''}>
        <div className="flex items-center gap-3 px-4 py-[11px]">
          <DragHandle className="-ml-2" />
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-accent"
            checked={done}
            disabled={readOnly}
            aria-label={`Done: ${subtask.title}`}
            title={done ? 'Done - untick to reopen' : `${statusLabel(status)} - tick to mark done`}
            onChange={(e) => onStatusChange(e.target.checked ? 'done' : 'todo')}
          />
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
              className={`break-words text-sm ${done ? 'text-muted line-through' : inProgress ? 'font-semibold' : ''}`}
              inputClassName="py-0.5"
            />
          </div>
          {inProgress && (
            <Chip tone="accent" semantic>
              In progress
            </Chip>
          )}
          {blocked && (
            <Chip tone="amber" semantic>
              Blocked
            </Chip>
          )}
          {lastCommit &&
            (commitUrl ? (
              <a
                href={commitUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="font-mono text-xs text-accent-text hover:underline"
                title={subtask.commits.length > 1 ? `${subtask.commits.length} commits (latest ${lastCommit})` : lastCommit}
              >
                {shortSha(lastCommit)}
              </a>
            ) : (
              <span className="font-mono text-xs text-muted" title={lastCommit}>
                {shortSha(lastCommit)}
              </span>
            ))}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-controls={detailsId}
            className={`shrink-0 text-xs hover:text-fg ${subtask.notes || linkCount ? 'text-accent-text' : 'text-muted'}`}
            title={expanded ? 'Hide details' : `Status, notes and links${linkCount ? ` (${linkCount})` : ''}`}
          >
            {expanded ? 'Hide' : 'Details'}
          </button>
        </div>
        {expanded && (
          <div id={detailsId} className="px-4 pb-3">
            <div className="flex flex-wrap items-center gap-2 pl-7 text-xs">
              <label className="inline-flex items-center gap-1.5 text-muted">
                Status
                <select
                  aria-label="Subtask status"
                  className={`${input} w-auto py-1 text-xs`}
                  value={status}
                  disabled={readOnly}
                  onChange={(e) => onStatusChange(e.target.value as Status)}
                >
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {statusLabel(s)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={onDelete}
                disabled={readOnly}
                className="ml-auto text-red-text underline-offset-2 hover:underline disabled:opacity-50"
                title="Move subtask to the trash"
              >
                Move to trash
              </button>
            </div>
            <SubtaskDetails subtask={subtask} projectId={projectId} project={project} linkVariant="table" />
          </div>
        )}
      </div>
    );
  }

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
          {MARK[status] || ' '}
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
            className={`break-words text-sm ${status === 'done' ? 'text-muted line-through' : ''}`}
            inputClassName="py-0.5"
          />
        </div>
        {linkCount && (
          <span
            className="hidden whitespace-nowrap rounded bg-chip px-1.5 py-0.5 text-xs text-muted sm:inline"
            title="Linked files and commits"
          >
            {linkCount}
          </span>
        )}
        <span className="hidden text-xs text-muted sm:inline">
          {statusLabel(status)}
        </span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className={`rounded border px-1.5 py-0.5 text-xs ${subtask.notes || linkCount ? 'border-accent-glow text-accent-text' : 'border-line text-muted'} hover:bg-chip`}
          title={expanded ? 'Hide notes and links' : 'Show notes and linked files/commits'}
        >
          {expanded ? 'Hide' : 'Details'}
        </button>
        <button
          type="button"
          onClick={() => onStatusChange(blocked ? 'todo' : 'blocked')}
          className={`rounded border px-1.5 py-0.5 text-xs ${blocked ? 'border-amber bg-amber-chip text-amber-text' : 'border-line text-muted hover:bg-chip'}`}
          title={blocked ? 'Unblock' : 'Mark as blocked'}
        >
          {blocked ? 'Unblock' : 'Block'}
        </button>
        <button
          type="button"
          onClick={onDelete}
          className="rounded px-1.5 py-0.5 text-xs text-muted hover:bg-red-bg hover:text-red-text"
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
