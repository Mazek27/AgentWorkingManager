import { describe, expect, it } from 'vitest';
import { EMPTY_SELECTION, clickRow, selectAllState, toggleAll, visibleSelection, type Selection } from './selection';

const order = ['a', 'b', 'c', 'd', 'e'];
const ids = (s: Selection) => [...s.ids].sort();

describe('selection', () => {
  it('a click toggles one row and makes it the anchor', () => {
    const one = clickRow(EMPTY_SELECTION, order, 'b', false);
    expect([ids(one), one.anchor]).toEqual([['b'], 'b']);
    const none = clickRow(one, order, 'b', false);
    expect([ids(none), none.anchor]).toEqual([[], 'b']);
  });

  it('Shift+click selects the range from the anchor, in either direction, keeping the anchor', () => {
    const anchored = clickRow(EMPTY_SELECTION, order, 'b', false);
    const down = clickRow(anchored, order, 'd', true);
    expect([ids(down), down.anchor]).toEqual([['b', 'c', 'd'], 'b']);
    const up = clickRow(clickRow(EMPTY_SELECTION, order, 'd', false), order, 'a', true);
    expect(ids(up)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('Shift+click on a selected row clears the range', () => {
    const all = toggleAll(EMPTY_SELECTION, order);
    const anchored = clickRow(all, order, 'a', false); // a off, anchor a
    expect(ids(clickRow(anchored, order, 'c', true))).toEqual(['d', 'e']);
  });

  it('Shift+click without a visible anchor is a plain toggle', () => {
    expect(ids(clickRow(EMPTY_SELECTION, order, 'c', true))).toEqual(['c']);
    expect(ids(clickRow({ ids: new Set(), anchor: 'gone' }, order, 'c', true))).toEqual(['c']);
  });

  it('header state and toggle: none -> all -> none; partial -> all', () => {
    expect(selectAllState(EMPTY_SELECTION, order)).toBe(false);
    const some = clickRow(EMPTY_SELECTION, order, 'a', false);
    expect(selectAllState(some, order)).toBe('indeterminate');
    const all = toggleAll(some, order);
    expect(selectAllState(all, order)).toBe(true);
    expect(selectAllState(toggleAll(all, order), order)).toBe(false);
  });

  it('only visible rows count', () => {
    const sel: Selection = { ids: new Set(['a', 'x']), anchor: 'a' };
    expect(visibleSelection(sel, order)).toEqual(['a']);
    expect(selectAllState({ ids: new Set(['x']), anchor: null }, order)).toBe(false);
  });
});
