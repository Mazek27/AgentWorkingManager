import type { Status } from '@awm/shared';
import type { DotTone } from '../components/ui/Dot';
import { BOARD_STATUSES } from './format';

/** Task ids per board column, each in the server (project) order. */
export type BoardColumns = Record<Status, string[]>;

/** Colour square of each column header (spec 3.1): todo grey, in progress accent, blocked amber, done green. */
export const COLUMN_TONES: Record<Status, DotTone> = {
  todo: 'todo',
  in_progress: 'accent',
  blocked: 'amber',
  done: 'green',
};

export function groupByStatus(tasks: { id: string; status: Status }[]): BoardColumns {
  const cols: BoardColumns = { todo: [], in_progress: [], blocked: [], done: [] };
  for (const t of tasks) cols[t.status].push(t.id);
  return cols;
}

export function columnOf(cols: BoardColumns, id: string): Status | null {
  return BOARD_STATUSES.find((s) => cols[s].includes(id)) ?? null;
}

/** `cols` with `id` taken out of its column and inserted into `to` at `index` (clamped). */
export function placeIn(cols: BoardColumns, id: string, to: Status, index: number): BoardColumns {
  const out = { ...cols };
  for (const s of BOARD_STATUSES) if (out[s].includes(id)) out[s] = out[s].filter((x) => x !== id);
  const list = out[to];
  const at = Math.max(0, Math.min(index, list.length));
  out[to] = [...list.slice(0, at), id, ...list.slice(at)];
  return out;
}

export interface BoardMove {
  /** Set only when the column changes. */
  status?: Status;
  /** Next card in the target column (null = its end), the server's move-before form. */
  beforeId: string | null;
}

/**
 * The move request that turns `from` (the board before the drag) into `to` (after it) for card `id`, or null when
 * the card ends where it started (same column, same next sibling).
 */
export function boardMove(from: BoardColumns, to: BoardColumns, id: string): BoardMove | null {
  const fromStatus = columnOf(from, id);
  const toStatus = columnOf(to, id);
  if (!fromStatus || !toStatus) return null;
  const list = to[toStatus];
  const beforeId = list[list.indexOf(id) + 1] ?? null;
  if (fromStatus === toStatus) {
    const old = from[fromStatus];
    if ((old[old.indexOf(id) + 1] ?? null) === beforeId) return null;
    return { beforeId };
  }
  return { status: toStatus, beforeId };
}

export type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

/**
 * Keyboard move of card `id` (Alt+Arrow): Left/Right = end of the adjacent column, Up/Down = one place within its
 * column. Null at the board's edge or the column's top/bottom.
 */
export function keyboardMove(cols: BoardColumns, id: string, key: ArrowKey): BoardMove | null {
  const status = columnOf(cols, id);
  if (!status) return null;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const target = BOARD_STATUSES[BOARD_STATUSES.indexOf(status) + (key === 'ArrowLeft' ? -1 : 1)];
    return target ? { status: target, beforeId: null } : null;
  }
  const list = cols[status];
  const i = list.indexOf(id);
  if (key === 'ArrowUp') return i > 0 ? { beforeId: list[i - 1]! } : null;
  return i < list.length - 1 ? { beforeId: list[i + 2] ?? null } : null;
}
