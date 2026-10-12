import { memo, type PointerEvent } from 'react';
import { GraphNode } from '@/components/graph/GraphNode';
import type { GraphLayout } from '@/lib/tasks/graphLayout';

const ARROW = 'awm-graph-arrow';
const ARROW_CRITICAL = 'awm-graph-arrow-critical';

export interface DependencyGraphProps {
  layout: GraphLayout;
  /** The task under the pointer while a new dependency is dragged (highlighted as the drop target). */
  dropTarget?: string | null;
  /** Pointer down on a node's drag handle (the page's `useEdgeDrag().start`). */
  onHandlePointerDown?: (id: string, e: PointerEvent<SVGCircleElement>) => void;
  /** The prerequisite picked with the keyboard (see `GraphNode`). */
  pickFrom?: string | null;
  /** Keyboard pick on a node or its handle (the page's keyboard connect). */
  onPick?: (id: string) => void;
}

/**
 * The dependency graph as one SVG (`role="img"`), drawn 1:1 in a scrolling box sized to the layout: edges
 * (prerequisite -> dependent, arrowheads; critical ones thicker, edges of an unplaced cycle dashed), then the nodes
 * with their drag handles (the page owns the drag, see `useEdgeDrag`).
 */
function DependencyGraphView({ layout, dropTarget = null, onHandlePointerDown, pickFrom = null, onPick }: DependencyGraphProps) {
  return (
    <div className="overflow-auto">
      <svg role="img" aria-label="Dependency graph" width={layout.width} height={layout.height} className="block select-none">
        <defs>
          <marker id={ARROW} viewBox="0 0 10 10" refX={10} refY={5} markerWidth={7} markerHeight={7} orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="fill-col-todo" />
          </marker>
          <marker id={ARROW_CRITICAL} viewBox="0 0 10 10" refX={10} refY={5} markerWidth={5} markerHeight={5} orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="fill-fg" />
          </marker>
        </defs>
        <g fill="none">
          {layout.edges.map((e) => (
            <path
              key={`${e.from}->${e.to}`}
              data-edge={`${e.from}->${e.to}`}
              data-critical={e.critical || undefined}
              d={e.path}
              strokeWidth={e.critical ? 2.5 : 1.25}
              strokeDasharray={e.broken ? '4 3' : undefined}
              markerEnd={`url(#${e.critical ? ARROW_CRITICAL : ARROW})`}
              className={e.critical ? 'stroke-fg' : 'stroke-col-todo'}
            />
          ))}
        </g>
        {layout.nodes.map((n) => (
          <GraphNode
            key={n.id}
            node={n}
            dropTarget={dropTarget === n.id}
            onHandlePointerDown={onHandlePointerDown}
            pickFrom={pickFrom}
            onPick={onPick}
          />
        ))}
      </svg>
    </div>
  );
}

export const DependencyGraph = memo(DependencyGraphView);
