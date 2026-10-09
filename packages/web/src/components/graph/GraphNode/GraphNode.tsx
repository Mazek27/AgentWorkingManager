import type { PointerEvent } from 'react';
import { useLinkClickHandler } from 'react-router';
import { Tip } from '@/components/ui/Tooltip';
import { NODE_H, NODE_W, fitLabel, type GraphNode as GraphNodeData } from '@/lib/graphLayout';
import { taskHref } from '@/lib/hrefs';
import { STATUS_STYLE, statusLabel } from '@/lib/status';
import { cn } from '@/lib/utils';

/** Characters of the title that fit the node at 13px (the full title is in the `aria-label`). */
const TITLE_CHARS = 28;

/** "+N" marker text and tooltip: dependencies whose other task is not in this view. */
export function hiddenEdgesTip(n: number): string {
  return `${n} ${n === 1 ? 'dependency' : 'dependencies'} outside this view`;
}

export interface GraphNodeProps {
  node: GraphNodeData;
  /** The pointer is over this node while dragging a new edge (accent border). */
  dropTarget?: boolean;
  /** Pointer down on the drag handle (right edge): starts a new edge from this task. */
  onHandlePointerDown?: (id: string, e: PointerEvent<SVGCircleElement>) => void;
}

/**
 * One task of the dependency graph (SVG, placed at `node.x / node.y`): a focusable link to the task page (client-side
 * navigation; Enter works too) with the status colours of `STATUS_STYLE`, bold + 2px border on the critical path,
 * outline rings for orphaned (red dashed) and needs input (purple; both = purple inside, red dashed outside), the
 * "+N" marker for dependencies outside the view, and the drag handle that makes another task wait for this one.
 */
export function GraphNode({ node, dropTarget = false, onHandlePointerDown }: GraphNodeProps) {
  const { task, critical, hiddenEdges } = node;
  const href = taskHref(task);
  // React types every JSX `<a>` as an HTMLAnchorElement, the SVG one too; the handler only reads the mouse event.
  const onClick = useLinkClickHandler(href);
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
        aria-label={`#${task.id} ${task.title} (${statusLabel(task.status)})`}
        className="group cursor-pointer outline-none"
      >
        <rect
          width={NODE_W}
          height={NODE_H}
          rx={8}
          strokeWidth={critical || dropTarget ? 2 : 1}
          className={cn(style.fill, dropTarget ? 'stroke-accent' : style.stroke, 'group-hover:stroke-accent group-focus-visible:stroke-accent')}
        />
        <text x={12} y={23} aria-hidden="true" className={cn('fill-fg text-[13px]', critical && 'font-semibold')}>
          {fitLabel(task.title, TITLE_CHARS)}
        </text>
        <text x={12} y={42} aria-hidden="true" className={cn('text-[11px]', style.text)}>
          {statusLabel(task.status)}
          {task.assignedAgent ? ` · ${fitLabel(task.assignedAgent.name, 18)}` : ''}
        </text>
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
      <Tip content="Drag to another task to make it wait for this one" side="right">
        <circle
          data-handle={task.id}
          aria-label="Drag to make another task wait for this one"
          cx={NODE_W}
          cy={NODE_H / 2}
          r={6}
          strokeWidth={1.5}
          className="cursor-crosshair touch-none fill-surface stroke-muted hover:fill-accent hover:stroke-accent"
          onPointerDown={(e) => onHandlePointerDown?.(task.id, e)}
        />
      </Tip>
    </g>
  );
}
