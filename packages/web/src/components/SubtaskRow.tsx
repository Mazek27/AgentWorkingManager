import { useState } from 'react';
import type { Status, Subtask } from '@awm/shared';
import { statusLabel } from '../lib/format';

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

export function SubtaskRow({
  subtask,
  onStatusChange,
  onDelete,
}: {
  subtask: Subtask;
  onStatusChange: (status: Status) => void;
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { status } = subtask;
  const blocked = status === 'blocked';

  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onStatusChange(NEXT[status])}
          title={`${statusLabel(status)} - click for ${statusLabel(NEXT[status])}`}
          aria-label={`Status: ${statusLabel(status)}. Click to change.`}
          className={`flex size-5 shrink-0 items-center justify-center rounded border text-xs font-bold leading-none ${MARK_CLASSES[status]}`}
        >
          {MARK[status] || ' '}
        </button>
        <span
          className={`min-w-0 flex-1 break-words text-sm ${status === 'done' ? 'text-slate-400 line-through dark:text-zinc-500' : ''}`}
        >
          {subtask.title}
        </span>
        <span className="hidden text-xs text-slate-400 sm:inline dark:text-zinc-500">
          {statusLabel(status)}
        </span>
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
          className="rounded px-1.5 py-0.5 text-xs text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950"
          title="Delete subtask"
          aria-label="Delete subtask"
        >
          x
        </button>
      </div>
      {subtask.notes && (
        <div className="mt-1 pl-7">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs text-blue-600 hover:underline dark:text-blue-400"
          >
            {expanded ? 'Hide notes' : 'Show notes'}
          </button>
          {expanded && (
            <p className="mt-1 whitespace-pre-wrap break-words rounded bg-slate-50 p-2 text-xs text-slate-700 dark:bg-zinc-800 dark:text-zinc-300">
              {subtask.notes.trim()}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
