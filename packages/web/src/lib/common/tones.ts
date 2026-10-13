/**
 * Colour tones shared by badges (chips) and dots. Every class resolves to a CSS variable of index.css that follows
 * the `.dark` class, so none needs a `dark:` twin.
 */

/** Badge / chip tones: semantic (status, counts) chips are weight 600, descriptive chips weight 400 (see `Chip`). */
export type BadgeTone = 'neutral' | 'accent' | 'purple' | 'purple-solid' | 'amber' | 'green' | 'red' | 'opus' | 'sonnet' | 'haiku';

/** Background + text classes of each badge tone. */
export const BADGE_TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-chip text-fg-body',
  accent: 'bg-accent-chip text-accent-text',
  purple: 'bg-purple-chip text-purple-text',
  /** "N questions" pill on the board banner. */
  'purple-solid': 'bg-purple text-white',
  amber: 'bg-amber-chip text-amber-text',
  green: 'bg-green-chip text-green-text',
  red: 'bg-red-bg text-red-text',
  /** Model families (opus / sonnet / haiku): own chip tokens in index.css. */
  opus: 'bg-opus-chip text-opus-text',
  sonnet: 'bg-sonnet-chip text-sonnet-text',
  haiku: 'bg-haiku-chip text-haiku-text',
};

/**
 * 1px inset ring of a `ring` Badge (shape says the kind, colour says the state). Static arbitrary shadows so Tailwind
 * sees the full class names; green has no border token and falls back to the neutral data ring.
 */
export const BADGE_RING_CLASSES: Record<BadgeTone, string> = {
  neutral: 'shadow-[inset_0_0_0_1px_var(--color-line-input)]',
  accent: 'shadow-[inset_0_0_0_1px_var(--color-accent-glow)]',
  purple: 'shadow-[inset_0_0_0_1px_var(--color-purple-border)]',
  'purple-solid': 'shadow-[inset_0_0_0_1px_var(--color-purple-border)]',
  amber: 'shadow-[inset_0_0_0_1px_var(--color-amber-ring)]',
  green: 'shadow-[inset_0_0_0_1px_var(--color-line-input)]',
  red: 'shadow-[inset_0_0_0_1px_var(--color-red-border)]',
  opus: 'shadow-[inset_0_0_0_1px_var(--color-opus-ring)]',
  sonnet: 'shadow-[inset_0_0_0_1px_var(--color-sonnet-ring)]',
  haiku: 'shadow-[inset_0_0_0_1px_var(--color-haiku-ring)]',
};

/**
 * Filled background + white text of a `solid` Badge (e.g. P0 = solid red). Tones without an entry fall back to their
 * tint in the Badge.
 */
export const BADGE_SOLID_CLASSES: Partial<Record<BadgeTone, string>> = {
  red: 'bg-red text-white',
  purple: 'bg-purple text-white',
  accent: 'bg-accent text-white',
  amber: 'bg-amber text-white',
  green: 'bg-green text-white',
  neutral: 'bg-col-todo text-white',
};

/**
 * Dot tones (8px circles): agent states (`live`, `idle` grey next to a name, `idle-attention` amber on Overview /
 * Agents / Projects, `stale` red, `waiting` purple), status / activity hues (`accent` claim / in progress,
 * `purple` question, `green` done, `amber` blocked, `neutral` other, `todo` column grey) and the live-updates
 * footer (`connecting`, `offline`).
 */
export type DotTone =
  | 'live'
  | 'idle'
  | 'idle-attention'
  | 'stale'
  | 'waiting'
  | 'accent'
  | 'purple'
  | 'green'
  | 'amber'
  | 'red'
  | 'neutral'
  | 'todo'
  | 'connecting'
  | 'offline';

/** Background class of each dot tone. */
export const DOT_TONE_CLASSES: Record<DotTone, string> = {
  live: 'bg-green',
  idle: 'bg-dot-idle',
  'idle-attention': 'bg-amber',
  stale: 'bg-red',
  waiting: 'bg-purple',
  accent: 'bg-accent',
  purple: 'bg-purple',
  green: 'bg-green',
  amber: 'bg-amber',
  red: 'bg-red',
  neutral: 'bg-col-todo',
  todo: 'bg-col-todo',
  connecting: 'bg-amber animate-pulse',
  offline: 'bg-red',
};
