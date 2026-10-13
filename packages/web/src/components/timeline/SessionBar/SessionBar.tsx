import type { TimelineLane, TimelineSession } from '@awm/shared';
import { Tip } from '@/components/ui/Tooltip';
import { BAR_TONE_CLASSES, barLabel, barLayout, barTone, sessionLabel, type Win } from '@/lib/activity/timeline';
import { cn } from '@/lib/utils';

/**
 * One session bar (28px, radius 6px) at its percentage position in the lane track: inline text `AWM-277 · 2h14`
 * (see `barLabel`), coloured by `barTone`. Hover / focus calls `onPreview`, click `onToggle` (pin / unpin).
 * `selected` draws the ring, `pinned` is `aria-pressed`; an open session has the accent glow.
 */
export function SessionBar({
  lane,
  session,
  win,
  keys,
  selected,
  pinned,
  onPreview,
  onToggle,
}: {
  lane: TimelineLane;
  session: TimelineSession;
  win: Win;
  keys: Map<string, string>;
  selected: boolean;
  pinned: boolean;
  onPreview: () => void;
  onToggle: () => void;
}) {
  const { left, width } = barLayout(session, win);
  // Under ~4% of the track (about 40px) the text would be a clipped glyph: no padding, no inline text (aria-label stays).
  const narrow = width < 4;
  const label = sessionLabel(lane.name, session, win.nowMs);
  return (
    <Tip content={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={selected && pinned}
        onMouseEnter={onPreview}
        onFocus={onPreview}
        onClick={onToggle}
        className={cn(
          'absolute inset-y-0 overflow-hidden whitespace-nowrap rounded-seg text-left text-[11px] font-semibold transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
          narrow ? 'px-0 text-transparent' : 'px-2',
          BAR_TONE_CLASSES[barTone(lane, session, win.nowMs)],
          session.open && 'shadow-[0_0_0_3px_var(--awm-accent-glow)]',
          selected && 'ring-2 ring-fg ring-offset-2 ring-offset-surface',
        )}
        style={{ left: `min(${left}%, calc(100% - max(6px, ${width}%)))`, width: `max(6px, ${width}%)` }}
      >
        {narrow ? null : barLabel(session, keys, win.nowMs)}
      </button>
    </Tip>
  );
}
