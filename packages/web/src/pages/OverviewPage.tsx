import { Link } from 'react-router';
import { OVERVIEW_GROUPS, overviewGroupOf, type OverviewAgent, type OverviewGroup, type OverviewTask } from '@awm/shared';
import { useOverview } from '../api/queries';
import { AgentChip } from '../components/AgentChip';
import { EmptyState, Loading } from '../components/EmptyState';
import { TaskCard } from '../components/TaskCard';
import { useTick } from '../hooks/useTick';
import { agentState, overviewGroupLabel } from '../lib/format';
import { card, mutedText } from '../lib/ui';

const GROUP_HEADING: Record<OverviewGroup, string> = {
  needs_input: 'text-violet-800 dark:text-violet-200',
  blocked: 'text-amber-800 dark:text-amber-200',
  in_progress: 'text-blue-800 dark:text-blue-200',
};

function AgentRow({ agent, task }: { agent: OverviewAgent; task: OverviewTask | undefined }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
      <AgentChip agent={agent} />
      <Link to={`/projects/${agent.projectId}`} className={`text-xs ${mutedText} hover:underline`}>
        {agent.projectName}
      </Link>
      <span className="min-w-0 flex-1 truncate text-right text-sm">
        {task ? (
          <Link to={`/projects/${task.projectId}/tasks/${task.id}`} className="hover:underline" title={task.title}>
            {task.title}
          </Link>
        ) : (
          <span className={mutedText}>no task</span>
        )}
      </span>
    </li>
  );
}

/** Cross-project dashboard: agents, then tasks that need the human, are blocked, or are in progress. */
export function OverviewPage() {
  const { data, isPending, error } = useOverview();
  const now = useTick();

  if (isPending) return <Loading />;
  if (error) return <EmptyState title="Could not load the overview" description={error.message} />;

  // An agent's current task: its first in-progress overview task, else any overview task it holds.
  const taskOf = new Map<string, OverviewTask>();
  for (const t of data.tasks) {
    if (!t.assignedAgentId) continue;
    const prev = taskOf.get(t.assignedAgentId);
    if (!prev || (prev.status !== 'in_progress' && t.status === 'in_progress')) taskOf.set(t.assignedAgentId, t);
  }
  // The server sends live agents plus assignees; agents that went idle without a task fade out on the tick.
  const agents = data.agents.filter((a) => taskOf.has(a.id) || agentState(a, now) === 'live');
  const liveCount = agents.filter((a) => agentState(a, now) === 'live').length;

  const groups = new Map<OverviewGroup, OverviewTask[]>(OVERVIEW_GROUPS.map((g) => [g, []]));
  for (const t of data.tasks) {
    const g = overviewGroupOf(t);
    if (g) groups.get(g)!.push(t);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Overview</h1>
        <p className={`mt-0.5 text-sm ${mutedText}`}>Agents and open work across all projects.</p>
      </div>

      <section aria-labelledby="overview-agents">
        <h2 id="overview-agents" className="mb-2 text-sm font-semibold">
          Agents <span className={`font-normal ${mutedText}`}>({liveCount} live)</span>
        </h2>
        {agents.length === 0 ? (
          <p className={`text-sm ${mutedText}`}>No agents connected.</p>
        ) : (
          <ul className={`${card} divide-y divide-slate-200 dark:divide-zinc-800`}>
            {agents.map((a) => (
              <AgentRow key={a.id} agent={a} task={taskOf.get(a.id)} />
            ))}
          </ul>
        )}
      </section>

      {data.tasks.length === 0 ? (
        <EmptyState title="All quiet" description="No task needs input, is blocked or is in progress." />
      ) : (
        OVERVIEW_GROUPS.map((g) => {
          const list = groups.get(g)!;
          if (list.length === 0) return null;
          return (
            <section key={g} aria-labelledby={`overview-${g}`}>
              <h2 id={`overview-${g}`} className={`mb-2 text-sm font-semibold ${GROUP_HEADING[g]}`}>
                {overviewGroupLabel(g)} <span className="font-normal">({list.length})</span>
              </h2>
              <div className="space-y-2">
                {list.map((t) => (
                  <TaskCard key={t.id} task={t} projectName={t.projectName} deletable={false} idleHint />
                ))}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}
