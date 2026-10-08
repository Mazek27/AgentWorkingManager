import { useState } from 'react';
import { Link } from 'react-router';
import type { Timeline, TimelineLane, TimelineMarker, TimelineSession } from '@awm/shared';
import { useHotkeys } from '../../hooks/useHotkeys';
import { agentState, agentStateTitle } from '../../lib/format';
import { formatDuration } from '../../lib/metrics';
import {
  MARKER_CLASSES,
  MARKER_LABELS,
  axisTicks,
  barLayout,
  formatClock,
  sessionEnd,
  sessionLabel,
  toPercent,
} from '../../lib/timeline';
import { mutedText } from '../../lib/ui';
import { LiveDot } from '../LiveDot';

type Win = { fromMs: number; toMs: number; nowMs: number };
/** Selected bar: lane key (agent id, `ui`) + session start, so a refetch that reorders lanes keeps it. */
type Active = { lane: string; session: string; pinned: boolean };

const laneKey = (lane: TimelineLane) => lane.agentId ?? 'ui';

const taskHref = (projectId: string, taskId: string) => `/projects/${projectId}/tasks/${taskId}`;

function TaskLinks({ projectId, ids, titles }: { projectId: string; ids: string[]; titles: Map<string, string> }) {
  if (ids.length === 0) return <p className={`text-xs ${mutedText}`}>No task touched (registration, notes, messages).</p>;
  return (
    <ul className="mt-1 space-y-0.5">
      {ids.map((id) => {
        const title = titles.get(id);
        return (
          <li key={id} className="truncate text-xs">
            {title ? (
              <Link to={taskHref(projectId, id)} className="text-blue-700 hover:underline dark:text-blue-400">
                {title}
              </Link>
            ) : (
              <span className={`italic ${mutedText}`}>deleted task</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Details({
  lane,
  session,
  win,
  projectId,
  titles,
  pinned,
  onClose,
}: {
  lane: TimelineLane;
  session: TimelineSession;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  pinned: boolean;
  onClose: () => void;
}) {
  const start = Date.parse(session.start);
  const end = sessionEnd(session, win.nowMs);
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="text-sm">
          <span className="font-medium">{lane.name}</span>
          <span className={`ml-2 text-xs tabular-nums ${mutedText}`}>
            {formatClock(start)}-{session.open ? 'now' : formatClock(end)} · {formatDuration(end - start)} · {session.eventCount}{' '}
            {session.eventCount === 1 ? 'event' : 'events'}
          </span>
        </div>
        <TaskLinks projectId={projectId} ids={session.taskIds} titles={titles} />
      </div>
      {pinned && (
        <button
          type="button"
          onClick={onClose}
          aria-label="Close session details"
          className="shrink-0 text-xs text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200"
        >
          ✕
        </button>
      )}
    </div>
  );
}

function Marker({ marker, win, projectId, titles }: { marker: TimelineMarker; win: Win; projectId: string; titles: Map<string, string> }) {
  const at = Date.parse(marker.at);
  const title = marker.taskId ? titles.get(marker.taskId) : undefined;
  const label = `${MARKER_LABELS[marker.kind]}${marker.subtaskId ? ' (subtask)' : ''}: ${title ?? 'deleted task'}, ${formatClock(at)}`;
  const className = `absolute top-6 block size-2.5 -translate-x-1/2 rotate-45 rounded-[1px] ring-1 ring-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:ring-zinc-900 ${MARKER_CLASSES[marker.kind]}`;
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
  ticks,
  projectId,
  titles,
  active,
  setActive,
}: {
  lane: TimelineLane;
  win: Win;
  ticks: Array<{ left: number }>;
  projectId: string;
  titles: Map<string, string>;
  active: Active | null;
  setActive: (a: Active | null) => void;
}) {
  const ui = lane.agentId === null;
  const agent = lane.lastSeenAt ? { lastSeenAt: lane.lastSeenAt, staleAt: lane.staleAt } : null;
  const nowLeft = win.nowMs >= win.fromMs && win.nowMs <= win.toMs ? toPercent(win.nowMs, win.fromMs, win.toMs) : null;
  const key = laneKey(lane);
  const mine = active?.lane === key ? active : null;
  const barColor = ui
    ? 'bg-slate-300 hover:bg-slate-400 dark:bg-zinc-600 dark:hover:bg-zinc-500'
    : 'bg-blue-500 hover:bg-blue-600 dark:bg-blue-400 dark:hover:bg-blue-300';

  return (
    <div className="flex border-b border-slate-100 last:border-0 dark:border-zinc-800/60">
      <div className="flex w-40 shrink-0 items-center gap-1.5 py-2 pr-2">
        {agent ? <LiveDot state={agentState(agent, win.nowMs)} title={agentStateTitle(agent, win.nowMs)} /> : <span className="size-2" />}
        <span className={`min-w-0 truncate text-sm ${ui ? mutedText : 'font-medium'}`} title={lane.name}>
          {lane.name}
        </span>
        <span className={`ml-auto shrink-0 text-xs tabular-nums ${mutedText}`} title={`${lane.eventCount} events in this range`}>
          {lane.eventCount}
        </span>
      </div>
      <div
        className="relative h-10 flex-1"
        onMouseLeave={() => {
          if (mine && !mine.pinned) setActive(null);
        }}
      >
        {ticks.map((t) => (
          <span key={t.left} className="absolute inset-y-0 w-px bg-slate-100 dark:bg-zinc-800" style={{ left: `${t.left}%` }} />
        ))}
        {nowLeft !== null && (
          <span className="absolute inset-y-0 z-10 w-px bg-rose-500 dark:bg-rose-400" style={{ left: `${nowLeft}%` }} aria-hidden />
        )}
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
              aria-expanded={selected}
              onMouseEnter={() => {
                if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
              }}
              onFocus={() => {
                if (!active?.pinned) setActive({ lane: key, session: s.start, pinned: false });
              }}
              onClick={() => setActive(selected && mine?.pinned ? null : { lane: key, session: s.start, pinned: true })}
              className={`absolute top-1.5 h-4 rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 dark:focus-visible:ring-offset-zinc-900 ${barColor} ${selected ? 'ring-2 ring-blue-300 dark:ring-blue-200' : ''}`}
              style={{ left: `${left}%`, width: `max(6px, ${width}%)` }}
            >
              {s.open && (
                <span className="absolute inset-y-0 right-0 w-1.5 animate-pulse rounded-r-sm bg-blue-200 dark:bg-blue-100" />
              )}
            </button>
          );
        })}
        {lane.markers.map((m, i) => (
          <Marker key={`${m.at}-${i}`} marker={m} win={win} projectId={projectId} titles={titles} />
        ))}
      </div>
    </div>
  );
}

/**
 * Gantt-style lanes (one per agent, the UI lane last) over a time axis; div + percentage layout, no chart
 * library. `win` is the displayed window (see `chartWindow`), `titles` resolves task ids.
 */
export function TimelineChart({
  timeline,
  win,
  projectId,
  titles,
}: {
  timeline: Timeline;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
}) {
  const [active, setActive] = useState<Active | null>(null);
  useHotkeys({ Escape: () => (active ? setActive(null) : false) });
  const ticks = axisTicks(win.fromMs, win.toMs);
  const activeLane = active ? timeline.lanes.find((l) => laneKey(l) === active.lane) : undefined;
  const activeSession = active ? activeLane?.sessions.find((s) => s.start === active.session) : undefined;

  return (
    <div>
      <div className="overflow-x-auto">
      <div className="min-w-[640px]">
        <div className="flex">
          <div className="w-40 shrink-0" />
          <div className="relative h-6 flex-1 border-b border-slate-200 dark:border-zinc-800" aria-hidden>
            {ticks.map((t) => (
              <span
                key={t.at}
                className={`absolute bottom-1 -translate-x-1/2 text-xs whitespace-nowrap tabular-nums ${mutedText}`}
                style={{ left: `${t.left}%` }}
              >
                {t.label}
              </span>
            ))}
          </div>
        </div>
        {timeline.lanes.map((lane) => (
          <Lane
            key={laneKey(lane)}
            lane={lane}
            win={win}
            ticks={ticks}
            active={active}
            setActive={setActive}
            projectId={projectId}
            titles={titles}
          />
        ))}
      </div>
      </div>
      <div className="mt-3 min-h-14 border-t border-slate-200 pt-2 dark:border-zinc-800" aria-live="polite">
        {activeLane && activeSession ? (
          <Details
            lane={activeLane}
            session={activeSession}
            win={win}
            projectId={projectId}
            titles={titles}
            pinned={!!active?.pinned}
            onClose={() => setActive(null)}
          />
        ) : (
          <p className={`text-xs ${mutedText}`}>Hover, focus or tap a bar for its tasks; click to keep the details open.</p>
        )}
      </div>
    </div>
  );
}
