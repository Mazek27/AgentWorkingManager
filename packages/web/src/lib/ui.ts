/**
 * Shared class strings built on the design tokens of index.css (`bg-surface`, `text-muted`, `border-line`,
 * `rounded-ctl`, ...; docs/plans/ui-redesign-a.md section 1). Every colour here resolves to a CSS variable that
 * follows the `.dark` class, so none of these strings needs a `dark:` twin.
 */

const btnBase =
  'inline-flex items-center justify-center gap-1.5 rounded-ctl font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/** Secondary button: white, hairline input border, 13px. */
export const btn = `${btnBase} border border-line-input bg-surface px-3 py-[7px] text-[13px] text-fg hover:bg-bg`;
/** Primary button: ink background, 36px tall, weight 600. */
export const btnPrimary = `${btnBase} min-h-9 bg-primary-btn px-3.5 py-2 text-sm font-semibold text-primary-btn-fg hover:opacity-90`;
/** Large primary (page actions, "Send answer"): 40px tall. */
export const btnPrimaryLg = `${btnBase} min-h-10 bg-primary-btn px-4 py-[9px] text-sm font-semibold text-primary-btn-fg hover:opacity-90`;
/** Danger outline: secondary with the red border and text. */
export const btnDanger = `${btnBase} border border-red-button bg-surface px-3 py-[7px] text-[13px] font-semibold text-red-text hover:bg-red-bg`;
/** Purple CTA ("Send" on a question card). */
export const btnPurple = `${btnBase} min-h-9 bg-purple-text px-3.5 py-2 text-sm font-semibold text-white hover:opacity-90`;
/** Purple ghost ("Answer", "Answer in Inbox"). */
export const btnGhostPurple = `${btnBase} border border-purple-border bg-surface px-3 py-[7px] text-[13px] font-semibold text-purple-text hover:bg-purple-panel`;
/** Link-styled button / header action ("History · 3 versions", "Edit", "Show all"). */
export const btnLink =
  'inline-flex items-center gap-1 text-[13px] text-accent-text underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50';

/** Small icon button (sidebar footer: theme, notifications, shortcuts). */
export const btnIcon =
  'inline-flex size-7 items-center justify-center rounded-ctl text-muted transition-colors hover:bg-bg hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

export const input =
  'block w-full rounded-ctl border border-line-input bg-surface px-2.5 py-2 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent';
/** Paths, URLs, SHAs. */
export const inputMono = `${input} font-mono text-xs`;

/** Card / panel / list container (radius 12px). */
export const card = 'rounded-card border border-line bg-surface';
/** Board card, option button, banner (radius 10px). */
export const cardBoard = 'rounded-board border border-line bg-surface';
/** Hairline between rows inside a card. */
export const divided = 'divide-y divide-divider';

export const mutedText = 'text-muted';
export const bodyText = 'text-fg-body';
export const label = 'mb-1 block text-xs font-medium text-muted';
/** 12px / 600 / uppercase / 0.05em (table headers, section eyebrows). */
export const eyebrow = 'text-xs font-semibold uppercase tracking-[0.05em] text-muted';

/** Chip tones: semantic (status, counts) chips are weight 600, descriptive chips weight 400 (see `Chip`). */
export type ChipTone = 'neutral' | 'accent' | 'purple' | 'purple-solid' | 'amber' | 'green' | 'red';

const CHIP_TONES: Record<ChipTone, string> = {
  neutral: 'bg-chip text-fg-body',
  accent: 'bg-accent-chip text-accent-text',
  purple: 'bg-purple-chip text-purple-text',
  /** "N questions" pill on the board banner. */
  'purple-solid': 'bg-purple text-white',
  amber: 'bg-amber-chip text-amber-text',
  green: 'bg-green-chip text-green-text',
  red: 'bg-red-bg text-red-text',
};

/** Chip / badge box: `padding 1px 8px; 12px; radius 999px`. */
export const chip = 'inline-flex items-center whitespace-nowrap rounded-full px-2 py-px text-xs';
export function chipTone(tone: ChipTone): string {
  return CHIP_TONES[tone];
}

/** Segmented control track (`background surface-muted; padding 3px; radius 8px; gap 4px`). */
export const segTrack = 'inline-flex flex-wrap gap-1 rounded-ctl bg-surface-muted p-[3px]';
/** A segmented-control tab (`padding 5px 12px; radius 6px`). */
export function segTab(active: boolean): string {
  return `rounded-seg border-0 px-3 py-[5px] text-[13px] leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
    active ? 'bg-surface font-semibold text-fg shadow-sm' : 'text-fg-body hover:text-fg'
  }`;
}

export type PillTone = 'neutral' | 'purple';

/** Outline filter pill (`padding 6px 12px; radius 999px; 13px`); `purple` for "Needs input N". */
export function pillOutline(active: boolean, tone: PillTone = 'neutral'): string {
  const base =
    'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';
  if (tone === 'purple') {
    return `${base} border-purple-border ${active ? 'bg-purple-chip font-semibold text-purple-text' : 'bg-surface text-purple-text hover:bg-purple-panel'}`;
  }
  return `${base} ${active ? 'border-primary-btn bg-primary-btn font-semibold text-primary-btn-fg' : 'border-line-input bg-surface text-fg hover:bg-bg'}`;
}

/** Ring of the keyboard-selected card (j / k): `box-shadow 0 0 0 2px accent`. */
export const selectedRing = 'ring-2 ring-accent';
/** Left inset of a keyboard-selected row (`inset 3px 0 0`). */
export const selectedInset = 'shadow-[inset_3px_0_0_var(--awm-accent)]';
