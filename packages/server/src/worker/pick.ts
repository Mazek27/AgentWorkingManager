/**
 * Which approved task a slot takes next, and the claim (CONTRACT "Claiming"). The list comes from
 * `GET /api/projects/:pid/tasks?label=<marker>&status=todo,in_progress`; the server re-checks every rule on claim.
 */
import { type ClaimTaskResult, PRIORITIES, type TaskWithCounts } from '@awm/shared';
import { httpStatus, type WorkerApi } from './api.js';

const PICKABLE = new Set(['todo', 'in_progress']);

/** Why a task is a candidate for `agentId` (shown by `--dry-run`). */
export type CandidateReason = 'mine' | 'orphaned' | 'unassigned';

export function candidateReason(task: TaskWithCounts, mine: ReadonlySet<string> | string): CandidateReason | null {
  const own = typeof mine === 'string' ? new Set([mine]) : mine;
  if (!PICKABLE.has(task.status) || !task.isReady || task.archivedAt || task.deletedAt) return null;
  if (!task.assignedAgentId) return 'unassigned';
  if (own.has(task.assignedAgentId)) return 'mine';
  return task.orphaned ? 'orphaned' : null;
}

/**
 * Tasks the agent may take, best first: its own (a send-back from review, or a run interrupted earlier), then by
 * priority (`p0` first), then board position. Keeps only ready `todo` / `in_progress` tasks that are unassigned,
 * the agent's own or orphaned (held by a stale agent); `in_review`, `blocked` and `done` never qualify.
 * `mine` may hold several ids (`--dry-run` lists for every slot of this host).
 */
export function pickCandidates(tasks: TaskWithCounts[], mine: ReadonlySet<string> | string): TaskWithCounts[] {
  const own = typeof mine === 'string' ? new Set([mine]) : mine;
  const rank = (t: TaskWithCounts) => (t.assignedAgentId && own.has(t.assignedAgentId) ? 0 : 1);
  const prio = (t: TaskWithCounts) => {
    const i = (PRIORITIES as readonly string[]).indexOf(t.priority);
    return i < 0 ? PRIORITIES.length : i;
  };
  return tasks
    .filter((t) => candidateReason(t, own) !== null)
    .sort(
      (a, b) =>
        rank(a) - rank(b) || prio(a) - prio(b) || a.position - b.position || a.createdAt.localeCompare(b.createdAt),
    );
}

export interface ClaimOutcome {
  task: ClaimTaskResult;
  /** The claimed task was held by a stale agent (candidate reason 'orphaned'): the session starts with recovery. */
  recover: boolean;
  /** Candidates that were skipped because the claim conflicted (409) or the task vanished (404). */
  skipped: Array<{ taskId: string; reason: string }>;
}

/**
 * Claims the first candidate that the server accepts. 409 (held by a live agent, in review, waiting on
 * dependencies, the agent paused / stopping) and 404 (deleted meanwhile) move on to the next one; other errors throw.
 * Returns null when none could be claimed.
 */
export async function claimNext(
  api: Pick<WorkerApi, 'claim'>,
  agentId: string,
  candidates: TaskWithCounts[],
  log: (line: string) => void = () => {},
): Promise<ClaimOutcome | null> {
  const skipped: ClaimOutcome['skipped'] = [];
  for (const c of candidates) {
    try {
      const task = await api.claim(agentId, c.id);
      return { task, skipped, recover: candidateReason(c, agentId) === 'orphaned' };
    } catch (err) {
      const status = httpStatus(err);
      if (status !== 409 && status !== 404) throw err;
      const reason = (err as Error).message;
      skipped.push({ taskId: c.id, reason });
      log(`claim ${c.key ?? c.id} skipped: ${reason}`);
    }
  }
  return null;
}
