import type { TaskGraphNode } from '@awm/shared';
import { type KeyboardEvent, type MouseEvent, memo, type PointerEvent, useState } from 'react';
import { Link } from 'react-router';
import { StatusBadge } from '@/components/common/StatusBadge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { taskHref } from '@/lib/nav/hrefs';
import { handleKeyLabel, handleTip, pickLabel } from '@/lib/tasks/graphLayout';
import { cn } from '@/lib/utils';

/** Rows shown before "Show all". */
export const UNLINKED_CAP = 8;

export interface UnlinkedTasksProps {
  tasks: readonly TaskGraphNode[];
  /** The task under the pointer while a new dependency is dragged (highlighted as the drop target). */
  dropTarget?: string | null;
  /** Pointer down on a row's drag handle (the page's `useEdgeDrag().start`). */
  onHandlePointerDown?: (id: string, e: PointerEvent<HTMLSpanElement>) => void;
  /** The prerequisite picked with the keyboard: a row link then picks the dependent instead of navigating. */
  pickFrom?: string | null;
  /** The picked prerequisite's task key (read out instead of its id). */
  pickFromKey?: string | null;
  /** Enter / Space on a handle, or activating a row while `pickFrom` is set (the page's keyboard connect). */
  onPick?: (id: string) => void;
}

/**
 * The Graph tab's "Unlinked tasks" card: shown tasks without any dependency, each a link to its task page. Every row
 * is also a drag source (the handle on its right) and a drop target (`data-node-id`), so the first dependency between
 * two such tasks, or to a graph node, can be drawn here too. The handle is a button for the keyboard path as well
 * (Enter picks the prerequisite, then Enter on a task picks the dependent; see `keyConnectStep`).
 */
function UnlinkedTasksView({
  tasks,
  dropTarget = null,
  onHandlePointerDown,
  pickFrom = null,
  pickFromKey = null,
  onPick,
}: UnlinkedTasksProps) {
  const [expanded, setExpanded] = useState(false);
  const capped = !expanded && tasks.length > UNLINKED_CAP;
  // A picked prerequisite stays rendered even beyond the cap, so the pick (and focus) is not lost.
  const shown = capped ? tasks.filter((t, i) => i < UNLINKED_CAP || t.id === pickFrom) : tasks;
  const onRowClick = (id: string, e: MouseEvent<HTMLAnchorElement>) => {
    if (pickFrom === null || pickFrom === id) return;
    e.preventDefault();
    onPick?.(id);
  };
  const onHandleKeyDown = (id: string, e: KeyboardEvent<HTMLSpanElement>) => {
    // Esc on a focused handle: its tooltip swallows the page's Esc, so cancel the pick here (see `GraphNodeCard`).
    if (e.key === 'Escape' && pickFrom !== null) {
      onPick?.(pickFrom);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onPick?.(id);
  };
  return (
    <Card as="section" aria-labelledby="graph-unlinked" className="flex flex-col px-4 pt-2.5 pb-1.5">
      <div className="flex items-baseline gap-2">
        <h2 id="graph-unlinked" className="text-[13px] font-bold">
          Unlinked tasks
        </h2>
        <span className="font-mono text-[11px] font-normal text-muted">
          {shown.length} of {tasks.length}
        </span>
      </div>
      <ul className="grid grid-cols-1 gap-x-7 sm:grid-cols-2">
        {shown.map((t) => (
          <li
            key={t.id}
            data-node-id={t.id}
            className={cn(
              'flex items-center gap-2 border-b border-divider py-1.5 last:border-b-0 sm:nth-last-2:odd:border-b-0',
              (dropTarget === t.id || pickFrom === t.id) && 'bg-accent-row ring-2 ring-accent ring-inset',
            )}
          >
            <Link
              to={taskHref(t)}
              onClick={(e) => onRowClick(t.id, e)}
              aria-label={
                pickFrom !== null && pickFrom !== t.id ? `${t.title}, ${pickLabel(pickFrom, pickFromKey)}` : undefined
              }
              className="flex min-w-0 flex-1 items-center gap-2 text-[13px]"
            >
              <StatusBadge status={t.status} />
              <span className="min-w-0 truncate">{t.title}</span>
            </Link>
            <Tip content={handleTip} side="left">
              <span
                data-handle={t.id}
                role="button"
                tabIndex={0}
                aria-pressed={pickFrom === t.id}
                aria-label={handleKeyLabel(t.id, pickFrom === t.id, t.key)}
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
      {tasks.length > UNLINKED_CAP && (
        <div className="py-1">
          <Button variant="link" type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Show less' : 'Show all'}
          </Button>
        </div>
      )}
    </Card>
  );
}

export const UnlinkedTasks = memo(UnlinkedTasksView);
