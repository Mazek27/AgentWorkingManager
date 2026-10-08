import { useCallback, useState } from 'react';
import { moveSelection, resolveSelection, type NavKey, type Selection } from '../lib/shortcuts';

/**
 * Keyboard selection (j / k, h / l) over the visible items, grouped in columns (a list is one column). Tracked by
 * id, so live updates do not move it; a vanished item hands over to its neighbour. A new `resetKey` (other filters,
 * view or project) clears it. Selection never moves DOM focus.
 */
export function useListSelection(columns: readonly (readonly string[])[], resetKey: string) {
  const [sel, setSel] = useState<(Selection & { key: string }) | null>(null);
  const flat = columns.flat();
  const selectedId = sel && sel.key === resetKey ? resolveSelection(flat, sel) : null;

  const move = (key: NavKey): boolean => {
    const id = moveSelection(columns, selectedId, key);
    if (id === null) return false;
    setSel({ id, index: flat.indexOf(id), key: resetKey });
    return true;
  };
  const clear = useCallback((): boolean => {
    if (selectedId === null) return false;
    setSel(null);
    return true;
  }, [selectedId]);

  return { selectedId, move, clear };
}
