import type {
  CreateMilestoneInput,
  Milestone,
  MilestoneForecast,
  MilestoneForecastSummary,
  MilestonesPage,
  MilestonesPageQuery,
  MilestoneTaskCounts,
  MilestoneWithCounts,
  OverviewMilestone,
  SetMilestoneInput,
  UpdateMilestoneInput,
} from '@awm/shared';
import { and, asc, count, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { activity, milestones, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { AppTypesService } from './app-types.js';
import type { Actor, ServiceContext } from './context.js';
import { computeMilestoneForecast } from './milestone-forecast.js';
import type { ProjectsService } from './projects.js';
import { liveTask } from './task-queries.js';

export type MilestonesService = ReturnType<typeof createMilestonesService>;

const UPDATABLE = ['name', 'description', 'dueDate', 'appTypeId'] as const;

const emptyCounts = (): MilestoneTaskCounts => ({
  total: 0,
  todo: 0,
  in_progress: 0,
  in_review: 0,
  done: 0,
  blocked: 0,
});

/** A UNIQUE violation (e.g. another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`Milestone name already exists: ${name}`);
    }
    throw err;
  }
}

/**
 * Named per-project milestones (CONTRACT "Milestones"): groups of tasks (`tasks.milestoneId`). Names are unique
 * per project, case-insensitively (stored as first written). Every mutation records `milestone.*` activity
 * (taskId null) and emits `milestone.changed` after commit. Deleting a milestone detaches its tasks (the DB
 * sets `milestoneId` to null) and emits `task.changed` for the project so lists refresh.
 */
export function createMilestonesService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService; appTypes: AppTypesService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const get = (id: string): Milestone | null => db.select().from(milestones).where(eq(milestones.id, id)).get() ?? null;

  const mustGet = (id: string): Milestone => {
    const m = get(id);
    if (!m) throw new NotFoundError('Milestone', id);
    return m;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getByName = (projectId: string, name: string): Milestone | null =>
    db
      .select()
      .from(milestones)
      .where(and(eq(milestones.projectId, projectId), eq(milestones.name, name.trim())))
      .get() ?? null;

  const listPlain = (projectId: string): Milestone[] =>
    db.select().from(milestones).where(eq(milestones.projectId, projectId)).orderBy(asc(milestones.name)).all();

  /** Live task counts per milestone of the project (archived tasks included, deleted ones excluded). */
  const countsOf = (projectId: string): Map<string, MilestoneTaskCounts> => {
    const rows = db
      .select({ milestoneId: tasks.milestoneId, status: tasks.status, n: count() })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), liveTask))
      .groupBy(tasks.milestoneId, tasks.status)
      .all();
    const out = new Map<string, MilestoneTaskCounts>();
    for (const r of rows) {
      if (!r.milestoneId) continue;
      const c = out.get(r.milestoneId) ?? emptyCounts();
      c[r.status] += r.n;
      c.total += r.n;
      out.set(r.milestoneId, c);
    }
    return out;
  };

  const list = (projectId: string): MilestoneWithCounts[] => {
    deps.projects.mustGet(projectId);
    const counts = countsOf(projectId);
    return listPlain(projectId).map((m) => ({ ...m, taskCounts: counts.get(m.id) ?? emptyCounts() }));
  };

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): Milestone => {
    const m = getByName(projectId, name);
    if (m) return m;
    const names = listPlain(projectId).map((x) => x.name);
    const err = new NotFoundError('Milestone', name);
    err.message = `Milestone not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  /** Forecast of one milestone from its live tasks' activity (pure read; CONTRACT "Milestone forecast"). */
  const forecastOf = (m: Milestone, nowMs: number): MilestoneForecast => {
    // Tasks that left the milestone are found through the `milestoneId {from, to}` of their `task.updated` rows.
    const leftIds = db
      .selectDistinct({ taskId: activity.taskId })
      .from(activity)
      .where(
        and(
          eq(activity.projectId, m.projectId),
          eq(activity.type, 'task.updated'),
          sql`json_extract(${activity.payload}, '$.milestoneId.from') = ${m.id}`,
        ),
      )
      .all()
      .map((r) => r.taskId)
      .filter((id): id is string => id !== null);
    const rows = db
      .select({ id: tasks.id, status: tasks.status, createdAt: tasks.createdAt, milestoneId: tasks.milestoneId })
      .from(tasks)
      .where(
        and(
          leftIds.length > 0
            ? or(eq(tasks.milestoneId, m.id), inArray(tasks.id, leftIds))
            : eq(tasks.milestoneId, m.id),
          liveTask,
        ),
      )
      .all();
    const history =
      rows.length === 0
        ? []
        : db
            .select({
              type: activity.type,
              taskId: activity.taskId,
              payload: activity.payload,
              createdAt: activity.createdAt,
            })
            .from(activity)
            .where(
              and(
                inArray(activity.type, ['task.created', 'task.status_changed', 'task.updated']),
                // task.updated rows are the bulk of the log; the forecast only reads the milestone moves.
                sql`(${activity.type} <> 'task.updated' or exists (select 1 from json_each(${activity.payload}, '$.changed') where value = 'milestoneId'))`,
                inArray(
                  activity.taskId,
                  rows.map((r) => r.id),
                ),
              ),
            )
            .orderBy(asc(activity.createdAt), sql`${activity}.rowid`)
            .all();
    return computeMilestoneForecast({ milestone: m, tasks: rows, rows: history, now: nowMs });
  };

  const emit = (projectId: string) => ctx.emit({ type: 'milestone.changed', projectId });

  function createIn(projectId: string, input: CreateMilestoneInput, actor?: Actor): Milestone {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getByName(projectId, input.name)) throw new ConflictError(`Milestone name already exists: ${input.name}`);
      const appTypeId = deps.appTypes.resolveRef(projectId, input) ?? null;
      const ts = now();
      const row = mapUnique(input.name, () =>
        db
          .insert(milestones)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            description: input.description ?? null,
            dueDate: input.dueDate ?? null,
            appTypeId,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'milestone.created',
        payload: {
          name: row.name,
          ...(row.dueDate ? { dueDate: row.dueDate } : {}),
          ...(appTypeId ? { appTypeId } : {}),
        },
      });
      emit(projectId);
      return row;
    });
  }

  function updateIn(id: string, input: UpdateMilestoneInput, actor?: Actor): Milestone {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<Pick<Milestone, (typeof UPDATABLE)[number]>> = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`Milestone name already exists: ${input.name}`);
        patch.name = input.name;
      }
      if (input.description !== undefined && input.description !== cur.description)
        patch.description = input.description;
      if (input.dueDate !== undefined && input.dueDate !== cur.dueDate) patch.dueDate = input.dueDate;
      const appTypeId = deps.appTypes.resolveRef(cur.projectId, input);
      if (appTypeId !== undefined && appTypeId !== (cur.appTypeId ?? null)) patch.appTypeId = appTypeId;
      const changed = UPDATABLE.filter((k) => k in patch);
      if (changed.length === 0) return cur;
      const row = mapUnique(patch.name ?? cur.name, () =>
        db
          .update(milestones)
          .set({ ...patch, updatedAt: now() })
          .where(eq(milestones.id, id))
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'milestone.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId);
      // Its untyped tasks inherit the type on read: their cards re-render.
      if ('appTypeId' in patch) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return row;
    });
  }

  function deleteIn(id: string, actor?: Actor): Milestone {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const detached = db
        .select({ n: count() })
        .from(tasks)
        .where(and(eq(tasks.milestoneId, id), liveTask))
        .get()!.n;
      // Every task that loses the milestone (deleted ones too): time travel puts it back on them.
      const taskIds = db
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.milestoneId, id))
        .all()
        .map((r) => r.id);
      // ON DELETE SET NULL detaches the tasks (live and deleted ones) in the same statement.
      db.delete(milestones).where(eq(milestones.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'milestone.deleted',
        payload: { name: cur.name, detachedTasks: detached, milestoneId: id, taskIds },
      });
      emit(cur.projectId);
      if (detached > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return cur;
    });
  }

  /** Runs a mutation, then marks the acting agent as seen (after commit). */
  const withTouch = <T>(actor: Actor, fn: () => T): T => {
    const result = fn();
    touch(actor);
    return result;
  };

  return {
    /** Milestones of the project ordered by name, with live task counts; NotFoundError for an unknown project. */
    list,

    /**
     * One page of `list` with the completed milestones (tasks, all done) moved last, name order kept within each
     * group, and the project's milestone `total` (CONTRACT "Pagination").
     */
    page(projectId: string, query: MilestonesPageQuery): MilestonesPage {
      const all = list(projectId);
      const completed = (m: MilestoneWithCounts) => m.taskCounts.total > 0 && m.taskCounts.done === m.taskCounts.total;
      const ordered = [...all.filter((m) => !completed(m)), ...all.filter(completed)];
      const rows = ordered.slice(query.offset, query.offset + query.limit);
      const nowMs = Date.now();
      return {
        items: rows.map(({ taskCounts, ...m }) => {
          // Forecast only for milestones that show a risk chip: due date and open work.
          let forecast: MilestoneForecastSummary | null = null;
          if (m.dueDate !== null && taskCounts.done < taskCounts.total) {
            const { etaDate, risk, uncertain } = forecastOf(m, nowMs);
            forecast = { etaDate, risk, uncertain };
          }
          return { ...m, taskCounts, forecast };
        }),
        total: all.length,
      };
    },
    /** Burn-down + ETA + risk of one milestone; NotFoundError for an unknown id. */
    forecast: (id: string, nowMs: number = Date.now()): MilestoneForecast => forecastOf(mustGet(id), nowMs),

    /** ETA / risk of every milestone of the project, by lower-cased name (MCP `list_milestones`). */
    forecastSummaries(projectId: string, nowMs: number = Date.now()): Map<string, MilestoneForecastSummary> {
      deps.projects.mustGet(projectId);
      return new Map(
        listPlain(projectId).map((m) => {
          const { etaDate, risk, uncertain } = forecastOf(m, nowMs);
          return [m.name.toLowerCase(), { etaDate, risk, uncertain }];
        }),
      );
    },

    /**
     * Milestones of all projects with open work and a risk of `at_risk` / `late` (overview tile), late first,
     * then by due date and name. Milestones without a due date are never at risk.
     */
    atRisk(projectNames: Map<string, string>, nowMs: number = Date.now()): OverviewMilestone[] {
      const out: OverviewMilestone[] = [];
      // Milestones without live open tasks are never at risk: skip their activity replay.
      const withOpen = new Set(
        db
          .selectDistinct({ id: tasks.milestoneId })
          .from(tasks)
          .where(and(isNotNull(tasks.milestoneId), liveTask, sql`${tasks.status} <> 'done'`))
          .all()
          .map((r) => r.id),
      );
      for (const m of db.select().from(milestones).where(isNotNull(milestones.dueDate)).all()) {
        if (!withOpen.has(m.id)) continue;
        const f = forecastOf(m, nowMs);
        if (f.risk === 'ok') continue;
        out.push({
          id: m.id,
          projectId: m.projectId,
          projectName: projectNames.get(m.projectId) ?? '',
          name: m.name,
          dueDate: m.dueDate,
          open: f.open,
          etaDate: f.etaDate,
          risk: f.risk,
          uncertain: f.uncertain,
        });
      }
      const rank = (r: OverviewMilestone) => (r.risk === 'late' ? 0 : 1);
      return out.sort(
        (a, b) => rank(a) - rank(b) || (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || a.name.localeCompare(b.name),
      );
    },

    get,
    mustGet,
    getByName,
    mustGetByName,

    /** ConflictError when the name is taken (case-insensitively) in the project. */
    create: (projectId: string, input: CreateMilestoneInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /** Diffs the fields; a no-op writes no activity and emits nothing. Rename conflict: ConflictError. */
    update: (id: string, input: UpdateMilestoneInput, actor?: Actor) =>
      withTouch(actor, () => updateIn(id, input, actor)),

    /**
     * MCP `set_milestone`: updates the description / due date / app type (unless omitted) of the milestone with this name,
     * or creates it. The stored name keeps its original case. Last writer wins.
     */
    upsertByName(input: SetMilestoneInput, actor?: Actor): { milestone: Milestone; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getByName(input.projectId, input.name);
          if (cur) {
            const milestone = updateIn(
              cur.id,
              {
                ...(input.description !== undefined ? { description: input.description } : {}),
                ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
                ...(input.appType !== undefined ? { appType: input.appType } : {}),
              },
              actor,
            );
            return { milestone, created: false };
          }
          const milestone = createIn(
            input.projectId,
            {
              name: input.name,
              ...(input.description != null ? { description: input.description } : {}),
              ...(input.dueDate != null ? { dueDate: input.dueDate } : {}),
              ...(input.appType != null ? { appType: input.appType } : {}),
            },
            actor,
          );
          return { milestone, created: true };
        }),
      );
    },

    /** Hard delete; its tasks stay and lose their milestone. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /** MCP `delete_milestone`: NotFoundError (listing the available names) for an unknown name. */
    deleteByName(projectId: string, name: string, actor?: Actor): Milestone {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(projectId);
          return deleteIn(mustGetByName(projectId, name).id, actor);
        }),
      );
    },
  };
}
