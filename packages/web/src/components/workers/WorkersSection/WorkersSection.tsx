import { useState } from 'react';
import { Link } from 'react-router';
import type { Worker } from '@awm/shared';
import { useWorkers } from '@/api/queries';
import { AgentControls } from '@/components/agents/AgentControls';
import { AgentPauseBadge } from '@/components/agents/AgentPauseBadge';
import { LiveDot } from '@/components/common/LiveDot';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { eyebrowClass } from '@/components/ui/Eyebrow';
import { Toggle } from '@/components/ui/Toggle';
import { WorkerPhaseChip } from '@/components/workers/WorkerPhaseChip';
import { agentRowState, agentRowStateTitle, type AgentRowState } from '@/lib/agents/agents';
import { taskPath } from '@/lib/nav/hrefs';
import { maxAttempts } from '@/lib/workers/workers';

/** Column template of the header and the rows from `md` up; below it each row stacks. */
const WORKER_GRID = 'md:grid md:grid-cols-[200px_130px_100px_minmax(0,1fr)_auto] md:gap-4';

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
 * Workers of `awm worker` (CONTRACT "Workers") above the agents table: one row per slot with its state, last seen,
 * current task + phase chip + attempt `n/max`, and the Pause / Stop controls of its agent. "Show stopped" lists
 * workers whose process exited. Nothing is rendered while no worker ever registered. Rows stack under `md`.
 */
export function WorkersSection({ now }: { now: number }) {
  const [showStopped, setShowStopped] = useState(false);
  const workers = useWorkers({ includeStopped: true });
  const all = workers.data ?? [];
  if (workers.error) return <MutationError error={workers.error} prefix="Could not load the workers: " />;
  if (all.length === 0) return null;
  const stopped = all.filter((w) => w.stoppedAt !== null).length;
  const shown = showStopped ? all : all.filter((w) => w.stoppedAt === null);

  return (
    <section aria-labelledby="workers-heading" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="workers-heading" className="text-base font-semibold">
          Workers
          <span className="ml-2 text-xs font-normal text-muted">{all.length - stopped} running</span>
        </h2>
        {stopped > 0 && (
          <Toggle pressed={showStopped} onPressedChange={setShowStopped}>
            Show stopped ({stopped})
          </Toggle>
        )}
      </div>
      <div className={cardVariants({ className: 'overflow-hidden' })}>
        <div className={`hidden border-b border-line px-[18px] py-2.5 ${eyebrowClass} ${WORKER_GRID}`}>
          <span>Worker</span>
          <span>State</span>
          <span>Last seen</span>
          <span>Current task</span>
          <span>Controls</span>
        </div>
        {shown.length === 0 ? (
          <p className="px-[18px] py-6 text-sm text-muted">No running workers.</p>
        ) : (
          shown.map((w) => <WorkerRow key={w.agent.id} worker={w} now={now} />)
        )}
      </div>
    </section>
  );
}

function WorkerRow({ worker, now }: { worker: Worker; now: number }) {
  const { agent, currentRun: run } = worker;
  const state = workerState(worker, now);
  const ui = STATE_UI[state];
  const stopped = state === 'stopped';
  return (
    <div
      data-worker={agent.id}
      className={`flex flex-col gap-2 border-b border-divider px-[18px] py-3.5 last:border-b-0 md:items-center ${WORKER_GRID} ${
        stopped || state === 'stale' ? 'text-muted' : ''
      }`}
    >
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-2">
          <span className="truncate font-semibold">{agent.name}</span>
          <AgentPauseBadge agent={agent} now={now} />
        </span>
        <span className="block truncate font-mono text-xs text-muted">
          {worker.host} · slot {worker.slot} · v{worker.version}
        </span>
      </span>
      <span className={`flex items-center gap-2 font-semibold ${ui.className}`}>
        {!stopped && <LiveDot state={state} label={agentRowStateTitle(agent, state, now)} emphasis />}
        {ui.label}
      </span>
      <RelativeTime iso={agent.lastSeenAt} now={now} className="text-muted" />
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        {run ? (
          <>
            <Link to={taskPath(run.projectId, run.taskId)} className="min-w-0 truncate underline-offset-2 hover:underline">
              {run.taskTitle}
            </Link>
            <WorkerPhaseChip run={run} now={now} />
            <Badge tone="neutral" mono ring tip="Attempt of the worker on this task">
              attempt {run.attempt}/{maxAttempts(worker.config)}
            </Badge>
          </>
        ) : (
          <span className="text-muted">{stopped ? 'stopped' : 'idle'}</span>
        )}
      </span>
      <span>{stopped ? null : <AgentControls agent={agent} compact />}</span>
    </div>
  );
}
