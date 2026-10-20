import {
  WORKER_DEFAULTS,
  type Worker,
  type WorkerCurrentRun,
  type WorkerOutcome,
  type WorkerPhase,
  type WorkerRun,
} from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';

export type RunClock = Pick<WorkerRun, 'phase' | 'phaseAt' | 'lastOutputAt' | 'outcome'>;

export const PHASE_LABEL: Record<WorkerPhase, string> = {
  claim: 'claiming',
  worktree: 'worktree',
  agent: 'working',
  gates: 'gates',
  push: 'pushing',
  pr: 'opening PR',
  review: 'in review',
  waiting: 'waiting for you',
  paused: 'paused',
};

export const PHASE_TONE: Record<WorkerPhase, BadgeTone> = {
  claim: 'accent',
  worktree: 'accent',
  agent: 'accent',
  gates: 'accent',
  push: 'accent',
  pr: 'accent',
  review: 'green',
  waiting: 'purple',
  paused: 'neutral',
};

export const OUTCOME_LABEL: Record<WorkerOutcome, string> = {
  in_review: 'in review',
  failed: 'failed',
  timeout: 'timed out',
  interrupted: 'interrupted',
  stopped: 'stopped',
  usage_limit: 'usage limit',
  abandoned: 'abandoned',
};

export const OUTCOME_TONE: Record<WorkerOutcome, BadgeTone> = {
  in_review: 'green',
  failed: 'red',
  timeout: 'red',
  interrupted: 'amber',
  stopped: 'neutral',
  usage_limit: 'amber',
  abandoned: 'red',
};

/**
 * Whole minutes a running run has been silent (no output since `lastOutputAt`, else since the phase began), or null
 * when it is not silent: finished, `waiting` / `paused`, or quieter than `silenceWarnMin`.
 */
export function silentMinutes(run: RunClock, now: number): number | null {
  if (run.outcome !== null || run.phase === 'waiting' || run.phase === 'paused') return null;
  const since = Date.parse(run.lastOutputAt ?? run.phaseAt);
  if (Number.isNaN(since)) return null;
  const min = Math.floor((now - since) / 60_000);
  return min >= WORKER_DEFAULTS.silenceWarnMin ? min : null;
}

/** Board-card index: the open run per task id. */
export function runsByTask(workers: readonly Worker[] | undefined): Map<string, WorkerCurrentRun> {
  const out = new Map<string, WorkerCurrentRun>();
  for (const w of workers ?? []) if (w.currentRun) out.set(w.currentRun.taskId, w.currentRun);
  return out;
}

/** Max attempts shown as `n/max` (the worker's display config, else the default). */
export function maxAttempts(config: Worker['config']): number {
  const v = config.maxAttempts;
  return typeof v === 'number' && v > 0 ? v : WORKER_DEFAULTS.maxAttempts;
}

/** Icon of a finished run's outcome chip: success a check, a hard failure a cross; the rest keep the plain dot. */
export const OUTCOME_ICON: Partial<Record<WorkerOutcome, 'check' | 'cross'>> = {
  in_review: 'check',
  failed: 'cross',
  timeout: 'cross',
  abandoned: 'cross',
};
