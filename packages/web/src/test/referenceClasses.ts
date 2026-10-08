/**
 * Reference class strings of the hand-written UI before the shadcn primitives (the former `src/lib/ui.ts`, WCR-11
 * deleted it). Test-only: the `ui/` primitive tests assert that their variants still produce exactly these looks
 * (1:1 visuals). App code uses the primitives (`Button`, `Input`, `Card`, `Label`, `Tabs`, `Toggle`, ...).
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

export const label = 'mb-1 block text-xs font-medium text-muted';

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

