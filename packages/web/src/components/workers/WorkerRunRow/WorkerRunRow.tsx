import type { Worker, WorkerCurrentRun } from '@awm/shared';
import { Link } from 'react-router';
import { AgentControls } from '@/components/agents/AgentControls';
import { AgentPauseBadge } from '@/components/agents/AgentPauseBadge';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { TaskKey } from '@/components/tasks/TaskKey';
import { WorkerOutcomeChip } from '@/components/workers/WorkerOutcomeChip';
import { WorkerPhaseChip } from '@/components/workers/WorkerPhaseChip';
import { type AgentRowState, agentRowState, agentRowStateTitle } from '@/lib/agents/agents';
import { formatDuration } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';
import { maxAttempts } from '@/lib/workers/workers';

const STATE_UI: Record<AgentRowState | 'stopped', { label: string; className: string }> = {
  live: { label: 'Live', className: 'text-green-deep' },
  waiting: { label: 'Waiting on you', className: 'text-purple-text' },
  idle: { label: 'Idle', className: 'text-amber-text' },
  stale: { label: 'Stale', className: 'text-red-text' },
  stopped: { label: 'Stopped', className: 'text-muted' },
};

function workerState(w: Worker, now: number): AgentRowState | 'stopped' {
  if (w.stoppedAt) return 'stopped';
  return agentRowState(w.agent, w.currentRun?.phase === 'waiting', now);
}

/**
 * One run row of the Workers card (design V06-Agents `.wr`): `#slot` key, task title (link), phase chip of the
 * open run or the outcome chip of a finished one, caption "attempt n/max". Around it the worker identity (name +
 * pause badge, `host · slot · version` on a muted second line), state dot + label, last seen and the compact
 * Pause / Stop controls (not for stopped workers). Without a run the title cell reads idle / stopped. The row
 * wraps on narrow widths; stopped and stale workers are muted. A finished run caption reads
 * `attempt n · <duration> · exit N`. With the `run` prop (a finished run from `worker.recentRuns`) the row is a muted
 * sub-row: slot, key, title, outcome chip and caption only, without worker identity, state or controls.
 */
function runCaption(run: WorkerCurrentRun, max: number): string {
  if (!run.finishedAt) return `attempt ${run.attempt}/${max}`;
  const parts = [`attempt ${run.attempt}`];
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  if (Number.isFinite(ms) && ms >= 0) parts.push(formatDuration(ms));
  if (run.exitCode !== null && run.exitCode !== undefined) parts.push(`exit ${run.exitCode}`);
  return parts.join(' · ');
}

export function WorkerRunRow({ worker, now, run: runProp }: { worker: Worker; now: number; run?: WorkerCurrentRun }) {
  if (runProp) return <FinishedRunRow worker={worker} run={runProp} />;
  const { agent, currentRun: run } = worker;
  const state = workerState(worker, now);
  const ui = STATE_UI[state];
  const stopped = state === 'stopped';
  return (
    <div
      data-worker={agent.id}
      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-divider px-4 py-2.5 text-[13px] last:border-b-0 ${
        stopped || state === 'stale' ? 'text-muted' : ''
      }`}
    >
      <span className="shrink-0 font-mono text-[11px] text-muted">#{worker.slot}</span>
      {run && <RunKeyTitle run={run} />}
      {!run && (
        <span className="flex min-w-[10rem] flex-1 basis-48 items-center text-muted">
          {stopped ? 'stopped' : 'idle'}
        </span>
      )}
      {run && (run.outcome ? <WorkerOutcomeChip outcome={run.outcome} /> : <WorkerPhaseChip run={run} now={now} />)}
      {run && <span className="shrink-0 text-xs text-muted">{runCaption(run, maxAttempts(worker.config))}</span>}
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="truncate font-semibold">{agent.name}</span>
        <AgentPauseBadge agent={agent} now={now} />
      </span>
      <span className={`flex items-center gap-2 font-semibold ${ui.className}`}>
        {!stopped && (
          <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis seenAt={agent.lastSeenAt} />
        )}
        {ui.label}
      </span>
      <RelativeTime iso={agent.lastSeenAt} now={now} className="text-muted" />
      {!stopped && <AgentControls agent={agent} compact />}
      <span className="block basis-full truncate font-mono text-xs text-muted">
        {worker.host} · slot {worker.slot} · v{worker.version}
      </span>
    </div>
  );
}

function RunKeyTitle({ run }: { run: WorkerCurrentRun }) {
  return (
    <span className="flex min-w-[10rem] flex-1 basis-48 items-center gap-2">
      {run.taskKey && <TaskKey task={{ key: run.taskKey, id: run.taskId }} />}
      <Link to={taskPath(run.projectId, run.taskId)} className="min-w-0 truncate underline-offset-2 hover:underline">
        {run.taskTitle}
      </Link>
    </span>
  );
}

function FinishedRunRow({ worker, run }: { worker: Worker; run: WorkerCurrentRun }) {
  return (
    <div
      data-worker-run={run.id}
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-divider px-4 py-1.5 text-xs text-muted last:border-b-0"
    >
      <span className="shrink-0 font-mono text-[11px] opacity-0" aria-hidden="true">
        #{worker.slot}
      </span>
      <RunKeyTitle run={run} />
      {run.outcome && <WorkerOutcomeChip outcome={run.outcome} />}
      <span className="shrink-0">{runCaption(run, maxAttempts(worker.config))}</span>
    </div>
  );
}
