import type { AgentMetrics } from '@awm/shared';
import { timeAgo } from '../../lib/format';
import { formatDuration } from '../../lib/metrics';
import { card } from '../../lib/ui';

const TH = 'py-2 px-2 text-left font-semibold border-b border-line';

/** `9 / 40` (tasks / subtasks completed); a plain `0` when nothing was completed. */
export function doneText(a: Pick<AgentMetrics, 'tasksCompleted' | 'subtasksCompleted'>): { tasks: string; subtasks: string | null } {
  if (a.tasksCompleted === 0 && a.subtasksCompleted === 0) return { tasks: '0', subtasks: null };
  return { tasks: String(a.tasksCompleted), subtasks: `/ ${a.subtasksCompleted}` };
}

/**
 * "Agents" card: Agent · Sessions · Total · Longest · Done (`tasks / subtasks`) per actor, longest total first
 * (server order); the UI pseudo agent is drawn muted. `now` (the response's `generatedAt`) feeds the
 * "Last active" tooltip of the name.
 */
export function AgentsCard({ agents, now }: { agents: readonly AgentMetrics[]; now: number }) {
  return (
    <section aria-labelledby="metrics-agents" className={`${card} flex min-w-0 flex-[2_1_380px] flex-col gap-2.5 p-[18px]`}>
      <h2 id="metrics-agents" className="text-base font-semibold">
        Agents
      </h2>
      {agents.length === 0 ? (
        <p className="text-[13px] text-muted">No agent sessions in this window.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[380px] border-collapse text-[13px]">
            <thead>
              <tr className="text-muted">
                <th className={`${TH} pl-0`}>Agent</th>
                <th className={TH}>Sessions</th>
                <th className={TH}>Total</th>
                <th className={TH}>Longest</th>
                <th className={`${TH} pr-0`}>Done</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a, i) => {
                const ui = a.agentId === null;
                const cell = `px-2 py-2.5 tabular-nums${i === agents.length - 1 ? '' : ' border-b border-divider'}`;
                const done = doneText(a);
                return (
                  <tr key={a.agentId ?? 'ui'}>
                    <td
                      className={`${cell} max-w-48 truncate pl-0 ${ui ? 'text-muted' : 'font-semibold'}`}
                      title={a.lastActiveAt ? `Last active ${timeAgo(a.lastActiveAt, now)}` : undefined}
                    >
                      {a.name}
                    </td>
                    <td className={cell}>{a.sessions}</td>
                    <td className={cell}>{formatDuration(a.totalSessionMs)}</td>
                    <td className={cell}>{formatDuration(a.longestSessionMs)}</td>
                    <td className={`${cell} pr-0`} title={`${a.tasksCompleted} tasks, ${a.subtasksCompleted} subtasks`}>
                      {done.tasks}
                      {done.subtasks && <span className="text-muted"> {done.subtasks}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[13px] text-muted">Done counts tasks / subtasks completed in this window.</p>
    </section>
  );
}
