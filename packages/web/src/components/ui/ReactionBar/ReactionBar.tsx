import { REACTION_EMOJIS, type ReactionEmoji, type ReactionSummary } from '@awm/shared';
import type { KeyboardEvent } from 'react';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

/** Words for each emoji (screen-reader names). */
const EMOJI_NAMES: Record<ReactionEmoji, string> = {
  '👍': 'thumbs up',
  '👎': 'thumbs down',
  '✅': 'done',
  '👀': 'looking',
};

/** Compact count: 1234 -> "1.2K". */
export function compactCount(n: number): string {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

/** Tooltip text: who reacted ("Alice, main and 3 more"). */
export function reactorsText(r: Pick<ReactionSummary, 'count' | 'by'>): string {
  const more = r.count - r.by.length;
  return more > 0 ? `${r.by.join(', ')} and ${more} more` : r.by.join(', ');
}

/** Accessible name of one emoji button: "thumbs up, 2 reactions, you reacted". */
export function reactionLabel(emoji: ReactionEmoji, r: ReactionSummary | undefined): string {
  const count = r?.count ?? 0;
  const parts = [EMOJI_NAMES[emoji], `${count} ${count === 1 ? 'reaction' : 'reactions'}`];
  if (r?.mine) parts.push('you reacted');
  return parts.join(', ');
}

/** Left / Right / Home / End move the focus between the buttons of the bar (roving, no wrap-around trap). */
function onArrowKeys(e: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0 || buttons.length === 0) return;
  e.preventDefault();
  const next =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? buttons.length - 1
        : (at + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
}

export interface ReactionBarProps {
  reactions: ReactionSummary[];
  /** Toggles the viewer's reaction; without it the bar is read-only and shows only the used emoji. */
  onToggle?: (emoji: ReactionEmoji) => void;
  /** A toggle is in flight: the buttons stay visible but ignore clicks. */
  pending?: boolean;
  /** Accessible name of the group. */
  label?: string;
  className?: string;
}

/**
 * Emoji reactions in one pill (affectUI `reaction-bar` pattern): each emoji is a toggle button (`aria-pressed` =
 * the viewer reacted) with its count, a tooltip listing who reacted, and arrow-key navigation between the buttons.
 * Unused emoji stay quiet until hovered; read-only bars (no `onToggle`) show only the used ones, or nothing.
 */
export function ReactionBar({
  reactions,
  onToggle,
  pending = false,
  label = 'Reactions',
  className,
}: ReactionBarProps) {
  const byEmoji = new Map(reactions.map((r) => [r.emoji, r]));
  const shown = onToggle ? [...REACTION_EMOJIS] : REACTION_EMOJIS.filter((e) => byEmoji.has(e));
  if (shown.length === 0) return null;
  return (
    <div
      role="group"
      aria-label={label}
      onKeyDown={onArrowKeys}
      className={cn(
        'group/reactions inline-flex items-center rounded-full border border-line-input bg-surface p-0.5 text-xs',
        className,
      )}
    >
      {shown.map((emoji) => {
        const r = byEmoji.get(emoji);
        const count = r?.count ?? 0;
        const cls = cn(
          'inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-full px-1.5 tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
          r?.mine ? 'bg-accent-bg font-semibold text-accent-text' : 'text-fg-body',
          count === 0 && 'opacity-50 group-hover/reactions:opacity-100 focus-visible:opacity-100',
          onToggle && !pending && 'hover:bg-chip',
        );
        const content = (
          <>
            <span aria-hidden="true">{emoji}</span>
            {count > 0 && <span aria-hidden="true">{compactCount(count)}</span>}
          </>
        );
        const tip = r ? reactorsText(r) : '';
        return onToggle ? (
          <Tip key={emoji} content={tip}>
            <button
              type="button"
              className={cls}
              aria-pressed={r?.mine ?? false}
              aria-label={reactionLabel(emoji, r)}
              aria-disabled={pending || undefined}
              data-emoji={emoji}
              onClick={() => {
                if (!pending) onToggle(emoji);
              }}
            >
              {content}
            </button>
          </Tip>
        ) : (
          <Tip key={emoji} content={tip}>
            <span className={cls} role="img" aria-label={reactionLabel(emoji, r)} data-emoji={emoji}>
              {content}
            </span>
          </Tip>
        );
      })}
    </div>
  );
}
