/**
 * Row selection of the List tab (bulk actions): plain click toggles one row, Shift+click applies the clicked row's
 * new state to the whole range from the last clicked row (the anchor), the header checkbox selects / clears every
 * visible row. Pure helpers over a `ReadonlySet` of task ids; the visible order comes from the caller.
 */

export interface Selection {
  ids: ReadonlySet<string>;
  /** The last row clicked without being a range end (null = none yet). */
  anchor: string | null;
}

export const EMPTY_SELECTION: Selection = { ids: new Set(), anchor: null };

/**
 * The selection after a click on row `id`. With `shift` and an anchor that is still visible, every row between the
 * anchor and `id` (inclusive, in `order`) takes the clicked row's new state; the anchor stays. Otherwise the row
 * toggles and becomes the anchor.
 */
export function clickRow(sel: Selection, order: readonly string[], id: string, shift: boolean): Selection {
  const select = !sel.ids.has(id);
  const next = new Set(sel.ids);
  const from = shift && sel.anchor !== null ? order.indexOf(sel.anchor) : -1;
  const to = order.indexOf(id);
  if (from >= 0 && to >= 0) {
    const [lo, hi] = from < to ? [from, to] : [to, from];
    for (const rowId of order.slice(lo, hi + 1)) {
      if (select) next.add(rowId);
      else next.delete(rowId);
    }
    return { ids: next, anchor: sel.anchor };
  }
  if (select) next.add(id);
  else next.delete(id);
  return { ids: next, anchor: id };
}

/** The selected ids among `order` (visible rows), in that order: hidden rows never take part in a bulk action. */
export function visibleSelection(sel: Selection, order: readonly string[]): string[] {
  return order.filter((id) => sel.ids.has(id));
}

/** The header checkbox state: all visible rows selected, some, or none. */
export function selectAllState(sel: Selection, order: readonly string[]): boolean | 'indeterminate' {
  const n = visibleSelection(sel, order).length;
  if (n === 0) return false;
  return n === order.length ? true : 'indeterminate';
}

/** Header click: clears the selection when every visible row is selected, else selects every visible row. */
export function toggleAll(sel: Selection, order: readonly string[]): Selection {
  if (order.length > 0 && selectAllState(sel, order) === true) return EMPTY_SELECTION;
  return { ids: new Set(order), anchor: null };
}
