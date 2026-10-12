import { useRef, useState } from 'react';
import {
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DndContextProps,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { arrayMove, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import type { TaskWithCounts } from '@awm/shared';
import { COLUMN_PREFIX } from '@/components/board/KanbanColumn';
import { boardMove, columnOf, placeIn, safeDrop, type BoardColumns, type IsPartial } from '@/lib/tasks/board';
import { boardAccessibility, collisionDetection, containerOf, type NeedMore, type SubmitMove } from './dnd';

/** Local board order while a drag runs (and until the optimistic update of the drop lands in `base`). */
interface Override {
  base: TaskWithCounts[];
  columns: BoardColumns;
}

/**
 * The dnd-kit side of the board: sensors (pointer with a 4px threshold, keyboard), the live column order while a
 * card is dragged (a card crossing into another column moves there right away, so that column makes room), the
 * drop (`boardMove` from the order at drag start to the dropped order, made safe for partly loaded columns by
 * `safeDrop`, sent with `submit`; a drop that needs a column's unloaded rest calls `onNeedMore`) and the
 * screen-reader announcements. The dropped order is held until the optimistic cache update replaces `tasks`. Spread `dndProps`
 * on `DndContext`; `dragging` is true from drag start to drop / cancel.
 */
export function useBoardDrag({
  tasks,
  grouped,
  titleOf,
  submit,
  onStart,
  isPartial,
  onNeedMore,
}: {
  tasks: TaskWithCounts[];
  /** `groupByStatus(tasks)`. */
  grouped: BoardColumns;
  titleOf: (id: UniqueIdentifier) => string;
  submit: SubmitMove;
  /** Called when a drag starts (clears a previous move error). */
  onStart: () => void;
  /** Columns with more pages to load. */
  isPartial: IsPartial;
  onNeedMore: NeedMore;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [override, setOverride] = useState<Override | null>(null);
  const originRef = useRef<BoardColumns | null>(null);

  const columns = override && (activeId || override.base === tasks) ? override.columns : grouped;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  const dragging = useRef(false);
  dragging.current = activeId !== null;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const onDragStart = ({ active }: DragStartEvent) => {
    dragging.current = true;
    onStart();
    originRef.current = grouped;
    setOverride({ base: tasks, columns: grouped });
    setActiveId(String(active.id));
  };

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over) return;
    setOverride((prev) => {
      if (!prev) return prev;
      const cols = prev.columns;
      const from = containerOf(cols, active.id);
      const to = containerOf(cols, over.id);
      if (!from || !to || from === to) return prev;
      const overIds = cols[to];
      const overIndex = overIds.indexOf(String(over.id));
      let index = overIds.length;
      if (overIndex >= 0) {
        const dragged = active.rect.current.translated;
        const below = dragged ? dragged.top > over.rect.top + over.rect.height / 2 : false;
        index = overIndex + (below ? 1 : 0);
      }
      return { ...prev, columns: placeIn(cols, String(active.id), to, index) };
    });
  };

  const finish = () => {
    dragging.current = false;
    setActiveId(null);
    originRef.current = null;
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const origin = originRef.current;
    let cols = columnsRef.current;
    const id = String(active.id);
    finish();
    if (!over || !origin) {
      setOverride(null);
      return;
    }
    const status = containerOf(cols, id);
    if (status && containerOf(cols, over.id) === status && !String(over.id).startsWith(COLUMN_PREFIX)) {
      const list = cols[status];
      const from = list.indexOf(id);
      const to = list.indexOf(String(over.id));
      if (from >= 0 && to >= 0 && from !== to) cols = { ...cols, [status]: arrayMove(list, from, to) };
    }
    const dropped = boardMove(origin, cols, id);
    const m = dropped && safeDrop(origin, id, dropped, isPartial);
    if (!m || m === 'load-more') {
      setOverride(null);
      if (m) onNeedMore(dropped!.status ?? columnOf(origin, id)!, titleOf(id), 'drop');
      return;
    }
    // Hold the dropped order until the optimistic cache update replaces `tasks` (or the request settles).
    setOverride({ base: tasks, columns: cols });
    submit(m, () => setOverride((prev) => (dragging.current ? prev : null)));
  };

  const onDragCancel = () => {
    finish();
    setOverride(null);
  };

  const dndProps: DndContextProps = {
    sensors,
    collisionDetection,
    onDragStart,
    onDragOver,
    onDragEnd,
    onDragCancel,
    accessibility: boardAccessibility(titleOf, (id) => containerOf(columnsRef.current, id)),
  };

  return {
    /** The column order to render (the live drag order while dragging / settling, else `grouped`). */
    columns,
    /** The dragged card's id. */
    activeId,
    /** The column the dragged card is over (outlined). */
    activeColumn: activeId ? containerOf(columns, activeId) : null,
    dragging,
    dndProps,
  };
}
