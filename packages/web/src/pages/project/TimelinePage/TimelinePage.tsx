import { TIMELINE_MAX_ROWS } from '@awm/shared';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useTaskIndex, useTimeline } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SessionCard } from '@/components/timeline/SessionCard';
import { TimelineChart } from '@/components/timeline/TimelineChart';
import { TimelineLegend } from '@/components/timeline/TimelineLegend';
import { TimeTravelScrubber } from '@/components/timeTravel/TimeTravelScrubber';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { useTick } from '@/hooks/useTick';
import {
  type ActiveSession,
  chartWindow,
  DEFAULT_TIMELINE_RANGE,
  laneKey,
  parseTimelineRange,
  settleOpenSessions,
  TIMELINE_RANGES,
} from '@/lib/activity/timeline';
import { formatDuration } from '@/lib/format';
import { projectHref } from '@/lib/nav/hrefs';
import { modelTier } from '@/lib/tasks/models';

/**
 * Session timeline tab (CONTRACT "Session timeline"): range control in the tab bar (`1`-`4`), description +
 * legend line (the range is remembered, scope `timeline`; a URL param wins), chart card, then the selected-session card beside the time-travel card over the same window.
 */
export function TimelinePage() {
  const { projectId = '' } = useParams();
  const [range, setRange] = useSearchParamState('range', parseTimelineRange, {
    default: DEFAULT_TIMELINE_RANGE,
    persist: 'timeline',
  });
  const timeline = useTimeline(projectId, range);
  // Archived tasks still resolve to a title (only unknown ids are "deleted task").
  const index = useTaskIndex(projectId, true);
  const tick = useTick(30_000);
  const [active, setActive] = useState<ActiveSession | null>(null);

  const titles = useMemo(() => new Map((index.data?.tasks ?? []).map((t) => [t.id, t.title])), [index.data]);
  const keys = useMemo(
    () => new Map((index.data?.tasks ?? []).flatMap((t): Array<[string, string]> => (t.key ? [[t.id, t.key]] : []))),
    [index.data],
  );

  // The 30 s tick slides a live window and grows open bars with the client clock (no refetch: heartbeats only patch
  // the lanes' lastSeenAt); a bar whose agent stopped being live closes at its lastSeenAt.
  const win = timeline.data ? chartWindow(timeline.data, tick) : null;
  const nowMs = win?.nowMs;
  const data = useMemo(
    () => (timeline.data && nowMs !== undefined ? settleOpenSessions(timeline.data, nowMs) : timeline.data),
    [timeline.data, nowMs],
  );
  const activeLane = active && data ? data.lanes.find((l) => laneKey(l) === active.lane) : undefined;
  const activeSession = active ? activeLane?.sessions.find((s) => s.start === active.session) : undefined;

  const effort = activeSession?.effort;
  const effortTokens =
    effort && effort.inputTokens + effort.outputTokens > 0 ? effort.inputTokens + effort.outputTokens : null;

  return (
    <div className="flex flex-col gap-4">
      <TabBarSlot placement="inline">
        <SegmentedControl
          aria-label="Time range"
          triggerClassName="py-1 leading-[19px]"
          options={TIMELINE_RANGES.map((r) => ({ id: r.id, label: r.label, tip: r.tip }))}
          value={range}
          onChange={setRange}
        />
      </TabBarSlot>

      <div className="flex flex-wrap justify-between gap-3 text-[13px] text-muted">
        <span>What each agent worked on, session by session. Bars are task time, gaps are idle time.</span>
        <TimelineLegend
          className="ml-auto"
          gapTip={data && `A gap over ${formatDuration(data.gapMs)} starts a new session.`}
        />
      </div>

      {data?.truncated && (
        <p className="rounded-ctl border border-amber-chip bg-amber-chip px-3 py-2 text-sm text-amber-text">
          Showing the most recent {TIMELINE_MAX_ROWS.toLocaleString()} events of this range; earlier sessions are cut
          off.
        </p>
      )}

      {timeline.isPending && <Loading />}
      {timeline.error && !data && (
        <EmptyState title="Could not load the timeline" description={timeline.error.message}>
          <Button asChild>
            <Link to={projectHref(projectId)}>Back to the board</Link>
          </Button>
        </EmptyState>
      )}
      {data && win && data.lanes.length === 0 && (
        <EmptyState
          title="No agent activity in this range"
          description="Pick a longer range to see earlier sessions."
        />
      )}
      {data && win && data.lanes.length > 0 && (
        <Card className="overflow-hidden">
          <TimelineChart
            timeline={data}
            win={win}
            projectId={projectId}
            titles={titles}
            keys={keys}
            active={active}
            onActiveChange={setActive}
          />
        </Card>
      )}
      {data && win && (
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          {data.lanes.length > 0 && (
            <SessionCard
              lane={activeLane ?? null}
              session={activeSession ?? null}
              win={win}
              projectId={projectId}
              titles={titles}
              pinned={!!active?.pinned}
              onClose={() => setActive(null)}
              tokens={effortTokens}
              model={modelTier(effort?.model)}
            />
          )}
          <TimeTravelScrubber projectId={projectId} fromMs={win.fromMs} toMs={win.toMs} />
        </div>
      )}
    </div>
  );
}
