import type { Status } from '@awm/shared';
import {
  type CollisionDetection,
  closestCorners,
  type DndContextProps,
  pointerWithin,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { COLUMN_PREFIX } from '@/components/board/KanbanColumn';
import { type BoardColumns, type CardMove, columnOf } from '@/lib/tasks/board';
import { STATUS_ORDER, statusLabel } from '@/lib/tasks/status';

/** Sends one board move (`POST /api/tasks/:id/move`, optimistic); `onSettled` runs when the request is done. */
export type SubmitMove = (move: CardMove, onSettled?: () => void) => void;

/** A move needs the unloaded rest of column `status`: load its next page and ask to `what` card `title` again. */
export type NeedMore = (status: Status, title: string, what: 'drop' | 'move') => void;

/** The column a dnd-kit id (card or column) belongs to. */
export function containerOf(cols: BoardColumns, id: UniqueIdentifier): Status | null {
  const s = String(id);
  if (s.startsWith(COLUMN_PREFIX)) {
    const status = s.slice(COLUMN_PREFIX.length) as Status;
    return (STATUS_ORDER as readonly Status[]).includes(status) ? status : null;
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

/**
 * Screen-reader instructions and announcements of the board drag (`DndContext accessibility`). `titleOf` names a
 * card, `statusOf` gives the column an id is in right now (the live drag order).
 */
export function boardAccessibility(
  titleOf: (id: UniqueIdentifier) => string,
  statusOf: (id: UniqueIdentifier) => Status | null,
): NonNullable<DndContextProps['accessibility']> {
  return {
    screenReaderInstructions: {
      draggable:
        'To pick up a task, press Space or Enter. Use the arrow keys to move it within or across columns, ' +
        'Space or Enter to drop, Escape to cancel. Alt plus an arrow key on a focused task moves it directly.',
    },
    announcements: {
      onDragStart: ({ active }) => `Picked up task "${titleOf(active.id)}".`,
      onDragOver: ({ active, over }) => {
        const s = over ? statusOf(over.id) : null;
        return s ? `Task "${titleOf(active.id)}" is over ${statusLabel(s)}.` : undefined;
      },
      onDragEnd: ({ active, over }) => {
        const s = over ? statusOf(active.id) : null;
        return s ? `Dropped task "${titleOf(active.id)}" in ${statusLabel(s)}.` : 'Dropped.';
      },
      onDragCancel: ({ active }) => `Cancelled; task "${titleOf(active.id)}" returned to its place.`,
    },
  };
}
