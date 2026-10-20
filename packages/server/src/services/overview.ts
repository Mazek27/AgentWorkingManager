import {
  AGENT_LIVE_WINDOW_MS,
  METRICS_THROUGHPUT_WEEKS_DEFAULT,
  OVERVIEW_GROUPS,
  OVERVIEW_STATUSES,
  OVERVIEW_THROUGHPUT_DAYS,
  type Overview,
  type OverviewGroup,
  type OverviewSummary,
  type OverviewTask,
  overviewGroupOf,
} from '@awm/shared';
import { and, desc, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { agents, projects, questions, tasks } from '../db/schema.js';
import type { VisibleProjects } from './access.js';
import type { ServiceContext } from './context.js';
import type { MilestonesService } from './milestones.js';
import { queryTasks } from './task-queries.js';
import { computeDailyThroughput, computeThroughput, throughputSpanStart } from './throughput.js';

export type OverviewService = ReturnType<typeof createOverviewService>;

/**
 * Whether a task goes into the `view=summary` `tasks`: what the Inbox ("To review" rows, question task hints) and the
 * Agents page (current task per agent, orphaned banner) read. Unassigned `blocked` tasks without an open question
 * (most of a busy board) are left out; `counts` still count them.
 */
export function inOverviewSummary(
  t: Pick<OverviewTask, 'status' | 'openQuestions' | 'orphaned' | 'assignedAgentId'>,
): boolean {
  return t.openQuestions > 0 || t.status !== 'blocked' || t.orphaned || t.assignedAgentId !== null;
}

/** `view=summary`: project the full overview to the slim payload (CONTRACT "Global overview"); pure. */
export function summarizeOverview(o: Overview): OverviewSummary {
  const counts: Record<OverviewGroup, number> = { needs_input: 0, in_review: 0, blocked: 0, in_progress: 0 };
  for (const t of o.tasks) {
    const g = overviewGroupOf(t);
    if (g) counts[g] += 1;
  }
  return {
    atRiskMilestones: o.atRiskMilestones,
    agents: o.agents,
    counts,
    tasks: o.tasks.filter(inOverviewSummary).map((t) => ({
      id: t.id,
      key: t.key,
      projectId: t.projectId,
      projectName: t.projectName,
      title: t.title,
      status: t.status,
      assignedAgentId: t.assignedAgentId,
      assignedAgent: t.assignedAgent && {
        id: t.assignedAgent.id,
        name: t.assignedAgent.name,
        lastSeenAt: t.assignedAgent.lastSeenAt,
        staleAt: t.assignedAgent.staleAt,
      },
      openQuestions: t.openQuestions,
      orphaned: t.orphaned,
      updatedAt: t.updatedAt,
      subtaskCounts: t.subtaskCounts,
    })),
  };
}

const rank = (t: OverviewTask) => OVERVIEW_GROUPS.indexOf(overviewGroupOf(t) ?? 'in_progress');

/**
 * Cross-project attention list (CONTRACT "Global overview"). Pure read: no activity, no events. `visible` limits it
 * to the projects the caller sees (CONTRACT "Project access"; default every project), throughput included.
 *
 * `throughput` (weekly created/completed over the last 8 weeks, all visible projects) is an approximation of the Metrics
 * replay: created = live tasks by `created_at`; completed = live `done` tasks at their latest `-> done` status change.
 * No review-gate credit and no creation-in-done, so it can differ slightly from a project's Metrics view.
 */
export function createOverviewService(ctx: ServiceContext, deps: { milestones: MilestonesService }) {
  const { db } = ctx;

  function get(nowMs: number = Date.now(), visible: VisibleProjects = '*'): Overview {
    const sees = (projectId: string) => visible === '*' || visible.has(projectId);
    // One read transaction, so agents and tasks come from the same snapshot.
    return db.$client.transaction(() => {
      const names = new Map(
        db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .all()
          .map((p) => [p.id, p.name]),
      );

      const hasOpenQuestion = sql`exists (select 1 from ${questions} where ${questions.taskId} = ${tasks.id} and ${questions.status} = 'open')`;
      const list = queryTasks(
        db,
        and(
          isNull(tasks.archivedAt),
          isNull(tasks.deletedAt),
          or(inArray(tasks.status, [...OVERVIEW_STATUSES]), hasOpenQuestion),
        ),
      );
      const overviewTasks: OverviewTask[] = list
        .filter((task) => sees(task.projectId))
        .map(({ description: _d, ...task }) => ({ ...task, projectName: names.get(task.projectId) ?? '' }))
        .sort(
          (a, b) =>
            rank(a) - rank(b) ||
            (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0) ||
            (a.id < b.id ? -1 : 1),
        );

      const cutoff = new Date(nowMs - AGENT_LIVE_WINDOW_MS).toISOString();
      const assignees = [...new Set(overviewTasks.flatMap((t) => (t.assignedAgentId ? [t.assignedAgentId] : [])))];
      const overviewAgents = db
        .select()
        .from(agents)
        .where(
          and(
            // Removed agents (CONTRACT "Agent cleanup") are left out; tasks still carry them as `assignedAgent`.
            isNull(agents.removedAt),
            or(gte(agents.lastSeenAt, cutoff), assignees.length > 0 ? inArray(agents.id, assignees) : undefined),
          ),
        )
        .orderBy(desc(agents.lastSeenAt), agents.id)
        .all()
        .filter((a) => sees(a.projectId))
        .map((a) => ({ ...a, projectName: names.get(a.projectId) ?? '' }));

      const spanCutoff = new Date(throughputSpanStart(METRICS_THROUGHPUT_WEEKS_DEFAULT, nowMs)).toISOString();
      const created = db
        .select({ at: tasks.createdAt, projectId: tasks.projectId })
        .from(tasks)
        .where(and(isNull(tasks.deletedAt), gte(tasks.createdAt, spanCutoff)))
        .all()
        .filter((r) => sees(r.projectId))
        .map((r) => r.at);
      const completed = (
        db.$client
          .prepare(
            `select max(a.created_at) as at, t.project_id as projectId from activity a join tasks t on t.id = a.task_id
             where t.deleted_at is null and t.status = 'done' and a.type = 'task.status_changed'
               and json_extract(a.payload, '$.to') = 'done'
             group by a.task_id having max(a.created_at) >= ?`,
          )
          .all(spanCutoff) as { at: string; projectId: string }[]
      )
        .filter((r) => sees(r.projectId))
        .map((r) => r.at);
      const throughput = computeThroughput(created, completed, METRICS_THROUGHPUT_WEEKS_DEFAULT, nowMs);

      const throughputDaily = computeDailyThroughput(completed, OVERVIEW_THROUGHPUT_DAYS, nowMs);

      const atRiskMilestones = deps.milestones.atRisk(names, nowMs).filter((m) => sees(m.projectId));
      return { throughput, throughputDaily, atRiskMilestones, agents: overviewAgents, tasks: overviewTasks };
    })();
  }

  return { get };
}
