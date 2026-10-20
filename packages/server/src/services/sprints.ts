import {
  type CompleteSprintInput,
  type CompleteSprintResult,
  type CreateSprintInput,
  estimateMinutes,
  MAX_SPRINTS_PER_PROJECT,
  type SetSprintInput,
  SPRINT_DEFAULT_DAYS,
  SPRINT_RESERVED_NAMES,
  type Sprint,
  type SprintCompletedStats,
  type SprintStats,
  type SprintWithStats,
  type UpdateSprintInput,
} from '@awm/shared';
import { and, asc, count, eq, inArray, ne } from 'drizzle-orm';
import { sprints, tasks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { liveTask } from './task-queries.js';
import { sprintReadOnlyMessage } from './tasks.js';

export type SprintsService = ReturnType<typeof createSprintsService>;

export interface SprintsConfig {
  /** Clock (default `new Date()`) for the default dates; injectable for tests. */
  clock?: () => Date;
}

/** One completed sprint in `velocity` (from its frozen `completedStats`). */
export interface SprintVelocityPoint {
  id: string;
  name: string;
  completedAt: string;
  done: number;
  total: number;
  doneMinutes: number;
  estimatedMinutes: number;
}

/** Velocity of a project: completed sprints oldest -> newest and the averages of the last 3 (null: none completed). */
export interface SprintVelocity {
  sprints: SprintVelocityPoint[];
  averageDoneMinutes: number | null;
  averageDone: number | null;
}

/** How many completed sprints the velocity averages cover (the newest ones). */
export const VELOCITY_AVERAGE_OF = 3;

type SprintRow = typeof sprints.$inferSelect;

const UPDATABLE = ['name', 'goal', 'startDate', 'endDate', 'capacityHours'] as const;
const DAY_MS = 86_400_000;

const emptyStats = (): SprintStats => ({
  total: 0,
  done: 0,
  open: 0,
  estimatedMinutes: 0,
  doneMinutes: 0,
  unestimated: 0,
});

/** `YYYY-MM-DD` of `ms` in UTC. */
const utcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** `date` (`YYYY-MM-DD`) plus `days` days. */
export const addDays = (date: string, days: number): string =>
  utcDate(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS);

/**
 * Days left in a sprint ending on `endDate` (`YYYY-MM-DD`), counted in UTC days with today and the end day both
 * included: 1 on the last day, 0 once it has passed (never negative). Server, MCP and digest use UTC; the web uses
 * the viewer's local day.
 */
export const daysLeftUtc = (endDate: string, nowMs: number): number => {
  const diff = Math.round(
    (Date.parse(`${endDate}T00:00:00.000Z`) - Date.parse(`${utcDate(nowMs)}T00:00:00.000Z`)) / DAY_MS,
  );
  return Math.max(0, diff + 1);
};

const statsFields = (s: SprintStats): SprintStats => ({
  total: s.total,
  done: s.done,
  open: s.open,
  estimatedMinutes: s.estimatedMinutes,
  doneMinutes: s.doneMinutes,
  unestimated: s.unestimated,
});

const toSprint = ({ completedStats: _stats, ...sprint }: SprintRow): Sprint => sprint;

const isReserved = (name: string) => (SPRINT_RESERVED_NAMES as readonly string[]).includes(name.trim().toLowerCase());

const isUnique = (err: unknown) => (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE';

/**
 * Per-project sprints (CONTRACT "Sprints"): time boxes `planned -> active -> completed` holding tasks
 * (`tasks.sprintId`, null = backlog). Names are unique per project case-insensitively and not reserved
 * (`none` / `active` / `backlog`); at most one sprint per project is active (also a partial unique index); a completed
 * sprint is read-only and keeps the stats snapshot taken at completion. Every mutation records `sprint.*` activity
 * (taskId null) and emits `sprint.changed` after commit (+ `task.changed` when tasks moved or were detached).
 * `moveTasks` is the tasks service's `moveTasks` (injected: the tasks service is built first).
 */
export function createSprintsService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    projects: ProjectsService;
    moveTasks: (ids: string[], sprintId: string | null, actor?: Actor) => string[];
  },
  config: SprintsConfig = {},
) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  /** Runs a mutation, then marks the acting agent as seen (after commit). */
  const withTouch = <T>(actor: Actor, fn: () => T): T => {
    const result = fn();
    touch(actor);
    return result;
  };

  const getRow = (id: string): SprintRow | null => db.select().from(sprints).where(eq(sprints.id, id)).get() ?? null;

  const mustGetRow = (id: string): SprintRow => {
    const row = getRow(id);
    if (!row) throw new NotFoundError('Sprint', id);
    return row;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getRowByName = (projectId: string, name: string): SprintRow | null =>
    db
      .select()
      .from(sprints)
      .where(and(eq(sprints.projectId, projectId), eq(sprints.name, name.trim())))
      .get() ?? null;

  const activeRow = (projectId: string): SprintRow | null =>
    db
      .select()
      .from(sprints)
      .where(and(eq(sprints.projectId, projectId), eq(sprints.state, 'active')))
      .get() ?? null;

  const rowsOf = (projectId: string): SprintRow[] =>
    db.select().from(sprints).where(eq(sprints.projectId, projectId)).all();

  /** Live stats per sprint id (live tasks: deleted excluded, archived included); sprints without tasks are absent. */
  const statsOf = (sprintIds: string[]): Map<string, SprintStats> => {
    const out = new Map<string, SprintStats>();
    if (sprintIds.length === 0) return out;
    const rows = db
      .select({ sprintId: tasks.sprintId, status: tasks.status, estimate: tasks.estimate })
      .from(tasks)
      .where(and(inArray(tasks.sprintId, sprintIds), liveTask))
      .all();
    for (const r of rows) {
      if (!r.sprintId) continue;
      const s = out.get(r.sprintId) ?? emptyStats();
      const done = r.status === 'done';
      const minutes = r.estimate == null ? null : estimateMinutes(r.estimate);
      s.total += 1;
      if (done) s.done += 1;
      else s.open += 1;
      if (minutes === null) s.unestimated += 1;
      else {
        s.estimatedMinutes += minutes;
        if (done) s.doneMinutes += minutes;
      }
      out.set(r.sprintId, s);
    }
    return out;
  };

  /** `stats` = live for planned / active sprints, the frozen snapshot for completed ones. */
  const withStats = (row: SprintRow, live: Map<string, SprintStats>): SprintWithStats => ({
    ...toSprint(row),
    stats:
      row.state === 'completed'
        ? row.completedStats
          ? statsFields(row.completedStats)
          : emptyStats()
        : (live.get(row.id) ?? emptyStats()),
    completedStats: row.completedStats ?? null,
  });

  const stateRank = { active: 0, planned: 1, completed: 2 } as const;

  /** Active first, then planned by start date (then name), then completed by completion time, newest first. */
  const compare = (a: SprintRow, b: SprintRow): number =>
    stateRank[a.state] - stateRank[b.state] ||
    (a.state === 'completed'
      ? (b.completedAt ?? '').localeCompare(a.completedAt ?? '')
      : a.startDate.localeCompare(b.startDate)) ||
    a.name.localeCompare(b.name);

  const list = (projectId: string): SprintWithStats[] => {
    deps.projects.mustGet(projectId);
    const rows = rowsOf(projectId).sort(compare);
    const live = statsOf(rows.filter((r) => r.state !== 'completed').map((r) => r.id));
    return rows.map((r) => withStats(r, live));
  };

  const mustGetWithStats = (id: string): SprintWithStats => {
    const row = mustGetRow(id);
    return withStats(row, row.state === 'completed' ? new Map() : statsOf([row.id]));
  };

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): Sprint => {
    const row = getRowByName(projectId, name);
    if (row) return toSprint(row);
    const names = rowsOf(projectId)
      .sort(compare)
      .map((x) => x.name);
    const err = new NotFoundError('Sprint', name);
    err.message = `Sprint not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  const emit = (projectId: string) => ctx.emit({ type: 'sprint.changed', projectId });

  const nameTaken = (name: string) => new ConflictError(`Sprint name already exists: ${name}`);

  const checkName = (name: string) => {
    if (isReserved(name)) throw new InvalidInputError(`Sprint name cannot be ${SPRINT_RESERVED_NAMES.join(' / ')}`);
  };

  const checkDates = (startDate: string, endDate: string) => {
    if (endDate < startDate) throw new InvalidInputError('endDate must not be before startDate');
  };

  /** Today (UTC) or the day after the latest non-completed sprint's end, whichever is later. */
  const defaultStart = (projectId: string): string => {
    const today = utcDate(clock().getTime());
    const latestEnd = rowsOf(projectId)
      .filter((r) => r.state !== 'completed')
      .reduce<string | null>((max, r) => (max === null || r.endDate > max ? r.endDate : max), null);
    if (latestEnd === null) return today;
    const next = addDays(latestEnd, 1);
    return next > today ? next : today;
  };

  const readOnly = (row: SprintRow) => new ConflictError(sprintReadOnlyMessage(row.name));

  function createIn(projectId: string, input: CreateSprintInput, actor?: Actor): Sprint {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      const name = input.name.trim();
      checkName(name);
      if (getRowByName(projectId, name)) throw nameTaken(name);
      const total = db.select({ n: count() }).from(sprints).where(eq(sprints.projectId, projectId)).get()!.n;
      if (total >= MAX_SPRINTS_PER_PROJECT)
        throw new ConflictError(`Too many sprints in the project (max ${MAX_SPRINTS_PER_PROJECT})`);
      const startDate = input.startDate ?? defaultStart(projectId);
      const endDate = input.endDate ?? addDays(startDate, SPRINT_DEFAULT_DAYS - 1);
      checkDates(startDate, endDate);
      const ts = now();
      let row: SprintRow;
      try {
        row = db
          .insert(sprints)
          .values({
            id: newId(),
            projectId,
            name,
            goal: input.goal ?? null,
            startDate,
            endDate,
            capacityHours: input.capacityHours ?? null,
            state: 'planned',
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get();
      } catch (err) {
        if (isUnique(err)) throw nameTaken(name);
        throw err;
      }
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'sprint.created',
        payload: { name: row.name, startDate: row.startDate, endDate: row.endDate },
      });
      emit(projectId);
      return toSprint(row);
    });
  }

  function updateIn(id: string, input: UpdateSprintInput, actor?: Actor): Sprint {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      if (cur.state === 'completed') throw readOnly(cur);
      const patch: Partial<Pick<SprintRow, (typeof UPDATABLE)[number]>> = {};
      if (input.name !== undefined) {
        const name = input.name.trim();
        if (name !== cur.name) {
          checkName(name);
          const other = getRowByName(cur.projectId, name);
          if (other && other.id !== cur.id) throw nameTaken(name);
          patch.name = name;
        }
      }
      if (input.goal !== undefined && input.goal !== cur.goal) patch.goal = input.goal;
      if (input.startDate !== undefined && input.startDate !== cur.startDate) patch.startDate = input.startDate;
      if (input.endDate !== undefined && input.endDate !== cur.endDate) patch.endDate = input.endDate;
      if (input.capacityHours !== undefined && input.capacityHours !== cur.capacityHours)
        patch.capacityHours = input.capacityHours;
      checkDates(patch.startDate ?? cur.startDate, patch.endDate ?? cur.endDate);
      const changed = UPDATABLE.filter((k) => k in patch);
      if (changed.length === 0) return toSprint(cur);
      let row: SprintRow;
      try {
        row = db
          .update(sprints)
          .set({ ...patch, updatedAt: now() })
          .where(eq(sprints.id, id))
          .returning()
          .get()!;
      } catch (err) {
        if (isUnique(err)) throw nameTaken(patch.name ?? cur.name);
        throw err;
      }
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'sprint.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId);
      return toSprint(row);
    });
  }

  function startIn(id: string, actor?: Actor): Sprint {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      if (cur.state === 'completed') throw readOnly(cur);
      if (cur.state === 'active') throw new ConflictError(`Sprint ${cur.name} is already active`);
      const other = activeRow(cur.projectId);
      if (other) throw new ConflictError(`Sprint ${other.name} is already active`);
      const ts = now();
      let row: SprintRow;
      try {
        row = db
          .update(sprints)
          .set({ state: 'active', startedAt: ts, updatedAt: ts })
          .where(eq(sprints.id, id))
          .returning()
          .get()!;
      } catch (err) {
        // The partial unique index: another process started a sprint first.
        if (isUnique(err))
          throw new ConflictError(`Sprint ${activeRow(cur.projectId)?.name ?? 'another sprint'} is already active`);
        throw err;
      }
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'sprint.started',
        payload: { name: row.name, sprintId: row.id, startDate: row.startDate, endDate: row.endDate },
      });
      emit(cur.projectId);
      return toSprint(row);
    });
  }

  function completeIn(id: string, input: CompleteSprintInput, actor?: Actor): CompleteSprintResult {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      if (cur.state === 'completed') throw readOnly(cur);
      if (cur.state !== 'active') throw new ConflictError(`Sprint ${cur.name} is not active`);
      let target: SprintRow | null = null;
      if (input.openTasks === 'move') {
        if (!input.toSprintId) throw new InvalidInputError('toSprintId is required when openTasks is move');
        target = mustGetRow(input.toSprintId);
        if (target.projectId !== cur.projectId)
          throw new ConflictError(`Sprint ${target.name} belongs to another project`);
        if (target.state !== 'planned') throw new ConflictError(`Sprint ${target.name} is not planned`);
      }
      // Snapshot BEFORE the carry-over, so the frozen stats (and velocity) describe the sprint as it ended.
      const stats = statsOf([id]).get(id) ?? emptyStats();
      const openIds = db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.sprintId, id), liveTask, ne(tasks.status, 'done')))
        .orderBy(asc(tasks.position), asc(tasks.createdAt))
        .all()
        .map((r) => r.id);
      const completedStats: SprintCompletedStats = {
        ...stats,
        carriedOver: openIds.length,
        openTasks: input.openTasks,
        toSprintId: target?.id ?? null,
      };
      const ts = now();
      const row = db
        .update(sprints)
        .set({ state: 'completed', completedAt: ts, completedStats, updatedAt: ts })
        .where(eq(sprints.id, id))
        .returning()
        .get()!;
      // `keep`: the open tasks stay in the completed sprint (they may be moved out later).
      const moved = input.openTasks === 'keep' ? [] : deps.moveTasks(openIds, target?.id ?? null, actor);
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'sprint.completed',
        payload: {
          name: row.name,
          sprintId: row.id,
          stats: completedStats,
          moved: moved.length,
          ...(target ? { toSprint: target.name } : {}),
        },
      });
      emit(cur.projectId);
      if (moved.length > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return { sprint: withStats(row, new Map()), moved };
    });
  }

  function deleteIn(id: string, actor?: Actor): Sprint {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      if (cur.state === 'completed') throw readOnly(cur);
      if (cur.state !== 'planned')
        throw new ConflictError(`Sprint ${cur.name} is ${cur.state}; only a planned sprint can be deleted`);
      const detached = db
        .select({ n: count() })
        .from(tasks)
        .where(and(eq(tasks.sprintId, id), liveTask))
        .get()!.n;
      // Every task that loses the sprint (deleted ones too).
      const taskIds = db
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.sprintId, id))
        .all()
        .map((r) => r.id);
      // ON DELETE SET NULL detaches the tasks in the same statement.
      db.delete(sprints).where(eq(sprints.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'sprint.deleted',
        payload: { name: cur.name, sprintId: id, detachedTasks: detached, taskIds },
      });
      emit(cur.projectId);
      if (detached > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return toSprint(cur);
    });
  }

  return {
    /** Sprints of the project (active, planned by start date, completed newest first) with stats; 404 project. */
    list,

    get: (id: string): Sprint | null => {
      const row = getRow(id);
      return row ? toSprint(row) : null;
    },
    mustGet: (id: string): Sprint => toSprint(mustGetRow(id)),
    /** One sprint with its stats (live, or the snapshot when completed); NotFoundError for an unknown id. */
    mustGetWithStats,
    getByName: (projectId: string, name: string): Sprint | null => {
      const row = getRowByName(projectId, name);
      return row ? toSprint(row) : null;
    },
    mustGetByName,
    /** The project's active sprint, or null. */
    active: (projectId: string): Sprint | null => {
      const row = activeRow(projectId);
      return row ? toSprint(row) : null;
    },

    /** New planned sprint with default dates; name taken / cap -> ConflictError, end before start -> InvalidInputError. */
    create: (projectId: string, input: CreateSprintInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /** Diffs the fields (no-op writes nothing); completed -> ConflictError (read-only). */
    update: (id: string, input: UpdateSprintInput, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /** planned -> active; another active sprint / not planned -> ConflictError. */
    start: (id: string, actor?: Actor) => withTouch(actor, () => startIn(id, actor)),

    /**
     * active -> completed: freezes `completedStats` (taken before the carry-over), then carries the open tasks over
     * (`backlog` / `keep` / `move` into a planned sprint of the same project). Returns the sprint and the moved ids.
     */
    complete: (id: string, input: CompleteSprintInput, actor?: Actor) =>
      withTouch(actor, () => completeIn(id, input, actor)),

    /** Deletes a planned sprint; its tasks go back to the backlog. Active / completed -> ConflictError. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /**
     * MCP `set_sprint`: updates the goal / dates / capacity (unless omitted) of the sprint with this name or creates it;
     * `start: true` then starts it (a no-op when it is already active). A completed sprint -> ConflictError.
     */
    upsertByName(input: SetSprintInput, actor?: Actor): { sprint: Sprint; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getRowByName(input.projectId, input.name);
          let sprint: Sprint;
          if (cur) {
            sprint = updateIn(
              cur.id,
              {
                ...(input.goal !== undefined ? { goal: input.goal } : {}),
                ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
                ...(input.endDate !== undefined ? { endDate: input.endDate } : {}),
                ...(input.capacityHours !== undefined ? { capacityHours: input.capacityHours } : {}),
              },
              actor,
            );
          } else {
            sprint = createIn(
              input.projectId,
              {
                name: input.name,
                ...(input.goal != null ? { goal: input.goal } : {}),
                ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
                ...(input.endDate !== undefined ? { endDate: input.endDate } : {}),
                ...(input.capacityHours != null ? { capacityHours: input.capacityHours } : {}),
              },
              actor,
            );
          }
          if (input.start && sprint.state === 'planned') sprint = startIn(sprint.id, actor);
          return { sprint, created: !cur };
        }),
      );
    },

    /** Completed sprints oldest -> newest (from their snapshots) and the averages of the newest 3; 404 project. */
    velocity(projectId: string): SprintVelocity {
      deps.projects.mustGet(projectId);
      const points = rowsOf(projectId)
        .filter((r) => r.state === 'completed')
        .sort((a, b) => (a.completedAt ?? '').localeCompare(b.completedAt ?? '') || a.name.localeCompare(b.name))
        .map((r): SprintVelocityPoint => {
          const s = r.completedStats ?? emptyStats();
          return {
            id: r.id,
            name: r.name,
            completedAt: r.completedAt ?? r.updatedAt,
            done: s.done,
            total: s.total,
            doneMinutes: s.doneMinutes,
            estimatedMinutes: s.estimatedMinutes,
          };
        });
      const recent = points.slice(-VELOCITY_AVERAGE_OF);
      const avg = (pick: (p: SprintVelocityPoint) => number) =>
        recent.length === 0 ? null : Math.round(recent.reduce((sum, p) => sum + pick(p), 0) / recent.length);
      return { sprints: points, averageDoneMinutes: avg((p) => p.doneMinutes), averageDone: avg((p) => p.done) };
    },
  };
}
