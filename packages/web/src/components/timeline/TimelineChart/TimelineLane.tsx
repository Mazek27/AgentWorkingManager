import type { TimelineLane as TimelineLaneData } from '@awm/shared';
import { LaneLabel } from '@/components/timeline/LaneLabel';
import { IdleGap, SessionBar } from '@/components/timeline/SessionBar';
import { laneKey, laneState, sessionEnd, type ActiveSession, type Win } from '@/lib/activity/timeline';
import { cn } from '@/lib/utils';
import { TimelineMarker } from './TimelineMarker';

/**
 * One lane of the chart (44px row, divider below): its `LaneLabel` cell, then a 28px track with the session bars
 * (hover / focus selects, click pins), hatched idle gaps between consecutive sessions of an agent (and from the last
 * closed session to now while the agent is idle) and, with `showMarkers`, the markers.
 */
export function TimelineLane({
  lane,
  win,
  projectId,
  titles,
  keys,
  active,
  setActive,
  showMarkers,
  last,
}: {
  lane: TimelineLaneData;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  keys: Map<string, string>;
  active: ActiveSession | null;
  setActive: (a: ActiveSession | null) => void;
  showMarkers: boolean;
  last: boolean;
}) {
  const key = laneKey(lane);
  const mine = active?.lane === key ? active : null;
  const sessions = [...lane.sessions].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const gaps: Array<{ from: number; to: number }> = [];
  if (lane.agentId !== null) {
    for (let i = 1; i < sessions.length; i++) gaps.push({ from: sessionEnd(sessions[i - 1]!, win.nowMs), to: Date.parse(sessions[i]!.start) });
    const tail = sessions[sessions.length - 1];
    if (tail && !tail.open && laneState(lane, win.nowMs) === 'idle') gaps.push({ from: sessionEnd(tail, win.nowMs), to: win.nowMs });
  }

  return (
    <div className={cn('grid h-11 grid-cols-[200px_minmax(0,1fr)] items-center gap-x-2.5', !last && 'border-b border-divider')}>
      <LaneLabel lane={lane} nowMs={win.nowMs} />
      <div
        className="relative h-7"
        onMouseLeave={() => {
          if (mine && !mine.pinned) setActive(null);
        }}
      >
        {gaps.map((g, i) => (
          <IdleGap key={i} fromMs={g.from} toMs={g.to} win={win} />
        ))}
        {sessions.map((s) => (
          <SessionBar
            key={s.start}
            lane={lane}
            session={s}
            win={win}
            keys={keys}
            selected={mine?.session === s.start}
            pinned={!!mine?.pinned}
            onPreview={() => {
              if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
            }}
            onToggle={() => setActive(mine?.session === s.start && mine.pinned ? null : { lane: key, session: s.start, pinned: true })}
          />
        ))}
        {showMarkers &&
          lane.markers.map((m, i) => <TimelineMarker key={`${m.at}-${i}`} marker={m} win={win} projectId={projectId} titles={titles} />)}
      </div>
    </div>
  );
}
