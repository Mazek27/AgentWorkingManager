import type { Agent, Status } from '@awm/shared';
import { isAgentStale } from '../lib/format';

/**
 * Grey "stale · claimable" chip for an open task whose assignee has been silent longer than
 * AGENT_STALE_AFTER_MS: other agents may claim it (CONTRACT "Claiming").
 */
export function StaleChip({ agent, status, now }: { agent: Agent | null; status: Status; now: number }) {
  if (!agent || status === 'done' || !isAgentStale(agent, now)) return null;
  return (
    <span
      className="whitespace-nowrap rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600 dark:bg-zinc-800 dark:text-zinc-300"
      title="The assigned agent has been silent for over 15 minutes; another agent may claim this task."
    >
      stale · claimable
    </span>
  );
}
