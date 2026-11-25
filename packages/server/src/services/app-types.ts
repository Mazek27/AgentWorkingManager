import {
  type AppType,
  type AppTypeWithCount,
  type CreateAppTypeInput,
  MAX_APP_TYPES_PER_PROJECT,
  type SetAppTypeInput,
  type UpdateAppTypeInput,
} from '@awm/shared';
import { and, asc, count, eq, isNotNull } from 'drizzle-orm';
import { appTypes, milestones, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { firstUnusedColor } from './labels.js';
import type { ProjectsService } from './projects.js';
import { liveTask } from './task-queries.js';

export type AppTypesService = ReturnType<typeof createAppTypesService>;

const UPDATABLE = ['name', 'color'] as const;

/** A UNIQUE violation (e.g. another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`App type name already exists: ${name}`);
    }
    throw err;
  }
}

/**
 * Named, coloured per-project app types (CONTRACT "App types"); a task or a milestone carries at most one
 * (`tasks.app_type_id`, `milestones.app_type_id`), a task's effective type is resolved on read (task-queries).
 * Names are unique per project, case-insensitively. Every mutation records `app_type.*` activity (taskId null) and
 * emits `app_type.changed` after commit; a change to a type some task or milestone carries also emits
 * `task.changed {projectId}` (and `milestone.changed` when a delete detaches milestones) so cards re-render.
 */
export function createAppTypesService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  const get = (id: string): AppType | null => db.select().from(appTypes).where(eq(appTypes.id, id)).get() ?? null;

  const mustGet = (id: string): AppType => {
    const t = get(id);
    if (!t) throw new NotFoundError('App type', id);
    return t;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getByName = (projectId: string, name: string): AppType | null =>
    db
      .select()
      .from(appTypes)
      .where(and(eq(appTypes.projectId, projectId), eq(appTypes.name, name.trim())))
      .get() ?? null;

  const listPlain = (projectId: string): AppType[] =>
    db
      .select()
      .from(appTypes)
      .where(eq(appTypes.projectId, projectId))
      .orderBy(asc(appTypes.name), asc(appTypes.id))
      .all();

  /** Live tasks (archived included) / milestones carrying each type directly, by type id. */
  const countsOf = (projectId: string) => {
    const taskRows = db
      .select({ id: tasks.appTypeId, n: count() })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), liveTask, isNotNull(tasks.appTypeId)))
      .groupBy(tasks.appTypeId)
      .all();
    const msRows = db
      .select({ id: milestones.appTypeId, n: count() })
      .from(milestones)
      .where(and(eq(milestones.projectId, projectId), isNotNull(milestones.appTypeId)))
      .groupBy(milestones.appTypeId)
      .all();
    return {
      tasks: new Map(taskRows.map((r) => [r.id!, r.n])),
      milestones: new Map(msRows.map((r) => [r.id!, r.n])),
    };
  };

  const usage = (id: string) => ({
    tasks: db
      .select({ n: count() })
      .from(tasks)
      .where(and(eq(tasks.appTypeId, id), liveTask))
      .get()!.n,
    milestones: db.select({ n: count() }).from(milestones).where(eq(milestones.appTypeId, id)).get()!.n,
  });

  const list = (projectId: string): AppTypeWithCount[] => {
    deps.projects.mustGet(projectId);
    const counts = countsOf(projectId);
    return listPlain(projectId).map((t) => ({
      ...t,
      taskCount: counts.tasks.get(t.id) ?? 0,
      milestoneCount: counts.milestones.get(t.id) ?? 0,
    }));
  };

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): AppType => {
    const t = getByName(projectId, name);
    if (t) return t;
    const names = listPlain(projectId).map((x) => x.name);
    const err = new NotFoundError('App type', name);
    err.message = `App type not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  /** The type with this id in the project: NotFoundError when unknown, ConflictError for another project's type. */
  const mustGetIn = (projectId: string, id: string): AppType => {
    const t = mustGet(id);
    if (t.projectId !== projectId) throw new ConflictError(`App type ${t.name} belongs to another project`);
    return t;
  };

  const emit = (projectId: string) => ctx.emit({ type: 'app_type.changed', projectId });

  function createIn(projectId: string, input: CreateAppTypeInput, actor?: Actor): AppType {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getByName(projectId, input.name)) throw new ConflictError(`App type name already exists: ${input.name}`);
      const existing = listPlain(projectId);
      if (existing.length >= MAX_APP_TYPES_PER_PROJECT) {
        throw new ConflictError(`Too many app types in the project (max ${MAX_APP_TYPES_PER_PROJECT})`);
      }
      const ts = now();
      const row = mapUnique(input.name, () =>
        db
          .insert(appTypes)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            color: input.color ?? firstUnusedColor(existing.map((t) => t.color)),
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'app_type.created',
        payload: { name: row.name, color: row.color },
      });
      emit(projectId);
      return row;
    });
  }

  function updateIn(id: string, input: UpdateAppTypeInput, actor?: Actor): AppType {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<Pick<AppType, (typeof UPDATABLE)[number]>> = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`App type name already exists: ${input.name}`);
        patch.name = input.name;
      }
      if (input.color !== undefined && input.color !== cur.color) patch.color = input.color;
      const changed = UPDATABLE.filter((k) => k in patch);
      if (changed.length === 0) return cur;
      const row = mapUnique(patch.name ?? cur.name, () =>
        db
          .update(appTypes)
          .set({ ...patch, updatedAt: now() })
          .where(eq(appTypes.id, id))
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'app_type.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId);
      const used = usage(id);
      // Inherited types come from a typed epic or milestone, so "carried directly" covers every card showing it.
      if (used.tasks + used.milestones > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return row;
    });
  }

  function deleteIn(id: string, actor?: Actor): AppType {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const used = usage(id);
      // ON DELETE SET NULL clears tasks.app_type_id and milestones.app_type_id in the same statement.
      db.delete(appTypes).where(eq(appTypes.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'app_type.deleted',
        payload: { name: cur.name, appTypeId: id, detachedTasks: used.tasks, detachedMilestones: used.milestones },
      });
      emit(cur.projectId);
      if (used.milestones > 0) ctx.emit({ type: 'milestone.changed', projectId: cur.projectId });
      if (used.tasks + used.milestones > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return cur;
    });
  }

  /** Runs a mutation, then marks the acting agent as seen (after commit). */
  const withTouch = <T>(actor: Actor, fn: () => T): T => {
    const result = fn();
    if (actor?.agentId) deps.agents.touch(actor.agentId);
    return result;
  };

  return {
    /** App types of the project ordered by name, with direct task / milestone counts; NotFoundError for an unknown project. */
    list,
    get,
    mustGet,
    getByName,
    mustGetByName,
    mustGetIn,

    /** Names of the project's app types, sorted (register_agent `appTypes`). */
    namesOf: (projectId: string): string[] => listPlain(projectId).map((t) => t.name),

    /**
     * ConflictError when the name is taken (case-insensitively) or the project already has MAX_APP_TYPES_PER_PROJECT
     * types. `color` omitted = the first palette colour no type of the project uses.
     */
    create: (projectId: string, input: CreateAppTypeInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /** Diffs name / colour; a no-op writes no activity and emits nothing. Rename conflict: ConflictError. */
    update: (id: string, input: UpdateAppTypeInput, actor?: Actor) =>
      withTouch(actor, () => updateIn(id, input, actor)),

    /** MCP `set_app_type`: recolours the type with this name (an omitted `color` keeps it), or creates it. */
    upsertByName(input: SetAppTypeInput, actor?: Actor): { appType: AppType; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getByName(input.projectId, input.name);
          if (cur) {
            return {
              appType: updateIn(cur.id, input.color !== undefined ? { color: input.color } : {}, actor),
              created: false,
            };
          }
          const appType = createIn(
            input.projectId,
            { name: input.name, ...(input.color !== undefined ? { color: input.color } : {}) },
            actor,
          );
          return { appType, created: true };
        }),
      );
    },

    /** Hard delete; its tasks and milestones stay and lose the type. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /** MCP `delete_app_type`: NotFoundError (listing the available names) for an unknown name. */
    deleteByName(projectId: string, name: string, actor?: Actor): AppType {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(projectId);
          return deleteIn(mustGetByName(projectId, name).id, actor);
        }),
      );
    },

    /**
     * The app type id an input asks for: `appType` (name, wins; null clears) else `appTypeId` (null clears);
     * undefined when neither is given. Unknown name / id -> NotFoundError, another project's id -> ConflictError.
     */
    resolveRef(
      projectId: string,
      input: { appType?: string | null; appTypeId?: string | null },
    ): string | null | undefined {
      if (input.appType !== undefined)
        return input.appType === null ? null : mustGetByName(projectId, input.appType).id;
      if (input.appTypeId !== undefined)
        return input.appTypeId === null ? null : mustGetIn(projectId, input.appTypeId).id;
      return undefined;
    },
  };
}
