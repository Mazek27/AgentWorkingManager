import type { Status } from '@awm/shared';
import { closestCorners, pointerWithin, type CollisionDetection, type UniqueIdentifier } from '@dnd-kit/core';
import { COLUMN_PREFIX } from '@/components/board/KanbanColumn';
import { columnOf, type BoardColumns } from '@/lib/board';
import { STATUS_ORDER } from '@/lib/status';

/** The column a dnd-kit id (card or column) belongs to. */
export function containerOf(cols: BoardColumns, id: UniqueIdentifier): Status | null {
  const s = String(id);
  if (s.startsWith(COLUMN_PREFIX)) {
    const status = s.slice(COLUMN_PREFIX.length) as Status;
    return STATUS_ORDER.includes(status) ? status : null;
  }
  return columnOf(cols, s);
}

/** Cards under the pointer win over their column; the keyboard sensor (no pointer) uses the closest corners. */
export const collisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (hits.length === 0) return closestCorners(args);
  const cards = hits.filter((c) => !String(c.id).startsWith(COLUMN_PREFIX));
  return cards.length > 0 ? cards : hits;
};
