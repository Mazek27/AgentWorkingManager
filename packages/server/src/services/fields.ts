import {
  type CreateFieldInput,
  type CustomField,
  type CustomFieldWithCount,
  type DefineFieldInput,
  type FieldFilterClause,
  type FieldOption,
  type FieldValue,
  isChoiceFieldType,
  MAX_FIELD_OPTIONS,
  MAX_FIELDS_PER_PROJECT,
  type UpdateFieldInput,
} from '@awm/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { customFields, taskFieldValues, tasks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { firstUnusedColor } from './labels.js';
import type { ProjectsService } from './projects.js';
import { fieldClauseMatch } from './task-fields.js';
import { liveTask } from './task-queries.js';

export type FieldsService = ReturnType<typeof createFieldsService>;

type FieldRow = typeof customFields.$inferSelect;

/** A UNIQUE violation (e.g. another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`Field name already exists: ${name}`);
    }
    throw err;
  }
}

const toField = (row: FieldRow): CustomField => ({ ...row, options: row.options ?? [] }) as CustomField;

/**
 * Typed per-project custom field definitions (CONTRACT "Custom fields"): definitions only, task values live in
 * `task_field_values`. Names are unique per project, case-insensitively; the type is immutable. Every mutation
 * records `field.*` activity (taskId null) and emits `field.changed` after commit; a change visible on tasks with a
 * value (rename, options, archive / unarchive, onCard / inList, delete) also emits `task.changed {projectId}`.
 */
export function createFieldsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const getRow = (id: string): FieldRow | null =>
    db.select().from(customFields).where(eq(customFields.id, id)).get() ?? null;

  const get = (id: string): CustomField | null => {
    const r = getRow(id);
    return r ? toField(r) : null;
  };

  const mustGet = (id: string): CustomField => {
    const f = get(id);
    if (!f) throw new NotFoundError('Field', id);
    return f;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getByName = (projectId: string, name: string): CustomField | null => {
    const r =
      db
        .select()
        .from(customFields)
        .where(and(eq(customFields.projectId, projectId), eq(customFields.name, name.trim())))
        .get() ?? null;
    return r ? toField(r) : null;
  };

  const listPlain = (projectId: string, includeArchived = true): CustomField[] =>
    db
      .select()
      .from(customFields)
      .where(eq(customFields.projectId, projectId))
      .orderBy(asc(customFields.position), asc(customFields.id))
      .all()
      .filter((r) => includeArchived || r.archivedAt === null)
      .map(toField);

  /** NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetByName = (projectId: string, name: string): CustomField => {
    const f = getByName(projectId, name);
    if (f) return f;
    const names = listPlain(projectId, false).map((x) => x.name);
    const err = new NotFoundError('Field', name);
    err.message = `Field not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  /**
   * Resolves the MCP `list_tasks` `fields` filter (by field name, option names, any case; archived fields allowed)
   * to REST-style clauses. NotFoundError for an unknown field / option, InvalidInputError for an expression the
   * field's type does not take (CONTRACT "Custom fields").
   */
  const filterClausesByName = (
    projectId: string,
    byName: Record<string, string | number | boolean | string[]>,
  ): FieldFilterClause[] =>
    Object.entries(byName).map(([name, raw]) => {
      const field = mustGetByName(projectId, name);
      const bad = (why: string) => new InvalidInputError(`Field ${field.name} (${field.type}): ${why}`);
      let clause: FieldFilterClause;
      const word = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
      if (word === 'none' || word === 'any') clause = { fieldId: field.id, op: word };
      else if (isChoiceFieldType(field.type)) {
        const refs = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
        if (!refs || refs.length === 0) throw bad('expected an option name, a list of option names, "none" or "any"');
        const values = refs.map((ref) => {
          const opt = field.options.find((o) => o.name.toLowerCase() === ref.trim().toLowerCase());
          if (!opt) {
            const err = new NotFoundError('Option', ref);
            err.message = `Field ${field.name}: unknown option "${ref}" (options: ${field.options.map((o) => o.name).join(', ')})`;
            throw err;
          }
          return opt.id;
        });
        clause = { fieldId: field.id, op: 'in', values: [...new Set(values)] };
      } else if (field.type === 'boolean') {
        const b = typeof raw === 'boolean' ? raw : word === 'true' ? true : word === 'false' ? false : undefined;
        if (b === undefined) throw bad('expected true, false, "none" or "any"');
        clause = { fieldId: field.id, op: 'bool', bool: b };
      } else if (field.type === 'number' || field.type === 'date') {
        if (typeof raw === 'number') clause = { fieldId: field.id, op: 'range', min: String(raw), max: String(raw) };
        else if (typeof raw === 'string' && raw.includes('..')) {
          const [min = '', max = ''] = raw.split('..').map((x) => x.trim());
          if ((min === '' && max === '') || max.includes('..'))
            throw bad('a range needs a lower or an upper bound ("min..max")');
          clause = { fieldId: field.id, op: 'range', ...(min === '' ? {} : { min }), ...(max === '' ? {} : { max }) };
        } else if (typeof raw === 'string' && field.type === 'date' && raw.trim() !== '') {
          clause = { fieldId: field.id, op: 'range', min: raw.trim(), max: raw.trim() };
        } else
          throw bad(
            `expected ${field.type === 'number' ? 'a number or "min..max"' : '"YYYY-MM-DD" or "min..max"'}, "none" or "any"`,
          );
      } else throw bad('only "none" or "any" are supported');
      fieldClauseMatch(clause, field); // type / bound validation (throws InvalidInputError)
      return clause;
    });

  /** Live (not archived) fields of the project in position order. */
  const liveOf = (projectId: string): CustomField[] => listPlain(projectId, false);

  /** Live tasks (deleted excluded) with a value per field, and per option id for choice types. */
  const countsOf = (projectId: string, fields: CustomField[]) => {
    const rows = db
      .select({
        fieldId: taskFieldValues.fieldId,
        valueText: taskFieldValues.valueText,
        valueJson: taskFieldValues.valueJson,
      })
      .from(taskFieldValues)
      .innerJoin(tasks, eq(tasks.id, taskFieldValues.taskId))
      .innerJoin(customFields, eq(customFields.id, taskFieldValues.fieldId))
      .where(and(eq(customFields.projectId, projectId), liveTask))
      .all();
    const types = new Map(fields.map((f) => [f.id, f.type]));
    const taskCount = new Map<string, number>();
    const optionCounts = new Map<string, Record<string, number>>();
    for (const r of rows) {
      taskCount.set(r.fieldId, (taskCount.get(r.fieldId) ?? 0) + 1);
      const type = types.get(r.fieldId);
      const ids =
        type === 'choice' ? (r.valueText ? [r.valueText] : []) : type === 'multi_choice' ? (r.valueJson ?? []) : [];
      if (ids.length === 0) continue;
      const oc = optionCounts.get(r.fieldId) ?? {};
      for (const id of ids) oc[id] = (oc[id] ?? 0) + 1;
      optionCounts.set(r.fieldId, oc);
    }
    return { taskCount, optionCounts };
  };

  const liveValueCount = (fieldId: string): number =>
    db
      .select({ n: sql<number>`count(*)` })
      .from(taskFieldValues)
      .innerJoin(tasks, eq(tasks.id, taskFieldValues.taskId))
      .where(and(eq(taskFieldValues.fieldId, fieldId), liveTask))
      .get()!.n;

  const list = (projectId: string, opts: { includeArchived?: boolean } = {}): CustomFieldWithCount[] => {
    deps.projects.mustGet(projectId);
    const all = listPlain(projectId, opts.includeArchived === true);
    const { taskCount, optionCounts } = countsOf(projectId, all);
    return all.map(
      (f) =>
        ({
          ...f,
          taskCount: taskCount.get(f.id) ?? 0,
          optionCounts: optionCounts.get(f.id) ?? {},
        }) as CustomFieldWithCount,
    );
  };

  const emit = (projectId: string) => ctx.emit({ type: 'field.changed', projectId });

  /** Rewrites positions to 1..n in `ordered` order, touching only rows that change. */
  const renumber = (ordered: { id: string; position: number }[], ts: string) => {
    ordered.forEach((f, i) => {
      if (f.position !== i + 1) {
        db.update(customFields)
          .set({ position: i + 1, updatedAt: ts })
          .where(eq(customFields.id, f.id))
          .run();
      }
    });
  };

  function createIn(projectId: string, input: CreateFieldInput, actor?: Actor): CustomField {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getByName(projectId, input.name)) throw new ConflictError(`Field name already exists: ${input.name}`);
      const existing = listPlain(projectId);
      if (existing.length >= MAX_FIELDS_PER_PROJECT) {
        throw new ConflictError(`Too many fields in the project (max ${MAX_FIELDS_PER_PROJECT})`);
      }
      const options: FieldOption[] = [];
      if (isChoiceFieldType(input.type)) {
        for (const o of input.options ?? []) {
          options.push({ id: newId(), name: o.name, color: o.color ?? firstUnusedColor(options.map((x) => x.color)) });
        }
      }
      const ts = now();
      const row = mapUnique(input.name, () =>
        db
          .insert(customFields)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            type: input.type,
            options,
            onCard: input.onCard ?? false,
            inList: input.inList ?? false,
            filterable: input.filterable ?? false,
            required: input.required ?? false,
            position: existing.reduce((m, f) => Math.max(m, f.position), 0) + 1,
            archivedAt: null,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get(),
      );
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'field.created',
        payload: { fieldId: row.id, name: row.name, type: row.type },
      });
      emit(projectId);
      return toField(row);
    });
  }

  /**
   * Drops removed option ids from the field's values. Returns how many live tasks lost a value / an option and, for
   * time travel, the replaced stored value of every task that did (deleted tasks included), by task id.
   */
  function detachOptions(field: CustomField, removed: string[]): { live: number; before: Record<string, FieldValue> } {
    const before: Record<string, FieldValue> = {};
    if (removed.length === 0) return { live: 0, before };
    const gone = new Set(removed);
    const live = new Set(
      db
        .select({ id: taskFieldValues.taskId })
        .from(taskFieldValues)
        .innerJoin(tasks, eq(tasks.id, taskFieldValues.taskId))
        .where(and(eq(taskFieldValues.fieldId, field.id), liveTask))
        .all()
        .map((r) => r.id),
    );
    const affected = new Set<string>();
    const rows = db.select().from(taskFieldValues).where(eq(taskFieldValues.fieldId, field.id)).all();
    const ts = now();
    for (const r of rows) {
      const where = and(eq(taskFieldValues.taskId, r.taskId), eq(taskFieldValues.fieldId, field.id));
      if (field.type === 'choice') {
        if (r.valueText !== null && gone.has(r.valueText)) {
          db.delete(taskFieldValues).where(where).run();
          affected.add(r.taskId);
          before[r.taskId] = r.valueText;
        }
      } else {
        const cur = r.valueJson ?? [];
        const next = cur.filter((id) => !gone.has(id));
        if (next.length === cur.length) continue;
        affected.add(r.taskId);
        before[r.taskId] = cur;
        if (next.length === 0) db.delete(taskFieldValues).where(where).run();
        else db.update(taskFieldValues).set({ valueJson: next, updatedAt: ts }).where(where).run();
      }
    }
    return { live: [...affected].filter((id) => live.has(id)).length, before };
  }

  function updateIn(id: string, input: UpdateFieldInput, actor?: Actor): CustomField {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<typeof customFields.$inferInsert> = {};
      const changed: string[] = [];
      let removedNames: string[] = [];
      let removedIds: string[] = [];

      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`Field name already exists: ${input.name}`);
        patch.name = input.name;
        changed.push('name');
      }

      if (input.options !== undefined) {
        if (!isChoiceFieldType(cur.type))
          throw new ConflictError(`Field ${cur.name} is ${cur.type}; it has no options`);
        const byId = new Map(cur.options.map((o) => [o.id, o]));
        const built: FieldOption[] = [];
        for (const o of input.options) {
          if (o.id !== undefined) {
            const old = byId.get(o.id);
            if (!old) throw new NotFoundError('Option', o.id);
            built.push({ id: old.id, name: o.name, color: o.color ?? old.color });
          } else {
            built.push({ id: newId(), name: o.name, color: o.color ?? firstUnusedColor(built.map((x) => x.color)) });
          }
        }
        const keep = new Set(built.map((o) => o.id));
        const removed = cur.options.filter((o) => !keep.has(o.id));
        const same =
          built.length === cur.options.length &&
          built.every((o, i) => {
            const c = cur.options[i]!;
            return c.id === o.id && c.name === o.name && c.color === o.color;
          });
        if (!same) {
          patch.options = built;
          removedNames = removed.map((o) => o.name);
          removedIds = removed.map((o) => o.id);
          changed.push('options');
        }
      }

      for (const k of ['onCard', 'inList', 'filterable', 'required'] as const) {
        if (input[k] !== undefined && input[k] !== cur[k]) {
          patch[k] = input[k];
          changed.push(k);
        }
      }

      let archivedNow: boolean | undefined;
      if (input.archived !== undefined && input.archived !== (cur.archivedAt !== null)) {
        patch.archivedAt = input.archived ? now() : null;
        archivedNow = input.archived;
        changed.push('archived');
      }

      let reorder: CustomField[] | undefined;
      if (input.position !== undefined) {
        const others = listPlain(cur.projectId).filter((f) => f.id !== cur.id);
        const idx = Math.min(input.position - 1, others.length);
        const ordered = [...others.slice(0, idx), cur, ...others.slice(idx)];
        if (ordered.some((f, i) => f.position !== i + 1)) {
          reorder = ordered;
          changed.push('position');
        }
      }

      if (changed.length === 0) return cur;

      const ts = now();
      const detached = detachOptions(cur, removedIds);
      const detachedTasks = detached.live;
      const hadValues = liveValueCount(id) > 0 || detachedTasks > 0;

      const sets = Object.keys(patch).length > 0 ? patch : null;
      if (sets) {
        mapUnique(patch.name ?? cur.name, () =>
          db
            .update(customFields)
            .set({ ...sets, updatedAt: ts })
            .where(eq(customFields.id, id))
            .run(),
        );
      }
      if (reorder) renumber(reorder, ts);
      const row = toField(getRow(id)!);

      const payload: Record<string, unknown> = { fieldId: id, name: row.name, changed };
      if (archivedNow !== undefined) payload.archived = archivedNow;
      if (removedNames.length > 0) payload.removedOptions = removedNames;
      if (detachedTasks > 0) payload.detachedTasks = detachedTasks;
      // Undo data (CONTRACT "Time travel"): the replaced stored value of every task that lost a value / an option.
      if (Object.keys(detached.before).length > 0) payload.before = { values: detached.before };
      deps.activity.record({ projectId: cur.projectId, agentId: actor?.agentId, type: 'field.updated', payload });
      emit(cur.projectId);
      const visible = changed.some((c) => ['name', 'options', 'archived', 'onCard', 'inList'].includes(c));
      if (visible && hadValues) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
      return row;
    });
  }

  function deleteIn(id: string, actor?: Actor): CustomField {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      if (cur.archivedAt === null) throw new ConflictError('Archive the field first');
      const valueCount = db
        .select({ n: sql<number>`count(*)` })
        .from(taskFieldValues)
        .where(eq(taskFieldValues.fieldId, id))
        .get()!.n;
      // ON DELETE CASCADE removes the task_field_values rows in the same statement.
      db.delete(customFields).where(eq(customFields.id, id)).run();
      renumber(listPlain(cur.projectId), now());
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'field.deleted',
        payload: { fieldId: cur.id, name: cur.name, type: cur.type, valueCount },
      });
      emit(cur.projectId);
      if (valueCount > 0) ctx.emit({ type: 'task.changed', projectId: cur.projectId });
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
    /** Fields of the project in position order with live task / option counts; archived ones only with `includeArchived`. */
    list,
    get,
    mustGet,
    getByName,
    /** NotFoundError listing the available names for an unknown name. */
    mustGetByName,
    /** MCP list_tasks `fields` filter: names -> clauses (see the function). */
    filterClausesByName,
    /** Live (not archived) fields of the project in position order. */
    liveOf,
    /** Every field of the project (archived included) in position order, without counts (no project check). */
    allOf: (projectId: string): CustomField[] => listPlain(projectId, true),

    /**
     * ConflictError when the name is taken (case-insensitively) or the project has MAX_FIELDS_PER_PROJECT fields
     * (archived count). New options get ids and the first unused palette colour; position = last + 1.
     */
    create: (projectId: string, input: CreateFieldInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /**
     * Diffs name, flags, archived, position (renumbers 1..n) and options (id = keep / rename / recolour, no id = add,
     * missing = remove and clear from values). A no-op writes nothing and emits nothing.
     */
    update: (id: string, input: UpdateFieldInput, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /** Hard delete of an archived field (ConflictError `Archive the field first` otherwise); values cascade. */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    /**
     * MCP `define_field`: upserts by name. New needs `type` (and options for choice types); an existing field keeps
     * its type (a different one is a ConflictError) and `options` names are only added.
     */
    defineByName(input: DefineFieldInput, actor?: Actor): { field: CustomField; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getByName(input.projectId, input.name);
          if (!cur) {
            if (!input.type) throw new ConflictError(`type is required to define the new field ${input.name}`);
            const names = input.options ?? [];
            if (isChoiceFieldType(input.type) ? names.length === 0 : names.length > 0) {
              throw new ConflictError(
                isChoiceFieldType(input.type)
                  ? `Field ${input.name} is ${input.type}; give at least one option`
                  : `Field ${input.name} is ${input.type}; it has no options`,
              );
            }
            const created = createIn(
              input.projectId,
              {
                name: input.name,
                type: input.type,
                options: names.map((name) => ({ name })),
                ...(input.onCard !== undefined ? { onCard: input.onCard } : {}),
                ...(input.inList !== undefined ? { inList: input.inList } : {}),
                ...(input.filterable !== undefined ? { filterable: input.filterable } : {}),
                ...(input.required !== undefined ? { required: input.required } : {}),
              } as CreateFieldInput,
              actor,
            );
            const field = input.archived ? updateIn(created.id, { archived: true }, actor) : created;
            return { field, created: true };
          }
          if (input.type && input.type !== cur.type) {
            throw new ConflictError(`Field ${cur.name} is ${cur.type}; the type cannot change`);
          }
          const patch: UpdateFieldInput = {};
          for (const k of ['onCard', 'inList', 'filterable', 'required', 'archived'] as const) {
            if (input[k] !== undefined) patch[k] = input[k];
          }
          if (input.options?.length) {
            if (!isChoiceFieldType(cur.type))
              throw new ConflictError(`Field ${cur.name} is ${cur.type}; it has no options`);
            const have = new Set(cur.options.map((o) => o.name.toLowerCase()));
            const add = input.options.filter((n) => !have.has(n.toLowerCase()));
            if (add.length > 0) {
              if (cur.options.length + add.length > MAX_FIELD_OPTIONS) {
                throw new ConflictError(`Too many options on ${cur.name} (max ${MAX_FIELD_OPTIONS})`);
              }
              patch.options = [
                ...cur.options.map((o) => ({ id: o.id, name: o.name })),
                ...add.map((name) => ({ name })),
              ];
            }
          }
          return { field: updateIn(cur.id, patch, actor), created: false };
        }),
      );
    },
  };
}
