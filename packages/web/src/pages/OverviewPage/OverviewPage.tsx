import { useEffect, useMemo } from 'react';
import { useLocation } from 'react-router';
import { OVERVIEW_GROUPS } from '@awm/shared';
import { useOverview, useQuestionsAcross } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { AgentsAside } from '@/components/overview/AgentsAside';
import { StatTiles } from '@/components/overview/StatTiles';
import { OverviewTaskList } from '@/components/overview/OverviewTaskList';
import { useTick } from '@/hooks/useTick';
import { latestQuestionByTask, questionsByAgent } from '@/lib/inbox';
import { currentTaskByAgent, groupOverviewTasks, overviewTileCounts, visibleAgents } from '@/lib/overview';

/**
 * Cross-project dashboard: four stat tiles, then the tasks that need the human / are blocked / are in progress as
 * row lists, with the agents aside (spec 3.3). The quoted question of a needs-input row comes from the open
 * questions across projects (`useQuestionsAcross`), indexed by task.
 */
export function OverviewPage() {
  const { data, isPending, error } = useOverview();
  const open = useQuestionsAcross('open');
  const now = useTick();
  const { hash, key } = useLocation();
  const loaded = data !== undefined;

  // The stat tiles link to `#blocked` / `#progress`; a hash change alone does not scroll in the SPA.
  useEffect(() => {
    if (!loaded || !hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [hash, key, loaded]);

  const questions = useMemo(() => latestQuestionByTask(open.data), [open.data]);
  const byAgent = useMemo(() => questionsByAgent(open.data), [open.data]);

  if (isPending) return <Loading />;
  if (error) return <EmptyState title="Could not load the overview" description={error.message} />;

  const counts = overviewTileCounts(data, now);
  const groups = groupOverviewTasks(data.tasks);
  const taskOf = currentTaskByAgent(data.tasks);
  const agents = visibleAgents(data.agents, taskOf, now);
  const agentsById = new Map(data.agents.map((a) => [a.id, a]));

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-0.5">
        <h1 className="text-2xl font-bold tracking-[-0.01em]">Overview</h1>
        <p className="text-muted">Agents and open work across all projects.</p>
      </header>

      <StatTiles counts={counts} />

      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-[3_1_520px] flex-col gap-5">
          {data.tasks.length === 0 ? (
            <EmptyState title="All quiet" description="No task needs input, is blocked or is in progress." />
          ) : (
            OVERVIEW_GROUPS.map((g) => (
              <OverviewTaskList
                key={g}
                group={g}
                tasks={groups.get(g)!}
                questions={questions}
                agentsById={agentsById}
                now={now}
              />
            ))
          )}
        </div>
        <AgentsAside
          agents={agents}
          taskOf={taskOf}
          questionsByAgent={byAgent}
          now={now}
          className="min-w-0 flex-[1_1_300px]"
        />
      </div>
    </div>
  );
}
