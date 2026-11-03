/**
 * What an agent is doing, from data (not timers): the label of the WorkingPill. Pure; callers decide whether to
 * show a pill at all (only for a live agent, or a finished task).
 */

import { agentState, isPausedOrStopping } from '@/lib/agents/agents';

export interface PhaseAgent {
  lastSeenAt: string;
  staleAt?: string | null;
  pausedAt?: string | null;
  stopRequestedAt?: string | null;
}

export interface PhaseTask {
  status: string;
  openQuestions?: number;
  orphaned?: boolean;
  subtaskCounts?: { total: number; done: number };
  /** Full subtask list (task detail); gives the title of the current step. */
  subtasks?: ReadonlyArray<{ title: string; status: string }>;
  /** Minutes spent in progress (`actualMinutes`): the elapsed time of a finished task. */
  actualMinutes?: number | null;
  /** ISO start of the work, when known. */
  startedAt?: string | null;
}

export interface AgentPhase {
  label: string;
  done: boolean;
  startedAt?: string;
  /** Elapsed ms of a finished task, when known. */
  elapsedMs?: number;
}

/** `step 3/7: title` for the current in-progress step, `step 3/7` from counts alone, else null. */
export function stepLabel(task: PhaseTask): string | null {
  const subs = task.subtasks;
  if (subs && subs.length > 0) {
    const i = subs.findIndex((s) => s.status === 'in_progress');
    if (i >= 0) return `step ${i + 1}/${subs.length}: ${subs[i]!.title}`;
    return null;
  }
  const c = task.subtaskCounts;
  if (c && c.total > 0 && c.done < c.total) return `step ${c.done + 1}/${c.total}`;
  return null;
}

export function agentPhase(
  agent: PhaseAgent | null | undefined,
  task?: PhaseTask | null,
  now: number = Date.now(),
): AgentPhase {
  const startedAt = task?.startedAt ?? undefined;
  if (task?.status === 'done') {
    const min = task.actualMinutes;
    return {
      label: 'Done',
      done: true,
      startedAt,
      elapsedMs: typeof min === 'number' && min > 0 ? min * 60_000 : undefined,
    };
  }
  const phase = (label: string): AgentPhase => ({ label, done: false, startedAt });
  const state = agent ? agentState({ lastSeenAt: agent.lastSeenAt, staleAt: agent.staleAt ?? null }, now) : null;
  if (task?.orphaned || state === 'stale') return phase('Stopped responding');
  if (agent && isPausedOrStopping(agent)) return phase('Paused');
  if ((task?.openQuestions ?? 0) > 0) return phase('Waiting for your answer');
  if (task?.status === 'in_review') return phase('In review');
  if (task?.status === 'blocked') return phase('Blocked');
  const step = task ? stepLabel(task) : null;
  if (step) return phase(step);
  return phase(state === 'idle' ? 'Idle' : 'Working');
}

/** True when a WorkingPill belongs on the task: a live agent on open work, or finished work with a known duration. */
export function showsWorkingPill(
  agent: PhaseAgent | null | undefined,
  task: PhaseTask,
  now: number = Date.now(),
): boolean {
  if (task.status === 'done') return typeof task.actualMinutes === 'number' && task.actualMinutes > 0;
  if (!agent || (task.status !== 'in_progress' && task.status !== 'in_review')) return false;
  return agentState({ lastSeenAt: agent.lastSeenAt, staleAt: agent.staleAt ?? null }, now) === 'live';
}
