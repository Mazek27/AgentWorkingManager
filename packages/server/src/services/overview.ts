import { and, desc, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  AGENT_LIVE_WINDOW_MS,
  OVERVIEW_GROUPS,
  OVERVIEW_STATUSES,
  overviewGroupOf,
  type Overview,
  type OverviewTask,
} from '@awm/shared';
import { agents, projects, questions, tasks } from '../db/schema.js';
import type { VisibleProjects } from './access.js';
import type { ServiceContext } from './context.js';
import type { MilestonesService } from './milestones.js';
import { queryTasks } from './task-queries.js';

export type OverviewService = ReturnType<typeof createOverviewService>;

const rank = (t: OverviewTask) => OVERVIEW_GROUPS.indexOf(overviewGroupOf(t) ?? 'in_progress');

/**
 * Cross-project attention list (CONTRACT "Global overview"). Pure read: no activity, no events. `visible` limits it
 * to the projects the caller sees (CONTRACT "Project access"; default every project).
 */
export function createOverviewService(ctx: ServiceContext, deps: { milestones: MilestonesService }) {
  const { db } = ctx;

  function get(nowMs: number = Date.now(), visible: VisibleProjects = '*'): Overview {
    const sees = (projectId: string) => visible === '*' || visible.has(projectId);
    // One read transaction, so agents and tasks come from the same snapshot.
    return db.$client.transaction(() => {
      const names = new Map(db.select({ id: projects.id, name: projects.name }).from(projects).all().map((p) => [p.id, p.name]));

      const hasOpenQuestion = sql`exists (select 1 from ${questions} where ${questions.taskId} = ${tasks.id} and ${questions.status} = 'open')`;
      const list = queryTasks(
        db,
        and(isNull(tasks.archivedAt), isNull(tasks.deletedAt), or(inArray(tasks.status, [...OVERVIEW_STATUSES]), hasOpenQuestion)),
      );
      const overviewTasks: OverviewTask[] = list
        .filter((task) => sees(task.projectId))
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
        .filter((a) => sees(a.projectId))
        .map((a) => ({ ...a, projectName: names.get(a.projectId) ?? '' }));

      const atRiskMilestones = deps.milestones.atRisk(names, nowMs).filter((m) => sees(m.projectId));
      return { atRiskMilestones, agents: overviewAgents, tasks: overviewTasks };
    })();
  }

  return { get };
}
