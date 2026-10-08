import { useState } from 'react';
import { Link } from 'react-router';
import type { AgentMetrics, StatusMs, TaskMetrics } from '@awm/shared';
import { useProjectMetrics } from '../api/queries';
import { statusLabel, timeAgo } from '../lib/format';
import {
  METRICS_BAR_CLASSES,
  METRICS_RANGES,
  METRICS_STATUS_ORDER,
  formatDuration,
  statusShares,
  type MetricsRange,
} from '../lib/metrics';
import { card, mutedText } from '../lib/ui';
import { Loading } from './EmptyState';

const OPEN_KEY = 'awm.metrics.open';

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function StatusBar({ ms }: { ms: StatusMs }) {
  const shares = statusShares(ms);
  const title = METRICS_STATUS_ORDER.filter((s) => ms[s] > 0)
    .map((s) => `${statusLabel(s)}: ${formatDuration(ms[s])}`)
    .join(' · ');
  return (
    <div className="flex h-2 w-full min-w-16 overflow-hidden rounded-full bg-slate-100 dark:bg-zinc-800" title={title} aria-label={title}>
      {METRICS_STATUS_ORDER.map((s) =>
        shares[s] > 0 ? <div key={s} className={METRICS_BAR_CLASSES[s]} style={{ width: `${shares[s]}%` }} /> : null,
      )}
    </div>
  );
}

function Legend() {
  return (
    <div className={`flex flex-wrap gap-3 text-xs ${mutedText}`}>
      {METRICS_STATUS_ORDER.map((s) => (
        <span key={s} className="inline-flex items-center gap-1">
          <span className={`inline-block h-2 w-2 rounded-full ${METRICS_BAR_CLASSES[s]}`} />
          {statusLabel(s)}
        </span>
      ))}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className={`text-xs ${mutedText}`}>{label}</div>
      <div className="text-sm font-semibold tabular-nums">{value}</div>
    </div>
  );
}

const th = 'px-2 py-1 text-left text-xs font-medium text-slate-500 dark:text-zinc-400';
const td = 'px-2 py-1 align-middle tabular-nums';

function AgentsTable({ agents, now }: { agents: AgentMetrics[]; now: number }) {
  if (agents.length === 0) return <p className={`text-sm ${mutedText}`}>No agent sessions in this window.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-slate-200 dark:border-zinc-800">
            <th className={th}>Agent</th>
            <th className={th}>Sessions</th>
            <th className={th}>Total</th>
            <th className={`${th} hidden sm:table-cell`}>Longest</th>
            <th className={th}>Done</th>
            <th className={`${th} hidden sm:table-cell`}>Last active</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((a) => (
            <tr key={a.agentId ?? 'ui'} className="border-b border-slate-100 last:border-0 dark:border-zinc-800/60">
              <td className="max-w-40 truncate px-2 py-1">{a.name}</td>
              <td className={td}>{a.sessions}</td>
              <td className={td}>{formatDuration(a.totalSessionMs)}</td>
              <td className={`${td} hidden sm:table-cell`}>{formatDuration(a.longestSessionMs)}</td>
              <td className={td} title={`${a.tasksCompleted} tasks, ${a.subtasksCompleted} subtasks`}>
                {a.tasksCompleted}
                <span className={mutedText}> / {a.subtasksCompleted}</span>
              </td>
              <td className={`${td} hidden sm:table-cell ${mutedText}`}>{a.lastActiveAt ? timeAgo(a.lastActiveAt, now) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TaskRow({
  projectId,
  task,
  expanded,
  onToggle,
  detail,
}: {
  projectId: string;
  task: TaskMetrics;
  expanded: boolean;
  onToggle: () => void;
  detail: TaskMetrics | undefined;
}) {
  const total = METRICS_STATUS_ORDER.reduce((sum, s) => sum + task.statusMs[s], 0);
  return (
    <li className="py-1.5">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={expanded ? 'Hide subtasks' : 'Show subtasks'}
          className="w-4 shrink-0 text-xs text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200"
        >
          {expanded ? '▾' : '▸'}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm">
            {task.deleted ? (
              <span className={`truncate line-through ${mutedText}`}>{task.title}</span>
            ) : (
              <Link to={`/projects/${projectId}/tasks/${task.id}`} className="truncate hover:underline">
                {task.title}
              </Link>
            )}
            {task.deleted && <span className={`shrink-0 text-xs ${mutedText}`}>deleted</span>}
            {task.archived && <span className={`shrink-0 text-xs ${mutedText}`}>archived</span>}
            <span className={`ml-auto shrink-0 text-xs tabular-nums ${mutedText}`}>{formatDuration(total)}</span>
          </div>
          <StatusBar ms={task.statusMs} />
        </div>
      </div>
      {expanded && (
        <div className="mt-1 ml-6 space-y-1">
          {!detail && <p className={`text-xs ${mutedText}`}>Loading subtasks...</p>}
          {detail?.subtasks?.length === 0 && <p className={`text-xs ${mutedText}`}>No subtask time in this window.</p>}
          {detail?.subtasks?.map((s) => (
            <div key={s.id} className="flex items-center gap-2 text-xs">
              <span className={`w-40 shrink-0 truncate ${s.deleted ? `line-through ${mutedText}` : ''}`} title={s.title}>
                {s.title}
              </span>
              <StatusBar ms={s.statusMs} />
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

/**
 * Collapsible metrics card on the project page (CONTRACT "Metrics"): totals, agent sessions and time in status
 * per task. Collapsed by default (remembered in localStorage); queries run only while it is open.
 */
export function ProjectMetricsPanel({ projectId }: { projectId: string }) {
  const [open, setOpenState] = useState(readOpen);
  const [range, setRange] = useState<MetricsRange>('30d');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const metrics = useProjectMetrics(projectId, range, false, open);
  const detail = useProjectMetrics(projectId, range, true, open && expanded.size > 0);

  const setOpen = (next: boolean) => {
    setOpenState(next);
    try {
      localStorage.setItem(OPEN_KEY, next ? '1' : '0');
    } catch {
      // storage unavailable: the in-memory state still applies
    }
  };
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const data = metrics.data;
  const now = data ? Date.parse(data.generatedAt) : Date.now();
  const detailById = new Map((detail.data?.tasks ?? []).map((t) => [t.id, t]));
  const cycle = data?.totals.cycleMs;

  return (
    <section className={`${card} mb-4`} aria-labelledby="metrics-heading">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-slate-500 hover:text-slate-800 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          <span aria-hidden>{open ? '▾' : '▸'}</span>
          <span id="metrics-heading">Metrics</span>
        </button>
        {open && (
          <div className="ml-auto flex gap-1" role="group" aria-label="Metrics window">
            {METRICS_RANGES.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setRange(r.id)}
                aria-pressed={range === r.id}
                className={`rounded px-2 py-0.5 text-xs ${
                  range === r.id
                    ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-zinc-300 dark:hover:bg-zinc-800'
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {open && (
        <div className="space-y-4 border-t border-slate-200 px-3 py-3 dark:border-zinc-800">
          {metrics.isPending && <Loading />}
          {metrics.error && <p className="text-sm text-red-600 dark:text-red-400">{metrics.error.message}</p>}
          {data && (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Stat label="Tasks completed" value={String(data.totals.tasksCompleted)} />
                <Stat label="Subtasks completed" value={String(data.totals.subtasksCompleted)} />
                <Stat label="Median cycle" value={cycle?.medianMs != null ? formatDuration(cycle.medianMs) : '-'} />
                <Stat label="Avg cycle" value={cycle?.avgMs != null ? formatDuration(cycle.avgMs) : '-'} />
              </div>

              <div>
                <h3 className="mb-1 text-sm font-semibold">Agents</h3>
                <AgentsTable agents={data.agents} now={now} />
              </div>

              <div>
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold">Time in status</h3>
                  <div className="ml-auto">
                    <Legend />
                  </div>
                </div>
                <StatusBar ms={data.totals.statusMs} />
                {data.tasks.length === 0 ? (
                  <p className={`mt-2 text-sm ${mutedText}`}>No activity in this window.</p>
                ) : (
                  <ul className="mt-2 divide-y divide-slate-100 dark:divide-zinc-800/60">
                    {data.tasks.map((t) => (
                      <TaskRow
                        key={t.id}
                        projectId={projectId}
                        task={t}
                        expanded={expanded.has(t.id)}
                        onToggle={() => toggle(t.id)}
                        detail={detailById.get(t.id)}
                      />
                    ))}
                  </ul>
                )}
                {data.totals.taskCount > data.tasks.length && (
                  <p className={`mt-1 text-xs ${mutedText}`}>
                    Showing {data.tasks.length} of {data.totals.taskCount} tasks (archived tasks hidden, max 200).
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
