import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { TIMELINE_MAX_ROWS } from '@awm/shared';
import { useTasks, useTimeline } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SessionPanel } from '@/components/timeline/SessionPanel';
import { TimelineChart, laneKey, type ActiveSession } from '@/components/timeline/TimelineChart';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useHotkeys } from '@/hooks/useHotkeys';
import { useTick } from '@/hooks/useTick';
import { DEFAULT_TIMELINE_RANGE, MARKER_CLASSES, TIMELINE_RANGES, chartWindow, parseTimelineRange, type TimelineRange } from '@/lib/timeline';
import { btn, card } from '@/lib/ui';
import { formatDuration } from '@/lib/format';

const LEGEND_MARKERS = [
  { kind: 'done', label: 'Done' },
  { kind: 'blocked', label: 'Blocked' },
  { kind: 'question', label: 'Question' },
] as const;

/** Legend line: blue bar "Agent session", grey bar "UI edits", diamonds Done / Blocked / Question. */
function Legend() {
  return (
    <span className="flex flex-wrap gap-3.5">
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-2 w-3.5 rounded-[2px] bg-accent" />
        Agent session
      </span>
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-2 w-3.5 rounded-[2px] bg-dot-idle" />
        UI edits
      </span>
      {LEGEND_MARKERS.map((m) => (
        <span key={m.kind} className="flex items-center gap-1.5">
          <span className={`inline-block size-2 rotate-45 ${MARKER_CLASSES[m.kind]}`} />
          {m.label}
        </span>
      ))}
    </span>
  );
}

/**
 * Session timeline tab (CONTRACT "Session timeline"): range control in the tab bar (`1`-`4`), description +
 * legend line, chart card and the selected-session panel below it.
 */
export function TimelinePage() {
  const { projectId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const range = parseTimelineRange(searchParams.get('range'));
  const timeline = useTimeline(projectId, range);
  // Archived tasks still resolve to a title (only unknown ids are "deleted task").
  const tasks = useTasks(projectId, { includeArchived: true });
  const tick = useTick(30_000);
  const [active, setActive] = useState<ActiveSession | null>(null);

  const titles = useMemo(() => new Map((tasks.data ?? []).map((t) => [t.id, t.title])), [tasks.data]);
  const setRange = (r: TimelineRange) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (r === DEFAULT_TIMELINE_RANGE) next.delete('range');
        else next.set('range', r);
        return next;
      },
      { replace: true },
    );
  useHotkeys(Object.fromEntries(TIMELINE_RANGES.map((r, i) => [String(i + 1), () => setRange(r.id)])));

  const data = timeline.data;
  const win = data ? chartWindow(data, tick) : null;
  const activeLane = active && data ? data.lanes.find((l) => laneKey(l) === active.lane) : undefined;
  const activeSession = active ? activeLane?.sessions.find((s) => s.start === active.session) : undefined;

  return (
    <div className="flex flex-col gap-[18px]">
      <TabBarSlot>
        <SegmentedControl
          aria-label="Time range"
          options={TIMELINE_RANGES.map((r, i) => ({ id: r.id, label: r.label, title: `Last ${r.label} (${i + 1})` }))}
          value={range}
          onChange={setRange}
        />
      </TabBarSlot>

      <div className="flex flex-wrap justify-between gap-3 text-[13px] text-muted">
        <span>
          Bars are sessions of writes (task, subtask, note and message changes).
          {data && ` A gap over ${formatDuration(data.gapMs)} starts a new session.`}
        </span>
        <Legend />
      </div>

      {data?.truncated && (
        <p className="rounded-ctl border border-amber-chip bg-amber-chip px-3 py-2 text-sm text-amber-text">
          Showing the most recent {TIMELINE_MAX_ROWS.toLocaleString()} events of this range; earlier sessions are cut off.
        </p>
      )}

      {timeline.isPending && <Loading />}
      {timeline.error && !data && (
        <EmptyState title="Could not load the timeline" description={timeline.error.message}>
          <Link to={`/projects/${projectId}`} className={btn}>
            Back to the board
          </Link>
        </EmptyState>
      )}
      {data && win && data.lanes.length === 0 && (
        <EmptyState title="No agent activity in this range" description="Pick a longer range to see earlier sessions." />
      )}
      {data && win && data.lanes.length > 0 && (
        <>
          <div className={`${card} overflow-hidden`}>
            <TimelineChart timeline={data} win={win} projectId={projectId} titles={titles} active={active} onActiveChange={setActive} />
          </div>
          <SessionPanel
            lane={activeLane ?? null}
            session={activeSession ?? null}
            win={win}
            projectId={projectId}
            titles={titles}
            pinned={!!active?.pinned}
            onClose={() => setActive(null)}
          />
        </>
      )}
    </div>
  );
}
