import type { EdgeDrag } from '@/hooks/useEdgeDrag';

/**
 * The line of a dependency being dragged (handle -> pointer), on a fixed full-viewport SVG above the page, so a drag
 * can run between the graph and the unlinked-task list. Nothing without a drag.
 */
export function DragLine({ drag }: { drag: EdgeDrag | null }) {
  if (!drag) return null;
  return (
    <svg aria-hidden="true" data-drag-line className="pointer-events-none fixed inset-0 z-50 h-full w-full">
      <line
        x1={drag.x1}
        y1={drag.y1}
        x2={drag.x2}
        y2={drag.y2}
        strokeWidth={2}
        strokeDasharray="6 4"
        className="stroke-accent"
      />
      <circle cx={drag.x2} cy={drag.y2} r={4} className="fill-accent" />
    </svg>
  );
}
