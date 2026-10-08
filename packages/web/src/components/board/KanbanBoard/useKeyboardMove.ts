import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Status } from '@awm/shared';
import { columnOf, keyboardMove, type ArrowKey, type BoardColumns } from '@/lib/board';
import { statusLabel } from '@/lib/status';
import type { SubmitMove } from './dnd';

/**
 * Alt+Arrow moves of a focused card (outside a dnd-kit drag): Left / Right to the adjacent column, Up / Down one
 * place (`keyboardMove`), sent with `submit`. The moved card keeps keyboard focus while it re-renders in its new
 * place (until the move settles), and each move (or "cannot move further") is announced through `announcement`
 * (render it in a polite live region). Put `boardRef` on the element around the columns.
 */
export function useKeyboardMove({
  grouped,
  dragging,
  titleOf,
  submit,
  onStart,
}: {
  /** `groupByStatus(tasks)`: the order the keys move in. */
  grouped: BoardColumns;
  /** True while a dnd-kit drag runs: the keyboard drag owns the arrow keys then. */
  dragging: RefObject<boolean>;
  titleOf: (id: string) => string;
  submit: SubmitMove;
  /** Called before a move is sent (clears a previous move error). */
  onStart: () => void;
}) {
  const [announcement, setAnnouncement] = useState('');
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
    const m = keyboardMove(grouped, id, key);
    const title = titleOf(id);
    if (!m) {
      setAnnouncement(`"${title}" cannot move further ${key.slice(5).toLowerCase()}.`);
      return;
    }
    const status = m.status ?? columnOf(grouped, id)!;
    focusRef.current = { id, status };
    onStart();
    submit(id, m, () => {
      if (focusRef.current?.id === id) focusRef.current = null;
    });
    setAnnouncement(
      m.status ? `Moved "${title}" to ${statusLabel(m.status)}.` : `Moved "${title}" ${key === 'ArrowUp' ? 'up' : 'down'}.`,
    );
  };

  return { announcement, onKeyMove, boardRef };
}
