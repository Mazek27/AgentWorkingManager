import { memo, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { Link } from 'react-router';
import type { TaskWithCounts } from '@awm/shared';
import { StatusBadge } from '@/components/common/StatusBadge';
import { Card } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { handleKeyLabel, handleTip, pickLabel } from '@/lib/tasks/graphLayout';
import { taskHref } from '@/lib/nav/hrefs';
import { cn } from '@/lib/utils';

export interface UnlinkedTasksProps {
  tasks: readonly TaskWithCounts[];
  /** The task under the pointer while a new dependency is dragged (highlighted as the drop target). */
  dropTarget?: string | null;
  /** Pointer down on a row's drag handle (the page's `useEdgeDrag().start`). */
  onHandlePointerDown?: (id: string, e: PointerEvent<HTMLSpanElement>) => void;
  /** The prerequisite picked with the keyboard: a row link then picks the dependent instead of navigating. */
  pickFrom?: string | null;
  /** Enter / Space on a handle, or activating a row while `pickFrom` is set (the page's keyboard connect). */
  onPick?: (id: string) => void;
}

/**
 * The Graph tab's "Unlinked tasks" card: shown tasks without any dependency, each a link to its task page. Every row
 * is also a drag source (the handle on its right) and a drop target (`data-node-id`), so the first dependency between
 * two such tasks, or to a graph node, can be drawn here too. The handle is a button for the keyboard path as well
 * (Enter picks the prerequisite, then Enter on a task picks the dependent; see `keyConnectStep`).
 */
function UnlinkedTasksView({ tasks, dropTarget = null, onHandlePointerDown, pickFrom = null, onPick }: UnlinkedTasksProps) {
  const onRowClick = (id: string, e: MouseEvent<HTMLAnchorElement>) => {
    if (pickFrom === null || pickFrom === id) return;
    e.preventDefault();
    onPick?.(id);
  };
  const onHandleKeyDown = (id: string, e: KeyboardEvent<HTMLSpanElement>) => {
    // Esc on a focused handle: its tooltip swallows the page's Esc, so cancel the pick here (see `GraphNode`).
    if (e.key === 'Escape' && pickFrom !== null) {
      onPick?.(pickFrom);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onPick?.(id);
  };
  return (
    <Card as="section" aria-labelledby="graph-unlinked" className="flex flex-col">
      <h2 id="graph-unlinked" className="px-4 pt-3 pb-2 text-sm font-semibold">
        Unlinked tasks
      </h2>
      <ul className="divide-y divide-divider border-t border-divider">
        {tasks.map((t) => (
          <li key={t.id} data-node-id={t.id} className={cn('flex items-center gap-2 pr-4', (dropTarget === t.id || pickFrom === t.id) && 'bg-accent-row ring-2 ring-accent ring-inset')}>
            <Link
              to={taskHref(t)}
              onClick={(e) => onRowClick(t.id, e)}
              aria-label={pickFrom !== null && pickFrom !== t.id ? `${t.title}, ${pickLabel(pickFrom)}` : undefined}
              className="flex min-w-0 flex-1 items-center gap-3 px-4 py-2 text-sm hover:bg-bg">
              <StatusBadge status={t.status} />
              <span className="min-w-0 truncate">{t.title}</span>
            </Link>
            <Tip content={handleTip} side="left">
              <span
                data-handle={t.id}
                role="button"
                tabIndex={0}
                aria-pressed={pickFrom === t.id}
                aria-label={handleKeyLabel(t.id, pickFrom === t.id)}
                className={cn(
                  'size-3 shrink-0 cursor-crosshair touch-none rounded-full border-[1.5px] outline-none hover:border-accent hover:bg-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1',
                  pickFrom === t.id ? 'border-accent bg-accent' : 'border-muted bg-surface',
                )}
                onPointerDown={(e) => onHandlePointerDown?.(t.id, e)}
                onKeyDown={(e) => onHandleKeyDown(t.id, e)}
              />
            </Tip>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export const UnlinkedTasks = memo(UnlinkedTasksView);
