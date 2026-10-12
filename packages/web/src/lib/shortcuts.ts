/**
 * Keyboard shortcuts: pure helpers (key filtering, list / board selection) used by `useHotkeys` and the pages.
 * Single keys only, matched on `event.key` (layout-independent characters, so `?` and `/` work on any layout).
 */

/** The bits of a KeyboardEvent the filter looks at (plain objects in tests). */
export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target: EventTarget | null;
  getModifierState?: (key: string) => boolean;
}

interface ElementLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

/** Input types that do not take text: shortcuts still work while one of these has focus. */
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image']);

/** Focus is in a text field (input, textarea, select, contenteditable): keys type there, shortcuts stay off. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as ElementLike | null;
  if (!el || typeof el.tagName !== 'string') return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((el.type ?? 'text').toLowerCase());
  return false;
}

/** Focus is on a link or button, where Enter already activates the element itself. */
export function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as ElementLike | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'A' || tag === 'BUTTON' || tag === 'SUMMARY' || isTypingTarget(target);
}

/**
 * The shortcut key of an event, or null when it must not trigger a shortcut: already handled, IME composition,
 * typing in a text field, or Ctrl / Cmd / Alt held (browser and OS shortcuts). AltGr (reported as Ctrl+Alt on
 * Windows) is not a modifier here, so layouts that need it for `/` or `?` still work. Shift is allowed (`?`).
 */
export function shortcutKey(e: KeyEventLike): string | null {
  if (e.defaultPrevented || e.isComposing) return null;
  const altGr = e.getModifierState?.('AltGraph') ?? false;
  if (e.metaKey || (!altGr && (e.ctrlKey || e.altKey))) return null;
  if (isTypingTarget(e.target)) return null;
  return e.key;
}

/**
 * The Ctrl / Cmd chord of an event (`Ctrl+Enter`), or null for a plain key (those go through `shortcutKey`) or
 * an Alt combination (AltGr is Ctrl+Alt on Windows). A chord fires while typing too: Ctrl+Enter sends from a
 * textarea. Handled events and IME composition are ignored as for plain keys.
 */
export function chordKey(e: KeyEventLike): string | null {
  if (e.defaultPrevented || e.isComposing) return null;
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  return `Ctrl+${e.key}`;
}

/** Selection by id, remembering the index so a vanished item (SSE update, deletion) hands over to its neighbour. */
export interface Selection {
  id: string;
  index: number;
}

/** The selected id within `ids`: the same item, else the one now at its old index (clamped), else none. */
export function resolveSelection(ids: readonly string[], sel: Selection | null): string | null {
  if (!sel || ids.length === 0) return null;
  if (ids.includes(sel.id)) return sel.id;
  return ids[Math.min(sel.index, ids.length - 1)]!;
}

export type NavKey = 'down' | 'up' | 'left' | 'right';

/**
 * Next selection in a grid of columns (the list view is one column): down/up move within the column (no wrap),
 * left/right jump to the nearest non-empty column at the same row (clamped). Nothing selected: the first item of
 * the first non-empty column (down / right) or the last item of the last one (up / left).
 */
export function moveSelection(columns: readonly (readonly string[])[], current: string | null, key: NavKey): string | null {
  const filled = columns.filter((c) => c.length > 0);
  if (filled.length === 0) return null;
  const col = current === null ? -1 : filled.findIndex((c) => c.includes(current));
  if (col === -1) {
    if (key === 'down' || key === 'right') return filled[0]![0]!;
    const last = filled[filled.length - 1]!;
    return last[last.length - 1]!;
  }
  const column = filled[col]!;
  const row = column.indexOf(current!);
  switch (key) {
    case 'down':
      return column[Math.min(row + 1, column.length - 1)]!;
    case 'up':
      return column[Math.max(row - 1, 0)]!;
    case 'left':
    case 'right': {
      const target = filled[key === 'left' ? col - 1 : col + 1];
      if (!target) return current;
      return target[Math.min(row, target.length - 1)]!;
    }
  }
}

/** Cheat-sheet rows (the `?` dialog). */
export const SHORTCUTS: ReadonlyArray<{ keys: string[]; action: string; where: string }> = [
  { keys: ['j', 'k'], action: 'Select the next / previous task, project or question', where: 'List, Board, Projects, Inbox' },
  { keys: ['h', 'l'], action: 'Select in the previous / next column', where: 'Board' },
  { keys: ['o', 'Enter'], action: 'Open the selected task, project or question', where: 'List, Board, Projects, Inbox' },
  { keys: ['n'], action: 'New task (New project on the Projects page)', where: 'List, Board, Projects' },
  { keys: ['Ctrl+K'], action: 'Search everything: tasks, handoffs, subtasks, notes, messages, projects (Cmd+K on macOS)', where: 'Anywhere' },
  { keys: ['/'], action: 'Focus the task search', where: 'List, Board' },
  { keys: ['t'], action: 'Open the Timeline tab', where: 'List, Board' },
  { keys: ['g'], action: 'Open the Graph tab (dependencies)', where: 'List, Board' },
  { keys: ['v'], action: 'Pick a saved view', where: 'Project tabs' },
  { keys: ['1', '2', '3', '4'], action: 'Range 6h / 24h / 7d / 30d', where: 'Timeline' },
  { keys: ['1-9'], action: 'Pick an option of the selected question (again to unpick)', where: 'Inbox' },
  { keys: ['Ctrl+Enter'], action: 'Send the answer', where: 'Inbox' },
  { keys: ['Esc'], action: 'Close the dialog, clear the search, or clear the selection', where: 'Anywhere' },
  { keys: ['?'], action: 'Show / hide this help', where: 'Anywhere' },
];

/** One entry of a page's shortcut footer (`ShortcutsFooter`). */
export interface FooterShortcut {
  /** Keys, joined by ` / ` (`['j', 'k']` -> `j / k`). */
  keys: ReadonlyArray<string>;
  /** What the keys do (`select`, `open`, `new project`). */
  label: string;
}

/** Projects page: `j / k select · Enter open · n new project`. */
export const PROJECTS_SHORTCUTS: ReadonlyArray<FooterShortcut> = [
  { keys: ['j', 'k'], label: 'select' },
  { keys: ['Enter'], label: 'open' },
  { keys: ['n'], label: 'new project' },
];

/** List tab: `j / k select · o / Enter open · n new task · / search · t timeline · g graph · v views`. */
export const LIST_SHORTCUTS: ReadonlyArray<FooterShortcut> = [
  { keys: ['j', 'k'], label: 'select' },
  { keys: ['o', 'Enter'], label: 'open' },
  { keys: ['n'], label: 'new task' },
  { keys: ['/'], label: 'search' },
  { keys: ['t'], label: 'timeline' },
  { keys: ['g'], label: 'graph' },
  { keys: ['v'], label: 'views' },
];

/** Inbox list pane (`variant="text"`): `j / k next, previous · 1–9 pick an option · Ctrl Enter send`. */
export const INBOX_SHORTCUTS: ReadonlyArray<FooterShortcut> = [
  { keys: ['j', 'k'], label: 'next, previous' },
  { keys: ['1–9'], label: 'pick an option' },
  { keys: ['Ctrl Enter'], label: 'send' },
];
