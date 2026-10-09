import { and, asc, eq, getTableColumns, lte, type SQL } from 'drizzle-orm';
import {
  DEFAULT_SCHEDULE_TIMEZONE,
  nextCronRun,
  zonedDate,
  type CreateScheduleInput,
  type Schedule,
  type ScheduleRunResult,
  type SetScheduleInput,
  type UpdateScheduleInput,
} from '@awm/shared';
import { milestones, schedules, taskTemplates, tasks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { MilestonesService } from './milestones.js';
import type { ProjectsService } from './projects.js';
import type { TasksService } from './tasks.js';
import type { TemplatesService } from './templates.js';

export type SchedulesService = ReturnType<typeof createSchedulesService>;

export interface SchedulesConfig {
  /** Clock for `nextRunAt` (default `new Date()`); injectable for tests. */
  clock?: () => Date;
}

/** One schedule the scheduler could not run (it is retried on the next tick). */
export interface ScheduleRunFailure {
  scheduleId: string;
  name: string;
  error: unknown;
}

export interface RunDueResult {
  created: ScheduleRunResult[];
  failed: ScheduleRunFailure[];
}

type ScheduleRow = typeof schedules.$inferSelect;

/** Field names in `schedule.updated {changed}` (the API names: `template` / `milestone`, not the ids). */
const UPDATABLE = ['name', 'cron', 'timezone', 'title', 'description', 'template', 'milestone', 'enabled'] as const;
type Changed = (typeof UPDATABLE)[number];

/** A UNIQUE violation (e.g. another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`Schedule name already exists: ${name}`);
    }
    throw err;
  }
}

/** The next scheduled run after `from` as ISO, or null while disabled / when the expression never fires again. */
const nextRunAfter = (s: Pick<ScheduleRow, 'cron' | 'timezone' | 'enabled'>, from: Date): string | null =>
  s.enabled ? (nextCronRun(s.cron, from, s.timezone)?.toISOString() ?? null) : null;

/** Bound for the catch-up walk (a per-minute schedule after a long downtime); beyond it the last reached run dates the task. */
const CATCH_UP_STEPS = 20_000;

/** The most recent scheduled run at or before `at`, starting from the stored `nextRunAt` (which is itself due). */
function latestRunUpTo(s: Pick<ScheduleRow, 'cron' | 'timezone' | 'nextRunAt'>, at: Date): Date {
  let latest = new Date(s.nextRunAt!);
  for (let i = 0; i < CATCH_UP_STEPS; i++) {
    const next = nextCronRun(s.cron, latest, s.timezone);
    if (!next || next.getTime() > at.getTime()) break;
    latest = next;
  }
  return latest;
}

/**
 * Recurring tasks (CONTRACT "Recurring tasks"): named per-project cron schedules. Each run creates one task titled
 * `<title> <YYYY-MM-DD>` (the run's date in the schedule's time zone) with the schedule's description, template steps
 * and milestone; while the previous run's task is still open (live, not done) the new one is `blockedBy` it. Config
 * writes record `schedule.*` activity (taskId null) and emit `schedule.changed`; a run records the task's own
 * `task.created` (with `scheduleId` / `schedule`) and emits `schedule.changed` for the new `lastRunAt` / `nextRunAt`.
 */
export function createSchedulesService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    projects: ProjectsService;
    tasks: TasksService;
    templates: TemplatesService;
    milestones: MilestonesService;
  },
  config: SchedulesConfig = {},
) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  /** Schedules with their template / milestone names, by name. */
  const views = (where: SQL | undefined): Schedule[] =>
    db
      .select({ ...getTableColumns(schedules), template: taskTemplates.name, milestone: milestones.name })
      .from(schedules)
      .leftJoin(taskTemplates, eq(taskTemplates.id, schedules.templateId))
      .leftJoin(milestones, eq(milestones.id, schedules.milestoneId))
      .where(where)
      .orderBy(asc(schedules.name), asc(schedules.id))
      .all();

  const getRow = (id: string): ScheduleRow | null => db.select().from(schedules).where(eq(schedules.id, id)).get() ?? null;

  const mustGetRow = (id: string): ScheduleRow => {
    const row = getRow(id);
    if (!row) throw new NotFoundError('Schedule', id);
    return row;
  };

  const get = (id: string): Schedule | null => views(eq(schedules.id, id))[0] ?? null;

  const mustGet = (id: string): Schedule => {
    const s = get(id);
    if (!s) throw new NotFoundError('Schedule', id);
    return s;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getByName = (projectId: string, name: string): ScheduleRow | null =>
    db
      .select()
      .from(schedules)
      .where(and(eq(schedules.projectId, projectId), eq(schedules.name, name.trim())))
      .get() ?? null;

  const list = (projectId: string): Schedule[] => {
    deps.projects.mustGet(projectId);
    return views(eq(schedules.projectId, projectId));
  };

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): ScheduleRow => {
    const s = getByName(projectId, name);
    if (s) return s;
    const names = list(projectId).map((x) => x.name);
    const err = new NotFoundError('Schedule', name);
    err.message = `Schedule not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  /** Template / milestone names -> ids in the project (NotFoundError lists the available names); null clears. */
  const resolveRefs = (projectId: string, input: { template?: string | null; milestone?: string | null }) => ({
    templateId:
      input.template === undefined ? undefined : input.template === null ? null : deps.templates.mustGetByName(projectId, input.template).id,
    milestoneId:
      input.milestone === undefined
        ? undefined
        : input.milestone === null
          ? null
          : deps.milestones.mustGetByName(projectId, input.milestone).id,
  });

  const emit = (projectId: string) => ctx.emit({ type: 'schedule.changed', projectId });

  function createIn(projectId: string, input: CreateScheduleInput, actor?: Actor): Schedule {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getByName(projectId, input.name)) throw new ConflictError(`Schedule name already exists: ${input.name}`);
      const refs = resolveRefs(projectId, input);
      const ts = now();
      const timezone = input.timezone ?? DEFAULT_SCHEDULE_TIMEZONE;
      const enabled = input.enabled ?? true;
      const row = mapUnique(input.name, () =>
        db
          .insert(schedules)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            cron: input.cron,
            timezone,
            title: input.title,
            description: input.description ?? null,
            templateId: refs.templateId ?? null,
            milestoneId: refs.milestoneId ?? null,
            enabled,
            lastRunAt: null,
            nextRunAt: nextRunAfter({ cron: input.cron, timezone, enabled }, clock()),
            lastTaskId: null,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'schedule.created',
        payload: { name: row.name, cron: row.cron, timezone: row.timezone, enabled: row.enabled },
      });
      emit(projectId);
      return mustGet(row.id);
    });
  }

  function updateIn(id: string, input: UpdateScheduleInput, actor?: Actor): Schedule {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      const patch: Partial<ScheduleRow> = {};
      const changed: Changed[] = [];
      const set = <K extends keyof ScheduleRow>(field: Changed, key: K, value: ScheduleRow[K] | undefined) => {
        if (value === undefined || value === cur[key]) return;
        patch[key] = value;
        changed.push(field);
      };
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`Schedule name already exists: ${input.name}`);
      }
      const refs = resolveRefs(cur.projectId, input);
      set('name', 'name', input.name);
      set('cron', 'cron', input.cron);
      set('timezone', 'timezone', input.timezone);
      set('title', 'title', input.title);
      set('description', 'description', input.description);
      set('template', 'templateId', refs.templateId);
      set('milestone', 'milestoneId', refs.milestoneId);
      set('enabled', 'enabled', input.enabled);
      if (changed.length === 0) return mustGet(id);
      // A new cron / time zone, or (re-)enabling, schedules from now; disabling clears nextRunAt.
      if (changed.some((f) => f === 'cron' || f === 'timezone' || f === 'enabled')) {
        patch.nextRunAt = nextRunAfter({ ...cur, ...patch }, clock());
      }
      const row = mapUnique(patch.name ?? cur.name, () =>
        db
          .update(schedules)
          .set({ ...patch, updatedAt: now() })
          .where(eq(schedules.id, id))
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'schedule.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId);
      return mustGet(id);
    });
  }

  function deleteIn(id: string, actor?: Actor): Schedule {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      db.delete(schedules).where(eq(schedules.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'schedule.deleted',
        payload: { name: cur.name },
      });
      emit(cur.projectId);
      return cur;
    });
  }

  /** The previous run's task when it is still open (live and not done), for the new task's `blockedBy`. */
  const openPrevious = (taskId: string | null): string | null => {
    if (!taskId) return null;
    const t = db.select({ status: tasks.status, deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, taskId)).get();
    return t && !t.deletedAt && t.status !== 'done' ? taskId : null;
  };

  /**
   * Creates the run's task (inside `ctx.mutate`). `date` is the instant whose calendar day (in the schedule's zone)
   * goes into the title: the scheduled time for a due run, now for "run now". A due run moves `nextRunAt` to the
   * first occurrence after `at` (missed occurrences are not replayed); "run now" keeps it.
   */
  function runIn(cur: ScheduleRow, at: Date, date: Date, manual: boolean, actor?: Actor): ScheduleRunResult {
    const previous = openPrevious(cur.lastTaskId);
    const template = cur.templateId ? deps.templates.get(cur.templateId) : null;
    const task = deps.tasks.create(
      {
        projectId: cur.projectId,
        title: `${cur.title} ${zonedDate(date, cur.timezone)}`,
        ...(cur.description ? { description: cur.description } : {}),
        ...(template ? { template: template.name } : {}),
        ...(cur.milestoneId ? { milestoneId: cur.milestoneId } : {}),
        ...(previous ? { blockedBy: [previous] } : {}),
      },
      actor,
      { schedule: { id: cur.id, name: cur.name, run: manual ? 'manual' : 'auto' } },
    );
    db.update(schedules)
      .set({
        lastRunAt: at.toISOString(),
        lastTaskId: task.id,
        ...(manual ? {} : { nextRunAt: nextRunAfter(cur, at) }),
      })
      .where(eq(schedules.id, cur.id))
      .run();
    emit(cur.projectId);
    return { schedule: mustGet(cur.id), taskId: task.id };
  }

  /** Runs a mutation, then marks the acting agent as seen (after commit). */
  const withTouch = <T>(actor: Actor, fn: () => T): T => {
    const result = fn();
    touch(actor);
    return result;
  };

  return {
    /** Schedules of the project ordered by name; NotFoundError for an unknown project. */
    list,
    get,
    mustGet,

    /** ConflictError when the name is taken (case-insensitively); an unknown template / milestone is a NotFoundError. */
    create: (projectId: string, input: CreateScheduleInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /**
     * Diffs the fields; a no-op writes no activity and emits nothing. A changed cron / time zone or `enabled`
     * recomputes `nextRunAt` from now (null while disabled). Rename conflict: ConflictError.
     */
    update: (id: string, input: UpdateScheduleInput, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /**
     * MCP `set_schedule`: updates the given fields of the schedule with this name (omitted = keep), or creates it
     * (then `cron` and `title` are required: InvalidInputError). The stored name keeps its original case.
     */
    upsertByName(input: SetScheduleInput, actor?: Actor): { schedule: Schedule; created: boolean } {
      const { projectId, name, ...fields } = input;
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(projectId);
          const cur = getByName(projectId, name);
          if (cur) return { schedule: updateIn(cur.id, fields, actor), created: false };
          if (fields.cron === undefined || fields.title === undefined) {
            throw new InvalidInputError(`Schedule not found: ${name}; creating it needs cron and title`);
          }
          const schedule = createIn(
            projectId,
            {
              name,
              cron: fields.cron,
              title: fields.title,
              ...(fields.timezone !== undefined ? { timezone: fields.timezone } : {}),
              ...(fields.description != null ? { description: fields.description } : {}),
              ...(fields.template != null ? { template: fields.template } : {}),
              ...(fields.milestone != null ? { milestone: fields.milestone } : {}),
              ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
            },
            actor,
          );
          return { schedule, created: true };
        }),
      );
    },

    /** Hard delete; the tasks it created stay. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /** MCP `delete_schedule`: NotFoundError (listing the available names) for an unknown name. */
    deleteByName(projectId: string, name: string, actor?: Actor): Schedule {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(projectId);
          return deleteIn(mustGetByName(projectId, name).id, actor);
        }),
      );
    },

    /** "Run now": creates the task at once (also while disabled); `nextRunAt` is unchanged. */
    runNow(id: string, actor?: Actor): ScheduleRunResult {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          const at = clock();
          return runIn(mustGetRow(id), at, at, true, actor);
        }),
      );
    },

    /**
     * The scheduler job: runs every enabled schedule whose `nextRunAt` is at or before `at` (oldest first), each in
     * its own transaction, as the system (no agent). A failing schedule is reported in `failed` and retried on the
     * next call; the others still run.
     */
    runDue(at: Date = clock()): RunDueResult {
      const iso = at.toISOString();
      const due = db
        .select({ id: schedules.id, name: schedules.name })
        .from(schedules)
        .where(and(eq(schedules.enabled, true), lte(schedules.nextRunAt, iso)))
        .orderBy(asc(schedules.nextRunAt), asc(schedules.id))
        .all();
      const result: RunDueResult = { created: [], failed: [] };
      for (const { id, name } of due) {
        try {
          const run = ctx.mutate(() => {
            // Re-read in the write transaction: another process may have run, disabled or deleted it meanwhile.
            const cur = getRow(id);
            if (!cur || !cur.enabled || cur.nextRunAt === null || cur.nextRunAt > iso) return null;
            return runIn(cur, at, latestRunUpTo(cur, at), false);
          });
          if (run) result.created.push(run);
        } catch (error) {
          result.failed.push({ scheduleId: id, name, error });
        }
      }
      return result;
    },
  };
}
