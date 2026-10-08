import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { arrayMove, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import type { Status, TaskRef, TaskWithCounts } from '@awm/shared';
import { useMoveTask } from '../api/queries';
import {
  boardMove,
  columnOf,
  groupByStatus,
  keyboardMove,
  placeIn,
  safeDrop,
  type ArrowKey,
  type BoardColumns,
  type CardMove,
} from '../lib/board';
import { BOARD_STATUSES, statusLabel } from '../lib/format';
import { COLUMN_PREFIX, KanbanColumn, KanbanItem } from './KanbanColumn';
import { TaskCard } from './TaskCard';

/** The column a dnd-kit id (card or column) belongs to. */
function containerOf(cols: BoardColumns, id: UniqueIdentifier): Status | null {
  const s = String(id);
  if (s.startsWith(COLUMN_PREFIX)) {
    const status = s.slice(COLUMN_PREFIX.length) as Status;
    return BOARD_STATUSES.includes(status) ? status : null;
  }
  return columnOf(cols, s);
}

/** Cards under the pointer win over their column; the keyboard sensor (no pointer) uses the closest corners. */
const collisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (hits.length === 0) return closestCorners(args);
  const cards = hits.filter((c) => !String(c.id).startsWith(COLUMN_PREFIX));
  return cards.length > 0 ? cards : hits;
};

/** Local board order while a drag runs (and until the optimistic update of the drop lands in `base`). */
interface Override {
  base: TaskWithCounts[];
  columns: BoardColumns;
}

/**
 * Kanban board of a project: columns todo / in progress / blocked / done in the server order of `tasks`, laid out
 * on the page canvas (`auto-fit minmax(240px)`, spec 3.1). Dragging a card (by its handle; pointer, touch, or
 * Space + arrows) to another column changes its status, within a column it reorders; Alt+Arrow on a focused card
 * moves it to the adjacent column (Left/Right) or one place up/down. Moves go through `POST /api/tasks/:id/move`
 * with an optimistic update (rolled back on error). `disabled` (filters active) shows the cards without handles.
 * With paged columns `tasks` holds the loaded cards only: `totals` gives the header counts and `columnEnd` the
 * column's "load more" footer. Moves use the loaded neighbours only: in a column with more pages (`partial`) a move
 * that would need the unloaded rest (a drop or Alt+Down at its loaded end) loads the next page (`onLoadMore`) and
 * asks to try again instead of sending the card to the column's real end.
 */
export function KanbanBoard({
  projectId,
  tasks,
  taskIndex,
  disabled,
  selectedId = null,
  archivable = 0,
  onArchive,
  totals,
  columnEnd,
  partial,
  onLoadMore,
}: {
  projectId: string;
  tasks: TaskWithCounts[];
  taskIndex?: Map<string, TaskRef>;
  disabled: boolean;
  /** Keyboard-selected card (j / k / h / l on the project page). */
  selectedId?: string | null;
  /** Done tasks "Archive done" would archive now: the Done header shows "Archive N" (→ `onArchive`). */
  archivable?: number;
  onArchive?: () => void;
  /** Tasks per column over all pages (default: the loaded cards). */
  totals?: Partial<Record<Status, number>>;
  /** Rendered below a column's cards (the infinite-scroll sentinel). */
  columnEnd?: (status: Status) => ReactNode;
  /** Columns with more pages to load. */
  partial?: Partial<Record<Status, boolean>>;
  /** Loads a column's next page (a move needs the unloaded rest). */
  onLoadMore?: (status: Status) => void;
}) {
  const move = useMoveTask(projectId);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [override, setOverride] = useState<Override | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [notice, setNotice] = useState('');
  const isPartial = (s: Status) => !!partial?.[s];
  const needMore = (s: Status, title: string, what: string) => {
    onLoadMore?.(s);
    const text = `Loading more ${statusLabel(s)} tasks; ${what} "${title}" again once they appear.`;
    setNotice(text);
    setAnnouncement(text);
  };
  const originRef = useRef<BoardColumns | null>(null);
  const focusRef = useRef<{ id: string; status: Status } | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);

  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const grouped = useMemo(() => groupByStatus(tasks), [tasks]);
  const columns = override && (activeId || override.base === tasks) ? override.columns : grouped;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const dragging = useRef(false);
  dragging.current = activeId !== null;

  // Keep keyboard focus on a card moved with Alt+Arrow while it re-renders in its new place (until the move settles).
  useEffect(() => {
    const target = focusRef.current;
    if (!target) return;
    const el = boardRef.current?.querySelector<HTMLElement>(
      `[data-column="${target.status}"] [data-task-id="${CSS.escape(target.id)}"] a`,
    );
    if (el && document.activeElement !== el) el.focus();
  });

  const titleOf = (id: UniqueIdentifier) => byId.get(String(id))?.title ?? 'task';

  const submit = (m: CardMove, onSettled?: () => void) => {
    setNotice('');
    move.mutate(m, { onSettled });
  };

  const onDragStart = ({ active }: DragStartEvent) => {
    dragging.current = true;
    move.reset();
    originRef.current = grouped;
    setOverride({ base: tasks, columns: grouped });
    setActiveId(String(active.id));
  };

  // Crossing into another column moves the card there right away, so that column's cards make room for it.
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
      if (m) needMore(dropped!.status ?? columnOf(origin, id)!, titleOf(id), 'drop');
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

  const onKeyMove = (id: string, key: ArrowKey) => {
    if (dragging.current) return; // the keyboard drag owns the arrow keys
    const m = keyboardMove(grouped, id, key, isPartial);
    const title = titleOf(id);
    if (m === 'load-more') {
      needMore(columnOf(grouped, id)!, title, 'move');
      return;
    }
    if (!m) {
      setAnnouncement(`"${title}" cannot move further ${key.slice(5).toLowerCase()}.`);
      return;
    }
    // Focus stays on the card the key was pressed on (one place down may be sent as its neighbour moving up).
    const status = m.status ?? columnOf(grouped, id)!;
    focusRef.current = { id, status };
    move.reset();
    submit(m, () => {
      if (focusRef.current?.id === id) focusRef.current = null;
    });
    setAnnouncement(
      m.status
        ? `Moved "${title}" to ${m.beforeId ? 'the top of ' : ''}${statusLabel(m.status)}.`
        : `Moved "${title}" ${key === 'ArrowUp' ? 'up' : 'down'}.`,
    );
  };

  const activeTask = activeId ? byId.get(activeId) : undefined;
  const activeColumn = activeId ? containerOf(columns, activeId) : null;

  return (
    <div ref={boardRef}>
      {move.error && <p className="mb-2 text-sm text-red-text">Could not move the task: {move.error.message}</p>}
      {notice && <p className="mb-2 text-sm text-muted">{notice}</p>}
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={onDragCancel}
        accessibility={{
          screenReaderInstructions: {
            draggable:
              'To pick up a task, press Space or Enter. Use the arrow keys to move it within or across columns, ' +
              'Space or Enter to drop, Escape to cancel. Alt plus an arrow key on a focused task moves it directly.',
          },
          announcements: {
            onDragStart: ({ active }) => `Picked up task "${titleOf(active.id)}".`,
            onDragOver: ({ active, over }) => {
              const s = over ? containerOf(columnsRef.current, over.id) : null;
              return s ? `Task "${titleOf(active.id)}" is over ${statusLabel(s)}.` : undefined;
            },
            onDragEnd: ({ active, over }) => {
              const s = over ? containerOf(columnsRef.current, active.id) : null;
              return s ? `Dropped task "${titleOf(active.id)}" in ${statusLabel(s)}.` : 'Dropped.';
            },
            onDragCancel: ({ active }) => `Cancelled; task "${titleOf(active.id)}" returned to its place.`,
          },
        }}
      >
        <div className="grid items-start gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))]">
          {BOARD_STATUSES.map((status) => {
            const ids = columns[status].filter((id) => byId.has(id));
            return (
              <KanbanColumn
                key={status}
                status={status}
                ids={ids}
                count={totals?.[status] ?? ids.length}
                highlight={activeColumn === status}
                disabled={disabled}
                archivable={status === 'done' ? archivable : 0}
                onArchive={onArchive}
                footer={columnEnd?.(status)}
              >
                {ids.map((id) => (
                  <KanbanItem key={id} id={id} disabled={disabled} onKeyMove={(key) => onKeyMove(id, key)}>
                    <TaskCard task={byId.get(id)!} taskIndex={taskIndex} variant="board" selected={id === selectedId} />
                  </KanbanItem>
                ))}
              </KanbanColumn>
            );
          })}
        </div>
        <DragOverlay>
          {activeTask && (
            <div className="rounded-board shadow-lg">
              <TaskCard task={activeTask} taskIndex={taskIndex} variant="board" />
            </div>
          )}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
