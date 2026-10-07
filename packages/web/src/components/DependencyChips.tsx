import { Link } from 'react-router';
import type { Status, TaskRef } from '@awm/shared';
import { statusLabel } from '../lib/format';

const DOT: Record<Status, string> = {
  todo: 'bg-slate-400 dark:bg-slate-500',
  in_progress: 'bg-blue-500',
  done: 'bg-emerald-500',
  blocked: 'bg-amber-500',
};

/**
 * Task references as linked chips (status-coloured dot + title). With `onRemove`, each chip gets an
 * accessible remove button.
 */
export function DependencyChips({
  tasks,
  projectId,
  onRemove,
  disabled = false,
}: {
  tasks: TaskRef[];
  projectId: string;
  onRemove?: (id: string) => void;
  disabled?: boolean;
}) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {tasks.map((t) => (
        <li
          key={t.id}
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-slate-100 py-0.5 pl-2 pr-1 text-xs text-slate-700 ring-1 ring-inset ring-slate-200 dark:bg-zinc-800 dark:text-zinc-200 dark:ring-zinc-700"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${DOT[t.status]}`} title={statusLabel(t.status)} />
          <Link to={`/projects/${projectId}/tasks/${t.id}`} className="truncate hover:underline">
            {t.title}
          </Link>
          <span className="sr-only">({statusLabel(t.status)})</span>
          {onRemove ? (
            <button
              type="button"
              className="rounded-full px-1 text-slate-500 hover:bg-slate-200 hover:text-slate-800 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
              aria-label={`Remove dependency ${t.title}`}
              disabled={disabled}
              onClick={() => onRemove(t.id)}
            >
              ×
            </button>
          ) : (
            <span className="w-1" />
          )}
        </li>
      ))}
    </ul>
  );
}
