import { memo, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { useLinkClickHandler } from 'react-router';
import { StatusBadge } from '@/components/common/StatusBadge';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { NODE_H, NODE_W, fitLabel, handleKeyLabel, handleTip, pickLabel, type GraphNode as GraphNodeData } from '@/lib/tasks/graphLayout';
import { taskHref } from '@/lib/nav/hrefs';
import { STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/** Characters of the title that fit the node at 13px (the full title is in the `aria-label`). */
const TITLE_CHARS = 28;

/** "+N" marker text and tooltip: prerequisites that are not in this view. */
export function hiddenEdgesTip(n: number): string {
  return `${n} ${n === 1 ? 'prerequisite' : 'prerequisites'} outside this view`;
}

export interface GraphNodeProps {
  node: GraphNodeData;
  /** The pointer is over this node while dragging a new edge (accent border). */
  dropTarget?: boolean;
  /** Pointer down on the drag handle (right edge): starts a new edge from this task. */
  onHandlePointerDown?: (id: string, e: PointerEvent<SVGCircleElement>) => void;
  /** The prerequisite picked with the keyboard (Enter on a handle): the node then picks the dependent instead of navigating. */
  pickFrom?: string | null;
  /** Enter / Space on the handle, or activating the node while `pickFrom` is set (the page's keyboard connect). */
  onPick?: (id: string) => void;
}

/**
 * One task of the dependency graph (SVG, placed at `node.x / node.y`): a focusable link to the task page (client-side
 * navigation; Enter works too) with the status colours of `STATUS_STYLE` and a chip row (State status chip, Priority
 * square for P0 / P1, Data ring `N blocks`), bold + 2px border on the critical path,
 * outline rings for orphaned (red dashed) and needs input (purple; both = purple inside, red dashed outside), the
 * "+N" marker for dependencies outside the view, and the drag handle that makes another task wait for this one (a
 * button too: Enter picks this task as the prerequisite, then Enter on another node picks the dependent).
 */
function GraphNodeView({ node, dropTarget = false, onHandlePointerDown, pickFrom = null, onPick }: GraphNodeProps) {
  const { task, critical, hiddenEdges } = node;
  const href = taskHref(task);
  // React types every JSX `<a>` as an HTMLAnchorElement, the SVG one too; the handler only reads the mouse event.
  const onLinkClick = useLinkClickHandler(href);
  const picked = pickFrom === task.id;
  const picking = pickFrom !== null && !picked;
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!picking) return onLinkClick(e);
    e.preventDefault();
    onPick?.(task.id);
  };
  const onHandleKeyDown = (e: KeyboardEvent<SVGCircleElement>) => {
    // The focused handle's tooltip takes the page's Esc (Radix dismisses it and prevents the default), so the handle
    // cancels a running pick itself: picking the prerequisite again cancels (`keyConnectStep`).
    if (e.key === 'Escape' && pickFrom !== null) {
      onPick?.(pickFrom);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onPick?.(task.id);
  };
  const label = `${task.key ?? `#${task.id}`} ${task.title} (${statusLabel(task.status)})`;
  const style = STATUS_STYLE[task.status].graph;
  const needsInput = task.openQuestions > 0;
  const rings: Array<{ kind: 'needs-input' | 'orphaned'; offset: number }> = [];
  if (needsInput) rings.push({ kind: 'needs-input', offset: 4 });
  if (task.orphaned) rings.push({ kind: 'orphaned', offset: needsInput ? 8 : 4 });

  return (
    <g data-node-id={task.id} data-critical={critical || undefined} transform={`translate(${node.x} ${node.y})`}>
      {rings.map((r) => (
        <rect
          key={r.kind}
          data-outline={r.kind}
          x={-r.offset}
          y={-r.offset}
          width={NODE_W + 2 * r.offset}
          height={NODE_H + 2 * r.offset}
          rx={8 + r.offset}
          fill="none"
          strokeWidth={2}
          strokeDasharray={r.kind === 'orphaned' ? '5 3' : undefined}
          className={r.kind === 'orphaned' ? 'stroke-red' : 'stroke-purple'}
        />
      ))}
      <a
        href={href}
        onClick={onClick}
        aria-label={picking ? `${label}, ${pickLabel(pickFrom)}` : label}
        className="group cursor-pointer outline-none"
      >
        <rect
          width={NODE_W}
          height={NODE_H}
          rx={8}
          strokeWidth={critical || dropTarget || picked ? 2 : 1}
          className={cn(style.fill, dropTarget || picked ? 'stroke-accent' : style.stroke, 'group-hover:stroke-accent group-focus-visible:stroke-accent')}
        />
        <text x={12} y={23} aria-hidden="true" className={cn('fill-fg text-[13px]', critical && 'font-semibold')}>
          {task.key ? `${task.key} ` : ''}
          {fitLabel(task.title, task.key ? TITLE_CHARS - task.key.length - 1 : TITLE_CHARS)}
        </text>
        <foreignObject x={12} y={31} width={NODE_W - 24} height={20}>
          <div data-chips="" className="flex items-center gap-1 overflow-hidden">
            <StatusBadge status={task.status} />
            {(task.priority === 'p0' || task.priority === 'p1') && <PriorityBadge priority={task.priority} />}
            {node.blocks > 0 && (
              <Badge mono ring>
                {node.blocks} {node.blocks === 1 ? 'block' : 'blocks'}
              </Badge>
            )}
          </div>
        </foreignObject>
      </a>
      {hiddenEdges > 0 && (
        <Tip content={hiddenEdgesTip(hiddenEdges)}>
          <g role="img" aria-label={hiddenEdgesTip(hiddenEdges)} transform={`translate(${NODE_W - 34} 6)`}>
            <rect width={26} height={16} rx={8} className="fill-surface stroke-line-input" />
            <text x={13} y={11.5} textAnchor="middle" className="fill-muted text-[10px] font-semibold">
              +{hiddenEdges}
            </text>
          </g>
        </Tip>
      )}
      <Tip content={handleTip} side="right">
        <circle
          data-handle={task.id}
          role="button"
          tabIndex={0}
          aria-pressed={picked}
          aria-label={handleKeyLabel(task.id, picked)}
          cx={NODE_W}
          cy={NODE_H / 2}
          r={6}
          strokeWidth={1.5}
          className={cn(
            'cursor-crosshair touch-none outline-none hover:fill-accent hover:stroke-accent focus-visible:fill-accent focus-visible:stroke-accent',
            picked ? 'fill-accent stroke-accent' : 'fill-surface stroke-muted',
          )}
          onPointerDown={(e) => onHandlePointerDown?.(task.id, e)}
          onKeyDown={onHandleKeyDown}
        />
      </Tip>
    </g>
  );
}

/** Memoised: while a drag runs the page re-renders on every pointermove, the nodes only when their props change. */
export const GraphNode = memo(GraphNodeView);
