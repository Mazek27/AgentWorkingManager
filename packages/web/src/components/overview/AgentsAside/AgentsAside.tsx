import type { OverviewAgent, OverviewTask } from '@awm/shared';
import { Link } from 'react-router';
import { agentRowState, agentStateTitle } from '@/lib/agents';
import { agentLine } from '@/lib/overview';
import { divided } from '@/lib/ui';
import { Button } from '@/components/ui/Button';
import { cardVariants } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { LiveDot } from '@/components/common/LiveDot';
import { taskHref } from '@/lib/hrefs';

/**
 * "Agents" aside of the Overview: rows of `dot + name` (project name right-aligned) over the agent's current task
 * title, `Waiting on your answer` (purple) when it has an open question, or `Idle 38m · <title>`. Hook-free; the
 * caller applies the fade rule (`visibleAgents`).
 */
export function AgentsAside({
  agents,
  taskOf,
  questionsByAgent,
  now,
  className = '',
}: {
  agents: readonly OverviewAgent[];
  /** Each agent's current task (`currentTaskByAgent`). */
  taskOf: ReadonlyMap<string, OverviewTask>;
  /** Open questions per asking agent id (`questionsByAgent`); a non-empty list = waiting on you. */
  questionsByAgent?: ReadonlyMap<string, ReadonlyArray<unknown>>;
  now: number;
  className?: string;
}) {
  return (
    <aside aria-labelledby="overview-agents" className={`flex flex-col gap-2 ${className}`}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="overview-agents" className="text-sm font-semibold">
          Agents
        </h2>
        <Button asChild variant="link">
          <Link to="/agents">All agents</Link>
        </Button>
      </div>
      {agents.length === 0 ? (
        <p className="text-sm text-muted">No agents connected.</p>
      ) : (
        <ul className={cardVariants({ className: `${divided} overflow-hidden` })}>
          {agents.map((a) => {
            const task = taskOf.get(a.id);
            const questions = questionsByAgent?.get(a.id);
            const state = agentRowState(a, questions, now);
            const line = agentLine(a, task, questions, now);
            const lineClass = `block truncate text-[13px] ${state === 'waiting' ? 'text-purple-text' : 'text-fg-body'}`;
            return (
              <li key={a.id} className="flex flex-col gap-0.5 px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex min-w-0 items-center gap-2 font-semibold">
                    <LiveDot
                      state={state}
                      label={state === 'waiting' ? 'Waiting on your answer' : agentStateTitle(a, now)}
                      emphasis
                    />
                    <span className="truncate">{a.name}</span>
                  </span>
                  <Link to={`/projects/${a.projectId}`} className="shrink-0 text-xs text-muted hover:underline">
                    {a.projectName}
                  </Link>
                </div>
                {line &&
                  (task ? (
                    <Tip content={task.title}>
                      <Link to={taskHref(task)} className={`${lineClass} hover:underline`}>
                        {line}
                      </Link>
                    </Tip>
                  ) : (
                    <span className={lineClass}>{line}</span>
                  ))}
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
