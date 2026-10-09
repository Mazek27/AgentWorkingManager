import { useCallback, useState } from 'react';
import type { PointerEvent, RefObject } from 'react';

/** The task node (`data-node-id`) an element belongs to, else null. */
export function nodeIdAt(el: Pick<Element, 'closest'> | null): string | null {
  return el?.closest('[data-node-id]')?.getAttribute('data-node-id') ?? null;
}

/** A pointer that moved less than this (px) from the handle is a click, not a drag: nothing happens. */
export const DRAG_MIN_PX = 4;

export interface EdgeDrag {
  from: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** The node under the pointer (a possible drop target), else null. */
  over: string | null;
}

/**
 * Drag a new edge out of a node's handle: `start` on pointer down (captures the pointer on the SVG), a temporary
 * line follows the pointer (`drag`, in SVG coordinates: the SVG is drawn 1:1 without a viewBox), and pointer up over
 * another node calls `onDrop(from, to)`. Up elsewhere, a click without movement, pointer cancel or `cancel()` end it
 * without a drop.
 */
export function useEdgeDrag(svgRef: RefObject<SVGSVGElement | null>, onDrop: (from: string, to: string) => void) {
  const [drag, setDrag] = useState<EdgeDrag | null>(null);

  const point = (e: PointerEvent) => {
    const box = svgRef.current!.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  const overAt = (e: PointerEvent) => nodeIdAt(document.elementFromPoint(e.clientX, e.clientY));

  const start = (from: string, origin: { x: number; y: number }, e: PointerEvent<SVGElement>) => {
    if (e.button !== 0 || !svgRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    svgRef.current.setPointerCapture(e.pointerId);
    setDrag({ from, x1: origin.x, y1: origin.y, x2: origin.x, y2: origin.y, over: null });
  };

  const move = (e: PointerEvent<SVGSVGElement>) => {
    if (!drag) return;
    const p = point(e);
    setDrag({ ...drag, x2: p.x, y2: p.y, over: overAt(e) });
  };

  const end = (e: PointerEvent<SVGSVGElement>) => {
    if (!drag) return;
    setDrag(null);
    const p = point(e);
    if (Math.hypot(p.x - drag.x1, p.y - drag.y1) < DRAG_MIN_PX) return;
    const to = overAt(e);
    if (to) onDrop(drag.from, to);
  };

  const cancel = useCallback(() => setDrag(null), []);

  return {
    drag,
    start,
    cancel,
    /** Spread on the `<svg>`. */
    svgHandlers: { onPointerMove: move, onPointerUp: end, onPointerCancel: cancel },
  };
}
