import type { PointerEvent } from 'react';
import { Link } from 'react-router';
import type { TaskWithCounts } from '@awm/shared';
import { StatusBadge } from '@/components/common/StatusBadge';
import { Card } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { taskHref } from '@/lib/hrefs';
import { cn } from '@/lib/utils';

export interface UnlinkedTasksProps {
  tasks: readonly TaskWithCounts[];
  /** The task under the pointer while a new dependency is dragged (highlighted as the drop target). */
  dropTarget?: string | null;
  /** Pointer down on a row's drag handle (the page's `useEdgeDrag().start`). */
  onHandlePointerDown?: (id: string, e: PointerEvent<HTMLSpanElement>) => void;
}

/**
 * The Graph tab's "Unlinked tasks" card: shown tasks without any dependency, each a link to its task page. Every row
 * is also a drag source (the handle on its right) and a drop target (`data-node-id`), so the first dependency between
 * two such tasks, or to a graph node, can be drawn here too.
 */
export function UnlinkedTasks({ tasks, dropTarget = null, onHandlePointerDown }: UnlinkedTasksProps) {
  return (
    <Card as="section" aria-labelledby="graph-unlinked" className="flex flex-col">
      <h2 id="graph-unlinked" className="px-4 pt-3 pb-2 text-sm font-semibold">
        Unlinked tasks
      </h2>
      <ul className="divide-y divide-divider border-t border-divider">
        {tasks.map((t) => (
          <li key={t.id} data-node-id={t.id} className={cn('flex items-center gap-2 pr-4', dropTarget === t.id && 'bg-accent-row ring-2 ring-accent ring-inset')}>
            <Link to={taskHref(t)} className="flex min-w-0 flex-1 items-center gap-3 px-4 py-2 text-sm hover:bg-bg">
              <StatusBadge status={t.status} />
              <span className="min-w-0 truncate">{t.title}</span>
            </Link>
            <Tip content="Drag to another task to make it wait for this one" side="left">
              <span
                data-handle={t.id}
                aria-label="Drag to make another task wait for this one"
                className="size-3 shrink-0 cursor-crosshair touch-none rounded-full border-[1.5px] border-muted bg-surface hover:border-accent hover:bg-accent"
                onPointerDown={(e) => onHandlePointerDown?.(t.id, e)}
              />
            </Tip>
          </li>
        ))}
      </ul>
    </Card>
  );
}
