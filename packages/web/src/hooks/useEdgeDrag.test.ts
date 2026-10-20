import { describe, expect, it } from 'vitest';
import { DRAG_MIN_PX, dropTarget, type EdgeDrag, nodeIdAt } from './useEdgeDrag';

describe('nodeIdAt', () => {
  const el = (id: string | null) => ({
    closest: (sel: string) =>
      sel === '[data-node-id]' && id
        ? ({ getAttribute: (a: string) => (a === 'data-node-id' ? id : null) } as unknown as Element)
        : null,
  });

  it('finds the task an element belongs to (graph node or unlinked row)', () => {
    expect(nodeIdAt(el('b'))).toBe('b');
    expect(nodeIdAt(el(null))).toBeNull();
    expect(nodeIdAt(null)).toBeNull();
  });
});

describe('dropTarget', () => {
  const drag: EdgeDrag = { from: 'a', x1: 100, y1: 100, x2: 100, y2: 100, over: null };

  it('is the task under the pointer after a real drag', () => {
    expect(dropTarget(drag, { x: 300, y: 140 }, 'b')).toBe('b');
    expect(dropTarget(drag, { x: 300, y: 140 }, null)).toBeNull();
  });

  it('treats a drop back on the source task as a cancel', () => {
    expect(dropTarget(drag, { x: 300, y: 140 }, 'a')).toBeNull();
  });

  it('ignores a click without movement', () => {
    expect(dropTarget(drag, { x: 100 + DRAG_MIN_PX - 1, y: 100 }, 'b')).toBeNull();
  });
});
