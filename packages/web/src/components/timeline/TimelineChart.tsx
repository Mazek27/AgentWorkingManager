import { Link } from 'react-router';
import type { Timeline, TimelineLane, TimelineMarker } from '@awm/shared';
import { useHotkeys } from '../../hooks/useHotkeys';
import { MARKER_CLASSES, MARKER_LABELS, axisTicks, barLayout, formatClock, sessionLabel, toPercent } from '../../lib/timeline';
import { LaneLabel } from './LaneLabel';

type Win = { fromMs: number; toMs: number; nowMs: number };
/** Selected bar: lane key (agent id, `ui`) + session start, so a refetch that reorders lanes keeps it. */
export type ActiveSession = { lane: string; session: string; pinned: boolean };

export const laneKey = (lane: TimelineLane) => lane.agentId ?? 'ui';

const taskHref = (projectId: string, taskId: string) => `/projects/${projectId}/tasks/${taskId}`;

/** Marker: 9px square rotated 45° at the top of the lane (done green, blocked amber, question purple). */
function Marker({ marker, win, projectId, titles }: { marker: TimelineMarker; win: Win; projectId: string; titles: Map<string, string> }) {
  const at = Date.parse(marker.at);
  const title = marker.taskId ? titles.get(marker.taskId) : undefined;
  const label = `${MARKER_LABELS[marker.kind]}${marker.subtaskId ? ' (subtask)' : ''}: ${title ?? 'deleted task'}, ${formatClock(at)}`;
  const className = `absolute top-[10px] block size-[9px] -translate-x-1/2 rotate-45 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${MARKER_CLASSES[marker.kind]}`;
  const style = { left: `${toPercent(at, win.fromMs, win.toMs)}%` };
  return title && marker.taskId ? (
    <Link to={taskHref(projectId, marker.taskId)} className={className} style={style} title={label} aria-label={label} />
  ) : (
    <span tabIndex={0} className={className} style={style} title={label} aria-label={label} />
  );
}

function Lane({
  lane,
  win,
  projectId,
  titles,
  active,
  setActive,
  last,
}: {
  lane: TimelineLane;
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
  const border = last ? '' : 'border-b border-divider';
  const barColor = ui ? 'bg-dot-idle hover:bg-col-todo' : 'bg-accent hover:bg-accent-text';

  return (
    <>
      <LaneLabel lane={lane} nowMs={win.nowMs} className={border} />
      <div
        className={`relative h-[76px] ${border}`}
        onMouseLeave={() => {
          if (mine && !mine.pinned) setActive(null);
        }}
      >
        {lane.sessions.map((s) => {
          const { left, width } = barLayout(s, win);
          const label = sessionLabel(lane.name, s, win.nowMs);
          const selected = mine?.session === s.start;
          return (
            <button
              key={s.start}
              type="button"
              aria-label={label}
              title={label}
              aria-pressed={selected && !!mine?.pinned}
              onMouseEnter={() => {
                if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
              }}
              onFocus={() => {
                if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
              }}
              onClick={() => setActive(selected && mine?.pinned ? null : { lane: key, session: s.start, pinned: true })}
              className={`absolute top-[26px] h-6 rounded-seg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${barColor} ${
                s.open ? 'shadow-[0_0_0_3px_var(--awm-accent-glow)]' : ''
              } ${selected ? 'ring-2 ring-fg ring-offset-2 ring-offset-surface' : ''}`}
              style={{ left: `${left}%`, width: `max(6px, ${width}%)` }}
            />
          );
        })}
        {lane.markers.map((m, i) => (
          <Marker key={`${m.at}-${i}`} marker={m} win={win} projectId={projectId} titles={titles} />
        ))}
      </div>
    </>
  );
}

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
          <Lane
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
