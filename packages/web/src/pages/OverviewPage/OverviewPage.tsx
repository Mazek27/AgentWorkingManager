import { useMemo } from 'react';
import { OVERVIEW_GROUPS } from '@awm/shared';
import { useOverview, useQuestionsAcross } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { PageHeader } from '@/components/common/PageHeader';
import { AgentsAside } from '@/components/overview/AgentsAside';
import { MilestonesAtRisk } from '@/components/overview/MilestonesAtRisk';
import { ThroughputCard } from '@/components/overview/ThroughputCard';
import { StatTiles } from '@/components/overview/StatTiles';
import { OverviewTaskList } from '@/components/overview/OverviewTaskList';
import { useScrollToHash } from '@/hooks/useScrollToHash';
import { useTick } from '@/hooks/useTick';
import { latestQuestionByTask, questionsByAgent } from '@/lib/inbox/inbox';
import { currentTaskByAgent, groupOverviewTasks, overviewTileCounts, visibleAgents } from '@/lib/projects/overview';

/**
 * Cross-project dashboard: four stat tiles, then the tasks that need the human / are blocked / are in progress as
 * row lists, with the agents aside (spec 3.3). The quoted question of a needs-input row comes from the open
 * questions across projects (`useQuestionsAcross`), indexed by task.
 */
export function OverviewPage() {
  const { data, isPending, error } = useOverview();
  const open = useQuestionsAcross('open');
  const now = useTick();
  // The stat tiles link to `#blocked` / `#progress`; a hash change alone does not scroll in the SPA.
  useScrollToHash(data !== undefined);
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
      <PageHeader title="Overview" subtitle="Agents and open work across all projects." />
      <StatTiles counts={counts} />
      <ThroughputCard buckets={data.throughput} />

      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-[3_1_520px] flex-col gap-5">
          <MilestonesAtRisk milestones={data.atRiskMilestones} />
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
