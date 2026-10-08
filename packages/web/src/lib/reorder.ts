/**
 * `list` with item `id` moved in front of `beforeId` (null, unknown or `id` itself = to the end), mirroring the
 * server's move-before rule (CONTRACT "Reordering"). Returns `list` unchanged when `id` is not in it.
 */
export function moveBefore<T extends { id: string }>(list: T[], id: string, beforeId: string | null): T[] {
  const item = list.find((x) => x.id === id);
  if (!item) return list;
  const rest = list.filter((x) => x.id !== id);
  const at = beforeId ? rest.findIndex((x) => x.id === beforeId) : -1;
  return at < 0 ? [...rest, item] : [...rest.slice(0, at), item, ...rest.slice(at)];
}

/**
 * The `beforeId` that puts `id` at `toIndex` of `ids` (dnd-kit's `over` index): the item after it in the new order,
 * or null for the end. Undefined when nothing moves.
 */
export function beforeIdForDrop(ids: string[], id: string, toIndex: number): string | null | undefined {
  const from = ids.indexOf(id);
  if (from < 0 || toIndex < 0 || from === toIndex) return undefined;
  const next = ids.filter((x) => x !== id);
  next.splice(toIndex, 0, id);
  return next[toIndex + 1] ?? null;
}

/**
 * The move request for a drop of `id` at `toIndex` of the loaded `ids` (see beforeIdForDrop). While more rows exist
 * after the loaded ones (`complete` false), a drop on the last loaded row cannot say "after it" (`beforeId: null` is
 * the list's real end): the item right before the last row swaps with it as that row moving up; any other such drop
 * is `'load-more'` (load the next page, then drop again). Undefined when nothing moves.
 */
export function dropMove(
  ids: string[],
  id: string,
  toIndex: number,
  complete = true,
): { id: string; beforeId: string | null } | 'load-more' | undefined {
  const beforeId = beforeIdForDrop(ids, id, toIndex);
  if (beforeId === undefined) return undefined;
  if (beforeId !== null || complete) return { id, beforeId };
  const last = ids[ids.length - 1]!;
  return ids.indexOf(id) === ids.length - 2 ? { id: last, beforeId: id } : 'load-more';
}
