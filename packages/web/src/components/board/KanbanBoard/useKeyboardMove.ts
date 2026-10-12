import { useEffect, useRef, type RefObject } from 'react';
import type { Status } from '@awm/shared';
import { columnOf, keyboardMove, type ArrowKey, type BoardColumns, type IsPartial } from '@/lib/tasks/board';
import { statusLabel } from '@/lib/tasks/status';
import type { NeedMore, SubmitMove } from './dnd';

/**
 * Alt+Arrow moves of a focused card (outside a dnd-kit drag): Left / Right to the adjacent column, Up / Down one
 * place (`keyboardMove`; in a partly loaded column Down on the last loaded card calls `onNeedMore`), sent with
 * `submit`. The moved card keeps keyboard focus while it re-renders in its new place (until the move settles), and
 * each move (or "cannot move further") is announced through `announce` (a polite live region). Put `boardRef` on
 * the element around the columns.
 */
export function useKeyboardMove({
  grouped,
  dragging,
  titleOf,
  submit,
  onStart,
  announce,
  isPartial,
  onNeedMore,
  order,
}: {
  /** `groupByStatus(tasks)`: the order the keys move in. */
  grouped: BoardColumns;
  /** The visible columns, in board order (Left / Right skip a hidden In review column). */
  order?: readonly Status[];
  /** True while a dnd-kit drag runs: the keyboard drag owns the arrow keys then. */
  dragging: RefObject<boolean>;
  titleOf: (id: string) => string;
  submit: SubmitMove;
  /** Called before a move is sent (clears a previous move error). */
  onStart: () => void;
  /** Text for the board's polite live region. */
  announce: (text: string) => void;
  /** Columns with more pages to load. */
  isPartial: IsPartial;
  onNeedMore: NeedMore;
}) {
  const focusRef = useRef<{ id: string; status: Status } | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);

  // Keep keyboard focus on a card moved with Alt+Arrow while it re-renders in its new place (until the move settles).
  useEffect(() => {
    const target = focusRef.current;
    if (!target) return;
    const el = boardRef.current?.querySelector<HTMLElement>(
      `[data-column="${target.status}"] [data-task-id="${CSS.escape(target.id)}"] a`,
    );
    if (el && document.activeElement !== el) el.focus();
  });

  const onKeyMove = (id: string, key: ArrowKey) => {
    if (dragging.current) return;
    const m = keyboardMove(grouped, id, key, isPartial, order);
    const title = titleOf(id);
    if (m === 'load-more') {
      onNeedMore(columnOf(grouped, id)!, title, 'move');
      return;
    }
    if (!m) {
      announce(`"${title}" cannot move further ${key.slice(5).toLowerCase()}.`);
      return;
    }
    // Focus stays on the card the key was pressed on (one place down may be sent as its neighbour moving up).
    const status = m.status ?? columnOf(grouped, id)!;
    focusRef.current = { id, status };
    onStart();
    submit(m, () => {
      if (focusRef.current?.id === id) focusRef.current = null;
    });
    announce(
      m.status
        ? `Moved "${title}" to ${m.beforeId ? 'the top of ' : ''}${statusLabel(m.status)}.`
        : `Moved "${title}" ${key === 'ArrowUp' ? 'up' : 'down'}.`,
    );
  };

  return { onKeyMove, boardRef };
}
