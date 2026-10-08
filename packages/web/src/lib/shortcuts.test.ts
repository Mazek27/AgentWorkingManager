import { describe, expect, it } from 'vitest';
import { chordKey, isInteractiveTarget, isTypingTarget, moveSelection, resolveSelection, shortcutKey } from './shortcuts';
import type { KeyEventLike } from './shortcuts';

const el = (tagName: string, extra: Record<string, unknown> = {}) => ({ tagName, ...extra }) as unknown as EventTarget;
const key = (k: string, extra: Partial<KeyEventLike> = {}): KeyEventLike => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  target: el('BODY'),
  ...extra,
});

describe('shortcutKey', () => {
  it('passes plain keys (Shift allowed, e.g. ?)', () => {
    expect(shortcutKey(key('j'))).toBe('j');
    expect(shortcutKey(key('?'))).toBe('?');
    expect(shortcutKey(key('Escape'))).toBe('Escape');
    expect(shortcutKey(key('k', { target: null }))).toBe('k');
  });

  it('ignores Ctrl / Cmd / Alt combinations but not AltGr', () => {
    expect(shortcutKey(key('/', { ctrlKey: true }))).toBeNull();
    expect(shortcutKey(key('j', { metaKey: true }))).toBeNull();
    expect(shortcutKey(key('n', { altKey: true }))).toBeNull();
    const altGr = (k: string) => k === 'AltGraph';
    expect(shortcutKey(key('/', { ctrlKey: true, altKey: true, getModifierState: altGr }))).toBe('/');
    expect(shortcutKey(key('j', { metaKey: true, getModifierState: altGr }))).toBeNull();
  });

  it('ignores typing targets, handled events and IME composition', () => {
    expect(shortcutKey(key('j', { target: el('INPUT', { type: 'search' }) }))).toBeNull();
    expect(shortcutKey(key('j', { target: el('INPUT') }))).toBeNull();
    expect(shortcutKey(key('j', { target: el('TEXTAREA') }))).toBeNull();
    expect(shortcutKey(key('j', { target: el('SELECT') }))).toBeNull();
    expect(shortcutKey(key('j', { target: el('DIV', { isContentEditable: true }) }))).toBeNull();
    expect(shortcutKey(key('j', { defaultPrevented: true }))).toBeNull();
    expect(shortcutKey(key('j', { isComposing: true }))).toBeNull();
    // A focused checkbox or button does not take text.
    expect(shortcutKey(key('j', { target: el('INPUT', { type: 'checkbox' }) }))).toBe('j');
    expect(shortcutKey(key('j', { target: el('BUTTON') }))).toBe('j');
  });
});

describe('chordKey', () => {
  it('names Ctrl / Cmd chords, also while typing, and nothing else', () => {
    expect(chordKey(key('Enter', { ctrlKey: true }))).toBe('Ctrl+Enter');
    expect(chordKey(key('Enter', { metaKey: true }))).toBe('Ctrl+Enter');
    expect(chordKey(key('Enter', { ctrlKey: true, target: el('TEXTAREA') }))).toBe('Ctrl+Enter');
    expect(chordKey(key('Enter'))).toBeNull();
    expect(chordKey(key('Enter', { ctrlKey: true, altKey: true }))).toBeNull();
    expect(chordKey(key('Enter', { ctrlKey: true, defaultPrevented: true }))).toBeNull();
    expect(chordKey(key('Enter', { ctrlKey: true, isComposing: true }))).toBeNull();
  });
});

describe('targets', () => {
  it('classifies typing and interactive elements', () => {
    expect(isTypingTarget(el('input', { type: 'text' }))).toBe(true);
    expect(isTypingTarget(el('A'))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    expect(isInteractiveTarget(el('A'))).toBe(true);
    expect(isInteractiveTarget(el('BUTTON'))).toBe(true);
    expect(isInteractiveTarget(el('TEXTAREA'))).toBe(true);
    expect(isInteractiveTarget(el('DIV'))).toBe(false);
  });
});

describe('resolveSelection', () => {
  it('keeps the id while it exists, falls back to the old index (clamped), none on empty', () => {
    expect(resolveSelection(['a', 'b', 'c'], null)).toBeNull();
    expect(resolveSelection(['c', 'a', 'b'], { id: 'a', index: 0 })).toBe('a');
    expect(resolveSelection(['a', 'c'], { id: 'b', index: 1 })).toBe('c');
    expect(resolveSelection(['a'], { id: 'x', index: 5 })).toBe('a');
    expect(resolveSelection([], { id: 'a', index: 0 })).toBeNull();
  });
});

describe('moveSelection', () => {
  const list = [['a', 'b', 'c']];
  it('moves down / up in a list without wrapping', () => {
    expect(moveSelection(list, null, 'down')).toBe('a');
    expect(moveSelection(list, null, 'up')).toBe('c');
    expect(moveSelection(list, 'a', 'down')).toBe('b');
    expect(moveSelection(list, 'c', 'down')).toBe('c');
    expect(moveSelection(list, 'a', 'up')).toBe('a');
    expect(moveSelection(list, 'b', 'left')).toBe('b');
    expect(moveSelection([[]], null, 'down')).toBeNull();
  });

  it('jumps across board columns, skipping empty ones, row clamped', () => {
    const board = [['a1', 'a2', 'a3'], [], ['c1'], ['d1', 'd2']];
    expect(moveSelection(board, 'a3', 'right')).toBe('c1');
    expect(moveSelection(board, 'c1', 'right')).toBe('d1');
    expect(moveSelection(board, 'd2', 'left')).toBe('c1');
    expect(moveSelection(board, 'a2', 'left')).toBe('a2');
    expect(moveSelection(board, 'd2', 'right')).toBe('d2');
    expect(moveSelection(board, 'd1', 'down')).toBe('d2');
    expect(moveSelection(board, 'gone', 'down')).toBe('a1');
    expect(moveSelection(board, null, 'left')).toBe('d2');
  });
});
