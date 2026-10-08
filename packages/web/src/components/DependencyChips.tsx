import { Link } from 'react-router';
import type { Status, TaskRef } from '@awm/shared';
import { statusLabel } from '../lib/format';

const DOT: Record<Status, string> = {
  todo: 'bg-col-todo',
  in_progress: 'bg-accent',
  done: 'bg-green',
  blocked: 'bg-amber-bar',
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
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-chip py-0.5 pl-2 pr-1 text-xs text-fg-body"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${DOT[t.status]}`} title={statusLabel(t.status)} />
          <Link to={`/projects/${projectId}/tasks/${t.id}`} className="truncate hover:underline">
            {t.title}
          </Link>
          <span className="sr-only">({statusLabel(t.status)})</span>
          {onRemove ? (
            <button
              type="button"
              className="rounded-full px-1 text-muted hover:bg-surface-muted hover:text-fg disabled:opacity-50"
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
