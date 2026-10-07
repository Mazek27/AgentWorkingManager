import { and, asc, eq } from 'drizzle-orm';
import type { CreateTemplateInput, SetTemplateInput, TaskTemplate, UpdateTemplateInput } from '@awm/shared';
import { taskTemplates } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';

export type TemplatesService = ReturnType<typeof createTemplatesService>;

const UPDATABLE = ['name', 'description', 'subtasks'] as const;

const sameSteps = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i]);

/** A UNIQUE violation (e.g. another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`Template name already exists: ${name}`);
    }
    throw err;
  }
}

/**
 * Named per-project subtask templates (CONTRACT "Task templates"). Names are unique per project,
 * case-insensitively (stored as first written). Every mutation records `template.*` activity (taskId null)
 * and emits `template.changed` after commit; tasks created from a template are never touched (snapshot).
 */
export function createTemplatesService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const get = (id: string): TaskTemplate | null =>
    db.select().from(taskTemplates).where(eq(taskTemplates.id, id)).get() ?? null;

  const mustGet = (id: string): TaskTemplate => {
    const t = get(id);
    if (!t) throw new NotFoundError('Template', id);
    return t;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getByName = (projectId: string, name: string): TaskTemplate | null =>
    db
      .select()
      .from(taskTemplates)
      .where(and(eq(taskTemplates.projectId, projectId), eq(taskTemplates.name, name.trim())))
      .get() ?? null;

  const list = (projectId: string): TaskTemplate[] => {
    deps.projects.mustGet(projectId);
    return db.select().from(taskTemplates).where(eq(taskTemplates.projectId, projectId)).orderBy(asc(taskTemplates.name)).all();
  };

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): TaskTemplate => {
    const t = getByName(projectId, name);
    if (t) return t;
    const names = list(projectId).map((x) => x.name);
    const err = new NotFoundError('Template', name);
    err.message = `Template not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  const emit = (projectId: string) => ctx.emit({ type: 'template.changed', projectId });

  function createIn(projectId: string, input: CreateTemplateInput, actor?: Actor): TaskTemplate {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getByName(projectId, input.name)) throw new ConflictError(`Template name already exists: ${input.name}`);
      const ts = now();
      const row = mapUnique(input.name, () =>
        db
          .insert(taskTemplates)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            description: input.description ?? null,
            subtasks: input.subtasks,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'template.created',
        payload: { name: row.name, stepCount: row.subtasks.length },
      });
      emit(projectId);
      return row;
    });
  }

  function updateIn(id: string, input: UpdateTemplateInput, actor?: Actor): TaskTemplate {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<Pick<TaskTemplate, (typeof UPDATABLE)[number]>> = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`Template name already exists: ${input.name}`);
        patch.name = input.name;
      }
      if (input.description !== undefined && input.description !== cur.description) patch.description = input.description;
      if (input.subtasks !== undefined && !sameSteps(input.subtasks, cur.subtasks)) patch.subtasks = input.subtasks;
      const changed = UPDATABLE.filter((k) => k in patch);
      if (changed.length === 0) return cur;
      const row = mapUnique(patch.name ?? cur.name, () =>
        db
          .update(taskTemplates)
          .set({ ...patch, updatedAt: now() })
          .where(eq(taskTemplates.id, id))
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'template.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId);
      return row;
    });
  }

  function deleteIn(id: string, actor?: Actor): TaskTemplate {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      db.delete(taskTemplates).where(eq(taskTemplates.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'template.deleted',
        payload: { name: cur.name },
      });
      emit(cur.projectId);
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
    /** Templates of the project ordered by name; NotFoundError for an unknown project. */
    list,
    get,
    mustGet,
    getByName,
    mustGetByName,

    /** ConflictError when the name is taken (case-insensitively) in the project. */
    create: (projectId: string, input: CreateTemplateInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /** Diffs the fields; a no-op writes no activity and emits nothing. Rename conflict: ConflictError. */
    update: (id: string, input: UpdateTemplateInput, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /**
     * MCP `set_template`: replaces the steps (and the description unless omitted) of the template with this
     * name, or creates it. The stored name keeps its original case. Last writer wins.
     */
    upsertByName(input: SetTemplateInput, actor?: Actor): { template: TaskTemplate; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getByName(input.projectId, input.name);
          if (cur) {
            const template = updateIn(
              cur.id,
              { subtasks: input.subtasks, ...(input.description !== undefined ? { description: input.description } : {}) },
              actor,
            );
            return { template, created: false };
          }
          const template = createIn(
            input.projectId,
            { name: input.name, subtasks: input.subtasks, ...(input.description != null ? { description: input.description } : {}) },
            actor,
          );
          return { template, created: true };
        }),
      );
    },

    /** Hard delete; tasks created from it are unchanged. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /** MCP `delete_template`: NotFoundError (listing the available names) for an unknown name. */
    deleteByName(projectId: string, name: string, actor?: Actor): TaskTemplate {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(projectId);
          return deleteIn(mustGetByName(projectId, name).id, actor);
        }),
      );
    },
  };
}
