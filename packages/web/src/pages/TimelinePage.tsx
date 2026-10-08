import { useMemo } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { TIMELINE_MAX_ROWS } from '@awm/shared';
import { useProject, useTasks, useTimeline } from '../api/queries';
import { EmptyState, Loading } from '../components/EmptyState';
import { TimelineChart } from '../components/timeline/TimelineChart';
import { useHotkeys } from '../hooks/useHotkeys';
import { useTick } from '../hooks/useTick';
import { formatDuration } from '../lib/metrics';
import { MARKER_CLASSES, MARKER_LABELS, TIMELINE_RANGES, chartWindow, parseTimelineRange, type TimelineRange } from '../lib/timeline';
import { btn, card, mutedText } from '../lib/ui';

function RangeTabs({ range, onChange }: { range: TimelineRange; onChange: (r: TimelineRange) => void }) {
  return (
    <div className="flex flex-wrap gap-1" role="tablist" aria-label="Time range">
      {TIMELINE_RANGES.map((r, i) => (
        <button
          key={r.id}
          type="button"
          role="tab"
          aria-selected={range === r.id}
          title={`Last ${r.label} (${i + 1})`}
          onClick={() => onChange(r.id)}
          className={`rounded-md px-2.5 py-1 text-sm font-semibold ${range === r.id ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-slate-600 hover:bg-slate-200 dark:text-zinc-400 dark:hover:bg-zinc-800'}`}
        >
          {r.label}
        </button>
      ))}
    </div>
  );
}

function Legend() {
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-xs ${mutedText}`}>
      <span className="inline-flex items-center gap-1">
        <span className="inline-block h-2 w-3 rounded-sm bg-blue-500 dark:bg-blue-400" />
        Agent session
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="inline-block h-2 w-3 rounded-sm bg-slate-300 dark:bg-zinc-600" />
        UI edits
      </span>
      {(['done', 'blocked', 'question'] as const).map((k) => (
        <span key={k} className="inline-flex items-center gap-1">
          <span className={`inline-block size-2 rotate-45 rounded-[1px] ${MARKER_CLASSES[k]}`} />
          {MARKER_LABELS[k]}
        </span>
      ))}
      <span className="inline-flex items-center gap-1">
        <span className="inline-block h-3 w-px bg-rose-500 dark:bg-rose-400" />
        Now
      </span>
    </div>
  );
}

/** Session timeline of a project (CONTRACT "Session timeline"): one lane per agent, bars = sessions. */
export function TimelinePage() {
  const { projectId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const range = parseTimelineRange(searchParams.get('range'));
  const project = useProject(projectId);
  const timeline = useTimeline(projectId, range);
  // Archived tasks still resolve to a title (only unknown ids are "deleted task").
  const tasks = useTasks(projectId, { includeArchived: true });
  const tick = useTick(30_000);

  const titles = useMemo(() => new Map((tasks.data ?? []).map((t) => [t.id, t.title])), [tasks.data]);
  const setRange = (r: TimelineRange) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (r === '24h') next.delete('range');
        else next.set('range', r);
        return next;
      },
      { replace: true },
    );
  useHotkeys(Object.fromEntries(TIMELINE_RANGES.map((r, i) => [String(i + 1), () => setRange(r.id)])));

  const data = timeline.data;
  const win = data ? chartWindow(data, tick) : null;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link to={`/projects/${projectId}`} className={`text-sm hover:underline ${mutedText}`}>
            ← {project.data?.name ?? 'Project'}
          </Link>
          <h1 className="text-xl font-semibold">Session timeline</h1>
          <p className={`text-xs ${mutedText}`}>
            Bars reflect writes (task, subtask, note and message changes), not read-only calls.
            {data && ` A gap over ${formatDuration(data.gapMs)} starts a new session.`}
          </p>
        </div>
        <RangeTabs range={range} onChange={setRange} />
      </div>

      {data?.truncated && (
        <p className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300">
          Showing the most recent {TIMELINE_MAX_ROWS.toLocaleString()} events of this range; earlier sessions are cut off.
        </p>
      )}

      {timeline.isPending && <Loading />}
      {timeline.error && !data && (
        <EmptyState title="Could not load the timeline" description={timeline.error.message}>
          <Link to={`/projects/${projectId}`} className={btn}>
            Back to the project
          </Link>
        </EmptyState>
      )}
      {data && win && data.lanes.length === 0 && (
        <EmptyState title="No agent activity in this range" description="Pick a longer range to see earlier sessions." />
      )}
      {data && win && data.lanes.length > 0 && (
        <div className={`${card} p-3`}>
          <div className="mb-2">
            <Legend />
          </div>
          <TimelineChart timeline={data} win={win} projectId={projectId} titles={titles} />
        </div>
      )}
    </div>
  );
}
