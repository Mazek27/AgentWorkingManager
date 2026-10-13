import type { Status } from '@awm/shared';
import { STATUS_ORDER } from './status';

/** Task ids per board column, each in the server (project) order. */
export type BoardColumns = Record<Status, string[]>;

export function groupByStatus(tasks: { id: string; status: Status }[]): BoardColumns {
  const cols: BoardColumns = { todo: [], in_progress: [], blocked: [], in_review: [], done: [] };
  for (const t of tasks) cols[t.status].push(t.id);
  return cols;
}

export function columnOf(cols: BoardColumns, id: string): Status | null {
  return STATUS_ORDER.find((s) => cols[s].includes(id)) ?? null;
}

/** `cols` with `id` taken out of its column and inserted into `to` at `index` (clamped). */
export function placeIn(cols: BoardColumns, id: string, to: Status, index: number): BoardColumns {
  const out = { ...cols };
  for (const s of STATUS_ORDER) if (out[s].includes(id)) out[s] = out[s].filter((x) => x !== id);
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

/** A move request for card `id` (not always the card the key was pressed on, see keyboardMove). */
export type CardMove = BoardMove & { id: string };

/** Columns with more pages to load: their loaded end is not the column's end (null `beforeId` = the real end). */
export type IsPartial = (status: Status) => boolean;

const fullyLoaded: IsPartial = () => false;

/**
 * Keyboard move of card `id` (Alt+Arrow). Left/Right = end of the adjacent column (its top while that column is only
 * partly loaded, so the card stays in view); Up/Down = one place within its column. Null at the board's edge or the
 * column's top/bottom; `'load-more'` for Down on the last loaded card of a partly loaded column (load the next page
 * first). One place down in front of the unloaded rest is sent as the neighbour moving up (the next card after the
 * neighbour is not loaded, and `beforeId: null` would mean the column's real end).
 */
export function keyboardMove(
  cols: BoardColumns,
  id: string,
  key: ArrowKey,
  partial: IsPartial = fullyLoaded,
  order: readonly Status[] = STATUS_ORDER,
): CardMove | 'load-more' | null {
  const status = columnOf(cols, id);
  if (!status) return null;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    // `order` = the visible columns (a hidden In review column is skipped).
    const target = order[order.indexOf(status) + (key === 'ArrowLeft' ? -1 : 1)];
    if (!target) return null;
    const top = cols[target][0];
    return { id, status: target, beforeId: partial(target) && top ? top : null };
  }
  const list = cols[status];
  const i = list.indexOf(id);
  if (key === 'ArrowUp') return i > 0 ? { id, beforeId: list[i - 1]! } : null;
  if (i === list.length - 1) return partial(status) ? 'load-more' : null;
  const after = list[i + 2];
  if (after !== undefined || !partial(status)) return { id, beforeId: after ?? null };
  return { id: list[i + 1]!, beforeId: id };
}

/**
 * `m` (a drop of card `id`, from boardMove) made safe for partly loaded columns: a drop at the loaded end of such a
 * column (`beforeId: null`) would send the card to the column's real end, out of view. The one case expressible
 * with loaded cards (the card was right before the last loaded one of the same column) becomes that card moving up;
 * anything else is `'load-more'` (load the target column's next page, then drop again).
 */
export function safeDrop(
  origin: BoardColumns,
  id: string,
  m: BoardMove,
  partial: IsPartial = fullyLoaded,
): CardMove | 'load-more' {
  const fromStatus = columnOf(origin, id);
  const toStatus = m.status ?? fromStatus;
  if (m.beforeId !== null || !toStatus || !partial(toStatus)) return { id, ...m };
  const list = origin[toStatus];
  if (!m.status && list.indexOf(id) === list.length - 2) return { id: list[list.length - 1]!, beforeId: id };
  return 'load-more';
}

/** A `?column=` value as a status, or null when absent / not a status. */
export function parseColumnParam(raw: string | null): Status | null {
  return (STATUS_ORDER as readonly string[]).includes(raw ?? '') ? (raw as Status) : null;
}

/**
 * The column the phone board shows: the `param` column when it is one of the visible `statuses` (a hidden column is
 * not rendered, so it is never picked), else the first visible column in board order that holds tasks, else the first
 * visible column, else `todo`.
 */
export function pickMobileColumn(
  statuses: Status[],
  hidden: readonly Status[],
  param: string | null,
  totals: Partial<Record<Status, number>>,
): Status {
  const visible = statuses.filter((s) => !hidden.includes(s));
  const picked = parseColumnParam(param);
  if (picked && visible.includes(picked)) return picked;
  return visible.find((s) => (totals[s] ?? 0) > 0) ?? visible[0] ?? 'todo';
}
