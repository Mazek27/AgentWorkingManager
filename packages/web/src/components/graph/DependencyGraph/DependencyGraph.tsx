import { memo, type PointerEvent } from 'react';
import { GraphNodeCard } from '@/components/graph/GraphNodeCard';
import type { GraphLayout } from '@/lib/tasks/graphLayout';

const ARROW = 'awm-graph-arrow';
const ARROW_BLOCKED = 'awm-graph-arrow-blocked';

/** Small arrowhead (6 x 9 px in user space, whatever the stroke width), tip on the end of the path. */
function Arrowhead({ id, className }: { id: string; className: string }) {
  return (
    <marker
      id={id}
      viewBox="0 0 6 9"
      refX={6}
      refY={4.5}
      markerWidth={6}
      markerHeight={9}
      markerUnits="userSpaceOnUse"
      orient="auto-start-reverse"
    >
      <path d="M0 0l6 4.5L0 9z" className={className} />
    </marker>
  );
}

export interface DependencyGraphProps {
  layout: GraphLayout;
  /** The task under the pointer while a new dependency is dragged (highlighted as the drop target). */
  dropTarget?: string | null;
  /** Pointer down on a node's drag handle (the page's `useEdgeDrag().start`). */
  onHandlePointerDown?: (id: string, e: PointerEvent<HTMLElement>) => void;
  /** The prerequisite picked with the keyboard (see `GraphNodeCard`). */
  pickFrom?: string | null;
  /** The picked prerequisite's task key (read out instead of its id). */
  pickFromKey?: string | null;
  /** Keyboard pick on a node or its handle (the page's keyboard connect). */
  onPick?: (id: string) => void;
}

/**
 * The dependency graph, drawn 1:1 in a scrolling box: a `data-graph` group (named "Dependency graph") sized to the
 * layout, with a decorative SVG edge layer under the HTML node cards (`GraphNodeCard`, absolutely positioned; the page
 * owns the drag, see `useEdgeDrag`). Edges run prerequisite -> dependent with small arrowheads, grey, red along a
 * blocked chain (`blockedChain`), dashed for an unplaced cycle. Task relations are drawn first, under the dependency
 * edges: `relates` dashed without an arrow, `duplicates` dotted with an arrow to the original.
 */
function DependencyGraphView({
  layout,
  dropTarget = null,
  onHandlePointerDown,
  pickFrom = null,
  pickFromKey = null,
  onPick,
}: DependencyGraphProps) {
  return (
    <div className="overflow-auto">
      <div
        role="group"
        aria-label={layout.relationEdges.length ? 'Dependency graph with relations' : 'Dependency graph'}
        data-graph=""
        className="relative select-none"
        style={{ width: layout.width, height: layout.height }}
      >
        <svg
          aria-hidden="true"
          width={layout.width}
          height={layout.height}
          className="pointer-events-none absolute inset-0 block"
        >
          <defs>
            <Arrowhead id={ARROW} className="fill-dot-idle" />
            <Arrowhead id={ARROW_BLOCKED} className="fill-red" />
          </defs>
          {layout.relationEdges.length > 0 && (
            <g fill="none">
              {layout.relationEdges.map((r) => (
                <path
                  key={`${r.kind}:${r.from}->${r.to}`}
                  data-relation={`${r.from}->${r.to}`}
                  data-kind={r.kind}
                  d={r.path}
                  strokeWidth={1.25}
                  strokeDasharray={r.kind === 'duplicates' ? '1 3' : '4 3'}
                  strokeLinecap={r.kind === 'duplicates' ? 'round' : undefined}
                  markerEnd={r.kind === 'duplicates' ? `url(#${ARROW})` : undefined}
                  className="stroke-muted"
                />
              ))}
            </g>
          )}
          <g fill="none">
            {layout.edges.map((e) => (
              <path
                key={`${e.from}->${e.to}`}
                data-edge={`${e.from}->${e.to}`}
                data-critical={e.critical || undefined}
                data-blocked={e.blockedChain || undefined}
                d={e.path}
                strokeWidth={1.5}
                strokeDasharray={e.broken ? '4 3' : undefined}
                markerEnd={`url(#${e.blockedChain ? ARROW_BLOCKED : ARROW})`}
                className={e.blockedChain ? 'stroke-red' : 'stroke-dot-idle'}
              />
            ))}
          </g>
        </svg>
        {layout.nodes.map((n) => (
          <GraphNodeCard
            key={n.id}
            node={n}
            dropTarget={dropTarget === n.id}
            onHandlePointerDown={onHandlePointerDown}
            pickFrom={pickFrom}
            pickFromKey={pickFromKey}
            onPick={onPick}
          />
        ))}
      </div>
    </div>
  );
}

export const DependencyGraph = memo(DependencyGraphView);
