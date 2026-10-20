import type { PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

/** The task (`data-node-id`: a graph node or an unlinked-task row) an element belongs to, else null. */
export function nodeIdAt(el: Pick<Element, 'closest'> | null): string | null {
  return el?.closest('[data-node-id]')?.getAttribute('data-node-id') ?? null;
}

/** A pointer that moved less than this (px) from the handle is a click, not a drag: nothing happens. */
export const DRAG_MIN_PX = 4;

/** A drag in progress, in viewport (client) coordinates. */
export interface EdgeDrag {
  from: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** The task under the pointer (a possible drop target, never `from`), else null. */
  over: string | null;
}

/** Where a drag ended: on another task (`to`), or nowhere / a click without movement (null). */
export function dropTarget(drag: EdgeDrag, end: { x: number; y: number }, overId: string | null): string | null {
  if (Math.hypot(end.x - drag.x1, end.y - drag.y1) < DRAG_MIN_PX) return null;
  return overId === drag.from ? null : overId;
}

/**
 * Drag a new dependency out of a task's handle onto another task, anywhere on the page: graph nodes and the
 * unlinked-task rows are both sources (`start` from their handle's pointer down) and targets (any element with
 * `data-node-id`, found under the pointer). While dragging, `drag` follows the pointer in client coordinates (drawn
 * by `DragLine`); pointer up over a task calls `onDrop(from, to)`. Up elsewhere, a click without movement, pointer
 * cancel or `cancel()` end it without a drop.
 */
export function useEdgeDrag(onDrop: (from: string, to: string) => void) {
  const [drag, setDrag] = useState<EdgeDrag | null>(null);
  const current = useRef<EdgeDrag | null>(null);
  const latestDrop = useRef(onDrop);
  latestDrop.current = onDrop;

  const update = useCallback((next: EdgeDrag | null) => {
    current.current = next;
    setDrag(next);
  }, []);
  const cancel = useCallback(() => update(null), [update]);

  const start = useCallback(
    (from: string, e: ReactPointerEvent<Element>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const box = e.currentTarget.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      update({ from, x1: x, y1: y, x2: x, y2: y, over: null });
    },
    [update],
  );

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const overAt = (e: PointerEvent, from: string) => {
      const id = nodeIdAt(document.elementFromPoint(e.clientX, e.clientY));
      return id === from ? null : id;
    };
    const onMove = (e: PointerEvent) => {
      const d = current.current;
      if (d) update({ ...d, x2: e.clientX, y2: e.clientY, over: overAt(e, d.from) });
    };
    const onUp = (e: PointerEvent) => {
      const d = current.current;
      update(null);
      if (!d) return;
      const to = dropTarget(
        d,
        { x: e.clientX, y: e.clientY },
        nodeIdAt(document.elementFromPoint(e.clientX, e.clientY)),
      );
      if (to) latestDrop.current(d.from, to);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cancel);
    };
  }, [dragging, update, cancel]);

  return { drag, start, cancel };
}
