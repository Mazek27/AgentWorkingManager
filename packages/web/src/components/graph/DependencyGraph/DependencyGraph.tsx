import { useRef, useState } from 'react';
import type { TaskWithCounts } from '@awm/shared';
import { GraphNode } from '@/components/graph/GraphNode';
import { useHotkeys } from '@/hooks/useHotkeys';
import { NODE_H, NODE_W, connectProblem, type GraphLayout } from '@/lib/graphLayout';
import { cn } from '@/lib/utils';
import { useEdgeDrag } from './useEdgeDrag';

const ARROW = 'awm-graph-arrow';
const ARROW_CRITICAL = 'awm-graph-arrow-critical';

export interface DependencyGraphProps {
  layout: GraphLayout;
  /** Every task of the view (hidden done ones too): the connect checks walk their `blockedBy`. */
  tasks: readonly TaskWithCounts[];
  /** A dropped edge passed the client checks: make `to` wait for `from` (the page confirms and saves). */
  onConnect: (from: string, to: string) => void;
}

/**
 * The dependency graph as one SVG (`role="img"`), drawn 1:1 in a scrolling box sized to the layout: edges
 * (prerequisite -> dependent, arrowheads; critical ones thicker, edges of an unplaced cycle dashed), then the nodes.
 * Dragging from a node's handle onto another node proposes "the other one waits for this one": a problem found by
 * `connectProblem` shows inline (Esc clears it), otherwise `onConnect` asks for confirmation.
 */
export function DependencyGraph({ layout, tasks, onConnect }: DependencyGraphProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { drag, start, cancel, svgHandlers } = useEdgeDrag(svgRef, (from, to) => {
    const why = connectProblem(from, to, tasks);
    setProblem(why);
    if (!why) onConnect(from, to);
  });
  useHotkeys({
    Escape: () => {
      if (drag) cancel();
      else if (problem) setProblem(null);
      else return false;
    },
  });

  return (
    <div className="flex flex-col gap-2">
      {problem && (
        <p role="status" className="rounded-ctl border border-amber-chip bg-amber-chip px-3 py-2 text-sm text-amber-text">
          {problem}
        </p>
      )}
      <div className="overflow-auto">
        <svg
          ref={svgRef}
          role="img"
          aria-label="Dependency graph"
          width={layout.width}
          height={layout.height}
          className={cn('block select-none', drag && 'cursor-crosshair')}
          {...svgHandlers}
        >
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
              dropTarget={!!drag && drag.over === n.id && drag.from !== n.id}
              onHandlePointerDown={(id, e) => start(id, { x: n.x + NODE_W, y: n.y + NODE_H / 2 }, e)}
            />
          ))}
          {drag && (
            <line
              data-drag-line
              x1={drag.x1}
              y1={drag.y1}
              x2={drag.x2}
              y2={drag.y2}
              strokeWidth={2}
              strokeDasharray="6 4"
              markerEnd={`url(#${ARROW_CRITICAL})`}
              className="pointer-events-none stroke-accent"
            />
          )}
        </svg>
      </div>
    </div>
  );
}
