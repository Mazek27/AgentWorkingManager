import type { AgentMetrics } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { Tip } from '@/components/ui/Tooltip';
import { formatDuration, timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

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
    <SectionCard title="Agents" headingId="metrics-agents" padding="md" className="min-w-0 flex-[2_1_380px] gap-2.5">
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
                const cell = cn('px-2 py-2.5 tabular-nums', i < agents.length - 1 && 'border-b border-divider');
                const done = doneText(a);
                return (
                  <tr key={a.agentId ?? 'ui'}>
                    <Tip content={a.lastActiveAt ? `Last active ${timeAgo(a.lastActiveAt, now)}` : undefined}>
                      <td className={cn(cell, 'max-w-48 truncate pl-0', ui ? 'text-muted' : 'font-semibold')}>{a.name}</td>
                    </Tip>
                    <td className={cell}>{a.sessions}</td>
                    <td className={cell}>{formatDuration(a.totalSessionMs)}</td>
                    <td className={cell}>{formatDuration(a.longestSessionMs)}</td>
                    <Tip content={`${a.tasksCompleted} tasks, ${a.subtasksCompleted} subtasks`}>
                      <td className={cn(cell, 'pr-0')}>
                        {done.tasks}
                        {done.subtasks && <span className="text-muted"> {done.subtasks}</span>}
                      </td>
                    </Tip>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[13px] text-muted">Done counts tasks / subtasks completed in this window.</p>
    </SectionCard>
  );
}
