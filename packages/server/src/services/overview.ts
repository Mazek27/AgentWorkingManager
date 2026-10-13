import { and, desc, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  AGENT_LIVE_WINDOW_MS,
  METRICS_THROUGHPUT_WEEKS_DEFAULT,
  OVERVIEW_GROUPS,
  OVERVIEW_STATUSES,
  overviewGroupOf,
  type Overview,
  type OverviewTask,
} from '@awm/shared';
import { agents, projects, questions, tasks } from '../db/schema.js';
import { computeThroughput, throughputSpanStart } from './throughput.js';
import type { ServiceContext } from './context.js';
import type { MilestonesService } from './milestones.js';
import { queryTasks } from './task-queries.js';

export type OverviewService = ReturnType<typeof createOverviewService>;

const rank = (t: OverviewTask) => OVERVIEW_GROUPS.indexOf(overviewGroupOf(t) ?? 'in_progress');

/**
 * Cross-project attention list (CONTRACT "Global overview"). Pure read: no activity, no events.
 *
 * `throughput` (weekly created/completed over the last 8 weeks, all projects) is an approximation of the Metrics
 * replay: created = live tasks by `created_at`; completed = live `done` tasks at their latest `-> done` status change.
 * No review-gate credit and no creation-in-done, so it can differ slightly from a project's Metrics view.
 */
export function createOverviewService(ctx: ServiceContext, deps: { milestones: MilestonesService }) {
  const { db } = ctx;

  function get(nowMs: number = Date.now()): Overview {
    // One read transaction, so agents and tasks come from the same snapshot.
    return db.$client.transaction(() => {
      const names = new Map(db.select({ id: projects.id, name: projects.name }).from(projects).all().map((p) => [p.id, p.name]));

      const hasOpenQuestion = sql`exists (select 1 from ${questions} where ${questions.taskId} = ${tasks.id} and ${questions.status} = 'open')`;
      const list = queryTasks(
        db,
        and(isNull(tasks.archivedAt), isNull(tasks.deletedAt), or(inArray(tasks.status, [...OVERVIEW_STATUSES]), hasOpenQuestion)),
      );
      const overviewTasks: OverviewTask[] = list
        .map(({ description: _d, ...task }) => ({ ...task, projectName: names.get(task.projectId) ?? '' }))
        .sort((a, b) => rank(a) - rank(b) || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0) || (a.id < b.id ? -1 : 1));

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
        .map((a) => ({ ...a, projectName: names.get(a.projectId) ?? '' }));

      const spanCutoff = new Date(throughputSpanStart(METRICS_THROUGHPUT_WEEKS_DEFAULT, nowMs)).toISOString();
      const created = db
        .select({ at: tasks.createdAt })
        .from(tasks)
        .where(and(isNull(tasks.deletedAt), gte(tasks.createdAt, spanCutoff)))
        .all()
        .map((r) => r.at);
      const completed = (
        db.$client
          .prepare(
            `select max(a.created_at) as at from activity a join tasks t on t.id = a.task_id
             where t.deleted_at is null and t.status = 'done' and a.type = 'task.status_changed'
               and json_extract(a.payload, '$.to') = 'done'
             group by a.task_id having max(a.created_at) >= ?`,
          )
          .all(spanCutoff) as { at: string }[]
      ).map((r) => r.at);
      const throughput = computeThroughput(created, completed, METRICS_THROUGHPUT_WEEKS_DEFAULT, nowMs);

      return { throughput, atRiskMilestones: deps.milestones.atRisk(names, nowMs), agents: overviewAgents, tasks: overviewTasks };
    })();
  }

  return { get };
}
