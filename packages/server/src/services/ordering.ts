/** A row of an ordered scope (project tasks, task subtasks) in read order (`position, createdAt, id`). */
export interface OrderedRow {
  id: string;
  position: number;
}

export interface MovePlan<T extends OrderedRow> {
  /** 0-based index of the moved row before / after the move. */
  from: number;
  to: number;
  /** The scope in its new order. */
  next: T[];
}

/**
 * Plans moving `id` within `rows` (CONTRACT "Reordering"): `pickIndex` gets the other rows and returns the index to
 * insert at (`rest.length` = end). Returns null when `id` is not in `rows`.
 */
export function planMove<T extends OrderedRow>(
  rows: T[],
  id: string,
  pickIndex: (rest: T[]) => number,
): MovePlan<T> | null {
  const from = rows.findIndex((r) => r.id === id);
  if (from < 0) return null;
  const rest = rows.filter((r) => r.id !== id);
  const to = Math.min(Math.max(pickIndex(rest), 0), rest.length);
  return { from, to, next: [...rest.slice(0, to), rows[from], ...rest.slice(to)] };
}

/** Index of `beforeId` among `rest` when it passes `accept`, else `rest.length` (a stale hint appends at the end). */
export function beforeIndex<T extends OrderedRow>(
  rest: T[],
  beforeId: string | null | undefined,
  accept: (row: T) => boolean = () => true,
): number {
  if (!beforeId) return rest.length;
  const i = rest.findIndex((r) => r.id === beforeId);
  return i >= 0 && accept(rest[i]) ? i : rest.length;
}

/**
 * Calls `write(id, position)` for every row of `next` whose position is not its 1-based index, and returns the old
 * position of every row it rewrote (`positions` of the move's activity row: time travel undoes the move with them).
 */
export function renumber(next: OrderedRow[], write: (id: string, position: number) => void): Record<string, number> {
  const old: Record<string, number> = {};
  next.forEach((r, i) => {
    if (r.position === i + 1) return;
    old[r.id] = r.position;
    write(r.id, i + 1);
  });
  return old;
}
