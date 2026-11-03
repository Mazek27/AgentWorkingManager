import { OVERVIEW_GROUPS } from '@awm/shared';
import { useMemo } from 'react';
import { useOverview, useProjects, useQuestionsAcross } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { PageHeader } from '@/components/common/PageHeader';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { AgentsAside } from '@/components/overview/AgentsAside';
import { ChangeSummaryCard } from '@/components/overview/ChangeSummaryCard';
import { MilestonesAtRisk } from '@/components/overview/MilestonesAtRisk';
import { OverviewTaskList } from '@/components/overview/OverviewTaskList';
import { ReviewCard } from '@/components/overview/ReviewCard';
import { StatTiles } from '@/components/overview/StatTiles';
import { ThroughputCard } from '@/components/overview/ThroughputCard';
import { ProjectSetupCard } from '@/components/setup/ProjectSetupCard';
import { useScrollToHash } from '@/hooks/useScrollToHash';
import { useTick } from '@/hooks/useTick';
import { latestQuestionByTask, questionsByAgent } from '@/lib/inbox/inbox';
import { currentTaskByAgent, groupOverviewTasks, overviewTileCounts, visibleAgents } from '@/lib/projects/overview';

/**
 * Cross-project dashboard: four stat tiles, then the tasks that need the human / are blocked / are in progress as
 * row lists, with the agents aside (spec 3.3). The quoted question of a needs-input row comes from the open
 * questions across projects (`useQuestionsAcross`), indexed by task. Below the milestones at risk, each project with
 * board review findings gets a `ReviewCard`.
 */
export function OverviewPage() {
  const { data, isPending, error } = useOverview();
  const open = useQuestionsAcross('open');
  const projects = useProjects();
  const now = useTick();
  // The stat tiles link to `#blocked` / `#progress`; a hash change alone does not scroll in the SPA.
  useScrollToHash(data !== undefined);
  const questions = useMemo(() => latestQuestionByTask(open.data), [open.data]);
  const byAgent = useMemo(() => questionsByAgent(open.data), [open.data]);

  if (isPending) return <RowsSkeleton rows={6} />;
  if (error) return <EmptyState title="Could not load the overview" description={error.message} />;

  const counts = overviewTileCounts(data, now);
  const groups = groupOverviewTasks(data.tasks);
  const taskOf = currentTaskByAgent(data.tasks);
  const agents = visibleAgents(data.agents, taskOf, now);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Overview" subtitle="Agents and open work across all projects." />
      <StatTiles counts={counts} />
      <ChangeSummaryCard />
      <ThroughputCard days={data.throughputDaily} />

      <div className="flex flex-wrap items-start gap-5">
        <div className="flex min-w-0 flex-[3_1_520px] flex-col gap-4">
          <MilestonesAtRisk milestones={data.atRiskMilestones} />
          {/* Setup checklist of the first projects that still have open steps (each card hides itself when complete). */}
          {(projects.data ?? []).slice(0, 3).map((p) => (
            <ProjectSetupCard key={p.id} project={p} />
          ))}
          {/* The overview is cross-project: one live board review card per project (hidden when it has no findings). */}
          {(projects.data ?? []).map((p) => (
            <ReviewCard key={p.id} projectId={p.id} projectName={p.name} />
          ))}
          {data.tasks.length === 0 ? (
            <EmptyState title="All quiet" description="No task needs input, is blocked or is in progress." />
          ) : (
            OVERVIEW_GROUPS.map((g) => (
              <OverviewTaskList key={g} group={g} tasks={groups.get(g)!} questions={questions} now={now} />
            ))
          )}
        </div>
        <AgentsAside
          agents={agents}
          taskOf={taskOf}
          questionsByAgent={byAgent}
          now={now}
          className="min-w-0 flex-[1_1_300px] lg:max-w-[300px]"
        />
      </div>
    </div>
  );
}
