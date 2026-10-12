import type { TimelineLane as TimelineLaneData } from '@awm/shared';
import { LaneLabel } from '@/components/timeline/LaneLabel';
import { Tip } from '@/components/ui/Tooltip';
import { barLayout, laneKey, sessionLabel, type ActiveSession, type Win } from '@/lib/activity/timeline';
import { cn } from '@/lib/utils';
import { TimelineMarker } from './TimelineMarker';

/** One lane of the chart: its `LaneLabel` cell, then the session bars (hover / focus selects, click pins) and markers. */
export function TimelineLane({
  lane,
  win,
  projectId,
  titles,
  active,
  setActive,
  last,
}: {
  lane: TimelineLaneData;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  active: ActiveSession | null;
  setActive: (a: ActiveSession | null) => void;
  last: boolean;
}) {
  const ui = lane.agentId === null;
  const key = laneKey(lane);
  const mine = active?.lane === key ? active : null;
  const border = last ? undefined : 'border-b border-divider';
  const barColor = ui ? 'bg-dot-idle hover:bg-col-todo' : 'bg-accent hover:bg-accent-text';

  return (
    <>
      <LaneLabel lane={lane} nowMs={win.nowMs} className={border} />
      <div
        className={cn('relative h-[76px]', border)}
        onMouseLeave={() => {
          if (mine && !mine.pinned) setActive(null);
        }}
      >
        {lane.sessions.map((s) => {
          const { left, width } = barLayout(s, win);
          const label = sessionLabel(lane.name, s, win.nowMs);
          const selected = mine?.session === s.start;
          return (
            <Tip key={s.start} content={label}>
              <button
                type="button"
                aria-label={label}
                aria-pressed={selected && !!mine?.pinned}
                onMouseEnter={() => {
                  if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
                }}
                onFocus={() => {
                  if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
                }}
                onClick={() => setActive(selected && mine?.pinned ? null : { lane: key, session: s.start, pinned: true })}
                className={cn(
                  'absolute top-[26px] h-6 rounded-seg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                  barColor,
                  s.open && 'shadow-[0_0_0_3px_var(--awm-accent-glow)]',
                  selected && 'ring-2 ring-fg ring-offset-2 ring-offset-surface',
                )}
                style={{ left: `${left}%`, width: `max(6px, ${width}%)` }}
              />
            </Tip>
          );
        })}
        {lane.markers.map((m, i) => (
          <TimelineMarker key={`${m.at}-${i}`} marker={m} win={win} projectId={projectId} titles={titles} />
        ))}
      </div>
    </>
  );
}
