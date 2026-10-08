import type { Timeline } from '@awm/shared';
import { useHotkeys } from '@/hooks/useHotkeys';
import { axisTicks } from '@/lib/timeline';
import { TimelineLane } from './TimelineLane';
import { laneKey } from './types';
import type { ActiveSession, Win } from './types';
export { laneKey, type ActiveSession } from './types';

/**
 * Gantt-style lanes (one per agent, the UI lane last) over a time axis: a `150px minmax(0, 1fr)` grid, bars
 * 24px / radius 6px at percentage positions, open sessions with the accent glow, markers at the top. Hover /
 * focus selects a session, click pins it, Esc clears; the selection is controlled by the page, which renders the
 * `SessionPanel` below the chart. `win` is the displayed window (see `chartWindow`), `titles` resolves task ids.
 */
export function TimelineChart({
  timeline,
  win,
  projectId,
  titles,
  active,
  onActiveChange,
}: {
  timeline: Timeline;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  active: ActiveSession | null;
  onActiveChange: (a: ActiveSession | null) => void;
}) {
  useHotkeys({ Escape: () => (active ? onActiveChange(null) : false) });
  const ticks = axisTicks(win.fromMs, win.toMs);

  return (
    <div className="overflow-x-auto">
      <div className="grid min-w-[760px] grid-cols-[150px_minmax(0,1fr)]">
        <div className="border-b border-line" />
        <div className="relative h-8 overflow-hidden border-b border-line" aria-hidden>
          {ticks.map((t) => (
            <span
              key={t.at}
              className="absolute inset-y-0 flex items-center whitespace-nowrap border-l border-divider pl-1.5 text-xs tabular-nums text-muted"
              style={{ left: `${t.left}%` }}
            >
              {t.label}
            </span>
          ))}
        </div>
        {timeline.lanes.map((lane, i) => (
          <TimelineLane
            key={laneKey(lane)}
            lane={lane}
            win={win}
            active={active}
            setActive={onActiveChange}
            projectId={projectId}
            titles={titles}
            last={i === timeline.lanes.length - 1}
          />
        ))}
      </div>
    </div>
  );
}
