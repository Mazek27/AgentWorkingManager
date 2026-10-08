import { useEffect, useId, useState } from 'react';
import type { NoteVersion } from '@awm/shared';
import { useNoteVersions, useUpdateSubtask, useUpdateTask } from '../api/queries';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { isSameAsCurrent, notePreview, replacedByLabel } from '../lib/noteHistory';
import { ConfirmDialog } from './ConfirmDialog';
import { MarkdownText, MarkdownToggle } from './MarkdownText';

const smallBtn =
  'rounded border border-slate-200 px-1.5 py-0.5 text-xs text-slate-600 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800';

/** Copies via the async Clipboard API, falling back to execCommand (plain-HTTP LAN addresses have no clipboard API). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

function VersionItem({
  version,
  now,
  current,
  restoring,
  onRestore,
}: {
  version: NoteVersion;
  now: number;
  current: string | null;
  restoring: boolean;
  onRestore: (version: NoteVersion) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const bodyId = useId();
  const preview = notePreview(version.body);
  const same = isSameAsCurrent(version.body, current);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(id);
  }, [copied]);

  return (
    <li className="py-2 text-sm first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 text-xs text-slate-500 dark:text-zinc-400">
          replaced by <span className="font-medium text-slate-700 dark:text-zinc-200">{replacedByLabel(version)}</span>{' '}
          <time dateTime={version.createdAt} title={new Date(version.createdAt).toLocaleString()}>
            {timeAgo(version.createdAt, now)}
          </time>
        </span>
        {preview.truncated && (
          <button
            type="button"
            className={smallBtn}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? 'Show less' : 'Show all'}
          </button>
        )}
        <button
          type="button"
          className={smallBtn}
          onClick={() => void copyText(version.body).then((ok) => setCopied(ok ? 'ok' : 'failed'))}
        >
          Copy
        </button>
        <button
          type="button"
          className={smallBtn}
          disabled={same || restoring}
          title={same ? 'Same as the current notes' : 'Replace the current notes with this version'}
          onClick={() => onRestore(version)}
        >
          Restore
        </button>
        <span aria-live="polite" className="text-xs text-slate-500 dark:text-zinc-400">
          {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : ''}
        </span>
      </div>
      <div id={bodyId} className="mt-1 text-slate-700 dark:text-zinc-300">
        {expanded || !preview.truncated ? (
          <MarkdownText source={version.body.trim()} />
        ) : (
          <p className="whitespace-pre-wrap break-words text-slate-600 dark:text-zinc-400">{preview.text}</p>
        )}
      </div>
    </li>
  );
}

/**
 * Previous versions of task notes (no `subtaskId`) or of one subtask's notes (CONTRACT "Notes history").
 * Collapsed by default; opening it fetches the list. Restore replaces the notes via the regular PATCH, which
 * saves the current text as a new version first, so a restore can itself be undone.
 */
export function NoteHistory({
  taskId,
  projectId,
  subtaskId,
  currentNotes,
  className = 'mt-2',
}: {
  taskId: string;
  projectId: string;
  subtaskId?: string;
  /** The notes as shown now (disables Restore of an identical version). */
  currentNotes: string | null;
  /** Outer spacing (the subtask details container already spaces its children). */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [restoring, setRestoring] = useState<NoteVersion | null>(null);
  const listId = useId();
  const now = useTick(30_000);
  const versions = useNoteVersions(taskId, subtaskId, open);
  const updateTask = useUpdateTask();
  const updateSubtask = useUpdateSubtask();
  const mutation = subtaskId ? updateSubtask : updateTask;

  const restore = () => {
    if (!restoring) return;
    const notes = restoring.body;
    const done = { onSuccess: () => setRestoring(null) };
    if (subtaskId) updateSubtask.mutate({ id: subtaskId, taskId, projectId, patch: { notes } }, done);
    else updateTask.mutate({ id: taskId, projectId, patch: { notes } }, done);
  };

  const list = versions.data ?? [];
  return (
    <div className={className}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className={smallBtn}
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((v) => !v)}
          title={open ? 'Hide earlier versions of the notes' : 'Show earlier versions of the notes'}
        >
          {open ? 'Hide history' : 'History'}
          {open && versions.data ? <span className="ml-1 opacity-60">{list.length}</span> : null}
        </button>
        {open && list.length > 0 && <MarkdownToggle />}
      </div>
      {open && (
        <div
          id={listId}
          className="mt-2 rounded border border-slate-200 bg-slate-50 p-2 dark:border-zinc-700 dark:bg-zinc-800/50"
        >
          {versions.isPending ? (
            <p className="text-xs text-slate-500 dark:text-zinc-400">Loading...</p>
          ) : versions.error ? (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400">
              {versions.error.message}
            </p>
          ) : list.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-zinc-400">No earlier versions.</p>
          ) : (
            <ul className="divide-y divide-slate-200 dark:divide-zinc-700">
              {list.map((v) => (
                <VersionItem
                  key={v.id}
                  version={v}
                  now={now}
                  current={currentNotes}
                  restoring={mutation.isPending}
                  onRestore={(version) => {
                    mutation.reset();
                    setRestoring(version);
                  }}
                />
              ))}
            </ul>
          )}
        </div>
      )}
      <ConfirmDialog
        open={restoring !== null}
        title="Restore notes"
        confirmLabel="Restore"
        pendingLabel="Restoring..."
        danger={false}
        pending={mutation.isPending}
        error={mutation.error}
        onCancel={() => setRestoring(null)}
        onConfirm={restore}
      >
        {`Replace the current ${subtaskId ? 'subtask ' : ''}notes with the version from ${
          restoring ? new Date(restoring.createdAt).toLocaleString() : ''
        }? The current text is kept in the history, so this can be undone.`}
      </ConfirmDialog>
    </div>
  );
}
