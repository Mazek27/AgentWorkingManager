import {
  type CreateLabelInput,
  LABEL_COLORS,
  type Label,
  type LabelColor,
  type LabelWithCount,
  MAX_LABELS_PER_PROJECT,
  type SetLabelInput,
  type UpdateLabelInput,
} from '@awm/shared';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { labels, taskLabels, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { liveTask } from './task-queries.js';

export type LabelsService = ReturnType<typeof createLabelsService>;

const UPDATABLE = ['name', 'color'] as const;

/** A UNIQUE violation (e.g. another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`Label name already exists: ${name}`);
    }
    throw err;
  }
}

/** The first palette colour none of `used` has, else `gray`. */
export function firstUnusedColor(used: Iterable<LabelColor>): LabelColor {
  const taken = new Set(used);
  return LABEL_COLORS.find((c) => !taken.has(c)) ?? 'gray';
}

/**
 * Named, coloured per-project labels (CONTRACT "Labels"); a task carries any number of them (up to
 * MAX_LABELS_PER_TASK, `task_labels`). Names are unique per project, case-insensitively (stored as first written).
 * Every mutation records `label.*` activity (taskId null) and emits `label.changed` after commit; a rename / recolour
 * of a label tasks carry, and a delete that detaches tasks, also emit `task.changed {projectId}` so chips re-render.
 */
export function createLabelsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const get = (id: string): Label | null => db.select().from(labels).where(eq(labels.id, id)).get() ?? null;

  const mustGet = (id: string): Label => {
    const l = get(id);
    if (!l) throw new NotFoundError('Label', id);
    return l;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getByName = (projectId: string, name: string): Label | null =>
    db
      .select()
      .from(labels)
      .where(and(eq(labels.projectId, projectId), eq(labels.name, name.trim())))
      .get() ?? null;

  const listPlain = (projectId: string): Label[] =>
    db.select().from(labels).where(eq(labels.projectId, projectId)).orderBy(asc(labels.name), asc(labels.id)).all();

  /** Live tasks (archived included, deleted excluded) carrying each label of the project. */
  const countsOf = (projectId: string): Map<string, number> => {
    const rows = db
      .select({ labelId: taskLabels.labelId, n: count() })
      .from(taskLabels)
      .innerJoin(tasks, eq(tasks.id, taskLabels.taskId))
      .where(and(eq(tasks.projectId, projectId), liveTask))
      .groupBy(taskLabels.labelId)
      .all();
    return new Map(rows.map((r) => [r.labelId, r.n]));
  };

  /** Live tasks carrying the label. */
  const liveTaskCount = (labelId: string): number =>
    db
      .select({ n: count() })
      .from(taskLabels)
      .innerJoin(tasks, eq(tasks.id, taskLabels.taskId))
      .where(and(eq(taskLabels.labelId, labelId), liveTask))
      .get()!.n;

  const list = (projectId: string): LabelWithCount[] => {
    deps.projects.mustGet(projectId);
    const counts = countsOf(projectId);
    return listPlain(projectId).map((l) => ({ ...l, taskCount: counts.get(l.id) ?? 0 }));
  };

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): Label => {
    const l = getByName(projectId, name);
    if (l) return l;
    const names = listPlain(projectId).map((x) => x.name);
    const err = new NotFoundError('Label', name);
    err.message = `Label not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  const emit = (projectId: string) => ctx.emit({ type: 'label.changed', projectId });

  function createIn(projectId: string, input: CreateLabelInput, actor?: Actor): Label {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getByName(projectId, input.name)) throw new ConflictError(`Label name already exists: ${input.name}`);
      const existing = listPlain(projectId);
      if (existing.length >= MAX_LABELS_PER_PROJECT) {
        throw new ConflictError(`Too many labels in the project (max ${MAX_LABELS_PER_PROJECT})`);
      }
      const ts = now();
      const row = mapUnique(input.name, () =>
        db
          .insert(labels)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            color: input.color ?? firstUnusedColor(existing.map((l) => l.color)),
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'label.created',
        payload: { name: row.name, color: row.color },
      });
      emit(projectId);
      return row;
    });
  }

  function updateIn(id: string, input: UpdateLabelInput, actor?: Actor): Label {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<Pick<Label, (typeof UPDATABLE)[number]>> = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`Label name already exists: ${input.name}`);
        patch.name = input.name;
      }
      if (input.color !== undefined && input.color !== cur.color) patch.color = input.color;
      const changed = UPDATABLE.filter((k) => k in patch);
      if (changed.length === 0) return cur;
      const row = mapUnique(patch.name ?? cur.name, () =>
        db
          .update(labels)
          .set({ ...patch, updatedAt: now() })
          .where(eq(labels.id, id))
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'label.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId);
      if (liveTaskCount(id) > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return row;
    });
  }

  function deleteIn(id: string, actor?: Actor): Label {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const detached = liveTaskCount(id);
      // Every task that loses the label (deleted ones too): time travel puts it back on them (like milestone.deleted).
      const taskIds = db
        .select({ id: taskLabels.taskId })
        .from(taskLabels)
        .where(eq(taskLabels.labelId, id))
        .all()
        .map((r) => r.id);
      // ON DELETE CASCADE removes the task_labels rows (live and deleted tasks) in the same statement.
      db.delete(labels).where(eq(labels.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'label.deleted',
        payload: { name: cur.name, detachedTasks: detached, labelId: id, taskIds },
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
    /** Labels of the project ordered by name (case-insensitively), with live task counts; NotFoundError for an unknown project. */
    list,
    get,
    mustGet,
    getByName,
    mustGetByName,

    /**
     * ConflictError when the name is taken (case-insensitively) in the project or the project already has
     * MAX_LABELS_PER_PROJECT labels. `color` omitted = the first palette colour no label of the project uses.
     */
    create: (projectId: string, input: CreateLabelInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /** Diffs name / colour; a no-op writes no activity and emits nothing. Rename conflict: ConflictError. */
    update: (id: string, input: UpdateLabelInput, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /** MCP `set_label`: recolours the label with this name (an omitted `color` keeps it), or creates it. */
    upsertByName(input: SetLabelInput, actor?: Actor): { label: Label; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getByName(input.projectId, input.name);
          if (cur) {
            return {
              label: updateIn(cur.id, input.color !== undefined ? { color: input.color } : {}, actor),
              created: false,
            };
          }
          const label = createIn(
            input.projectId,
            { name: input.name, ...(input.color !== undefined ? { color: input.color } : {}) },
            actor,
          );
          return { label, created: true };
        }),
      );
    },

    /** Hard delete; its tasks stay and lose the label. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /** MCP `delete_label`: NotFoundError (listing the available names) for an unknown name. */
    deleteByName(projectId: string, name: string, actor?: Actor): Label {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(projectId);
          return deleteIn(mustGetByName(projectId, name).id, actor);
        }),
      );
    },

    /**
     * The project's labels named `names` (case-insensitive), deduplicated, in input order. An unknown name is a
     * NotFoundError listing the available names.
     */
    resolveNames(projectId: string, names: string[]): Label[] {
      const out = new Map<string, Label>();
      for (const name of names) {
        const l = mustGetByName(projectId, name);
        out.set(l.id, l);
      }
      return [...out.values()];
    },

    /**
     * The labels with these ids, deduplicated, in input order. Unknown id -> NotFoundError; a label of another
     * project -> ConflictError.
     */
    resolveIds(projectId: string, ids: string[]): Label[] {
      const wanted = [...new Set(ids)];
      if (wanted.length === 0) return [];
      const found = new Map(
        db
          .select()
          .from(labels)
          .where(inArray(labels.id, wanted))
          .all()
          .map((l) => [l.id, l]),
      );
      return wanted.map((id) => {
        const l = found.get(id);
        if (!l) throw new NotFoundError('Label', id);
        if (l.projectId !== projectId) throw new ConflictError(`Label ${l.name} belongs to another project`);
        return l;
      });
    },
  };
}
