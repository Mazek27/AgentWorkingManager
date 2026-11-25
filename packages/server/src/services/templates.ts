import type {
  CreateTemplateInput,
  SetTemplateInput,
  TaskTemplate,
  TemplateParam,
  TemplateStep,
  TemplateStepSpec,
  UpdateTemplateInput,
} from '@awm/shared';
import { CRITERION_TEXT_MAX, templateStepOf } from '@awm/shared';
import { and, asc, eq } from 'drizzle-orm';
import { appTypes, labels, taskTemplates } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { AppTypesService } from './app-types.js';
import type { Actor, ServiceContext } from './context.js';
import type { LabelsService } from './labels.js';
import type { ProjectsService } from './projects.js';

export type TemplatesService = ReturnType<typeof createTemplatesService>;

/** Max length of a subtask title (`SubtaskTitle`). */
const SUBTASK_TITLE_MAX = 300;
/** Prefix of the subtasks made from a template's verification checklist. */
export const VERIFY_PREFIX = 'Verify: ';

/** `{{name}}` with optional inner whitespace (`{{ name }}`); the name grammar of `TemplateParam.name`. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

/** One line per parameter: `version (required) - Release version`, `branch (default "main")`. */
const describeParams = (params: TemplateParam[]): string =>
  params.length === 0
    ? 'none'
    : params
        .map((p) => {
          const flag = p.required ? ' (required)' : p.default != null ? ` (default ${JSON.stringify(p.default)})` : '';
          return `${p.name}${flag}${p.description ? ` - ${p.description}` : ''}`;
        })
        .join('; ');

/** What `applyTemplateParams` produces: the template's texts with every known `{{name}}` substituted. */
export interface AppliedTemplate {
  steps: TemplateStep[];
  taskDescription: string | null;
  criteria: string[];
  /** Subtask titles `Verify: <text>` for the verification checklist, in order. */
  verifySteps: string[];
}

/**
 * Resolves the template's parameter values (`values[name]`, else the param's default; a value that is empty after
 * trim counts as missing) and substitutes `{{name}}` / `{{ name }}` in the step titles, taskDescription, criteria and
 * verification texts. Placeholders naming no parameter stay as written; keys of `values` that name no parameter are
 * ignored. A parameter without a value has no substitution (its placeholder stays) unless it is required: a required
 * one without value or default -> InvalidInputError listing the template's parameters. A substituted step title (or
 * `Verify: <text>`) over 300 chars or criterion over 500 -> InvalidInputError. Pure (no DB).
 */
export function applyTemplateParams(
  template: Pick<TaskTemplate, 'name' | 'steps' | 'taskDescription' | 'criteria' | 'params' | 'verification'>,
  values: Record<string, string> = {},
): AppliedTemplate {
  const params = template.params ?? [];
  const resolved = new Map<string, string>();
  const missing: string[] = [];
  for (const p of params) {
    const given = values[p.name];
    const value = given !== undefined && given.trim() !== '' ? given : p.default;
    if (value != null) resolved.set(p.name, value);
    else if (p.required) missing.push(p.name);
  }
  if (missing.length > 0) {
    throw new InvalidInputError(
      `Template "${template.name}" is missing required parameter(s): ${missing.join(', ')}. Parameters: ${describeParams(params)}`,
    );
  }
  const sub = (text: string): string =>
    resolved.size === 0 ? text : text.replace(PLACEHOLDER, (m, name: string) => resolved.get(name) ?? m);
  const tooLong = (what: string, text: string, max: number): never => {
    throw new InvalidInputError(
      `Template "${template.name}": ${what} is ${text.length} chars after parameter substitution (max ${max}): ${text.slice(0, 80)}...`,
    );
  };
  const steps = template.steps.map((s) => {
    const title = sub(s.title);
    if (title.length > SUBTASK_TITLE_MAX) tooLong('a step title', title, SUBTASK_TITLE_MAX);
    return { ...s, title };
  });
  const criteria = template.criteria.map((c) => {
    const text = sub(c);
    if (text.length > CRITERION_TEXT_MAX) tooLong('an acceptance criterion', text, CRITERION_TEXT_MAX);
    return text;
  });
  const verifySteps = (template.verification ?? []).map((v) => {
    const title = `${VERIFY_PREFIX}${sub(v)}`;
    if (title.length > SUBTASK_TITLE_MAX) tooLong('a verification step', title, SUBTASK_TITLE_MAX);
    return title;
  });
  return {
    steps,
    taskDescription: template.taskDescription === null ? null : sub(template.taskDescription),
    criteria,
    verifySteps,
  };
}

const UPDATABLE = [
  'name',
  'description',
  'subtasks',
  'labels',
  'taskDescription',
  'criteria',
  'params',
  'verification',
  'priority',
  'estimate',
  'appType',
] as const;

const sameSteps = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i]);
const sameStep = (a: TemplateStep, b: TemplateStep) =>
  a.title === b.title && a.estimate === b.estimate && a.model === b.model;
const sameRichSteps = (a: TemplateStep[], b: TemplateStep[]) =>
  a.length === b.length && a.every((s, i) => sameStep(s, b[i]!));
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** A task_templates row: label ids internally (rename-safe), names on the wire. */
type TemplateRow = typeof taskTemplates.$inferSelect;

/** The steps of a row: `steps` is the only step storage since migration 0070 (NOT NULL; defensive against bad JSON). */
const rowSteps = (row: Pick<TemplateRow, 'steps'>): TemplateStep[] =>
  Array.isArray(row.steps) ? row.steps.map(templateStepOf) : [];

/** The `steps` column value for input steps. */
const stepColumns = (specs: TemplateStepSpec[]): { steps: TemplateStep[] } => ({ steps: specs.map(templateStepOf) });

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
 * Template labels are stored as label ids (a rename never breaks a template) and exposed as names; ids of labels
 * deleted since are left out.
 */
export function createTemplatesService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    projects: ProjectsService;
    labels: LabelsService;
    appTypes: AppTypesService;
  },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  /** Label names of the project by id. */
  const labelNamesById = (projectId: string): Map<string, string> =>
    new Map(
      db
        .select({ id: labels.id, name: labels.name })
        .from(labels)
        .where(eq(labels.projectId, projectId))
        .all()
        .map((l) => [l.id, l.name]),
    );

  /** The row's label ids that still exist. */
  const liveLabelIds = (row: TemplateRow, names = labelNamesById(row.projectId)): string[] =>
    row.labelIds.filter((id) => names.has(id));

  const toTemplate = (row: TemplateRow, names = labelNamesById(row.projectId)): TaskTemplate => {
    const { labelIds: _ids, steps: _steps, params: _params, verification: _verification, appTypeId, ...rest } = row;
    const steps = rowSteps(row);
    // `subtasks` (the titles) is derived from the steps, kept on the wire for older clients.
    return {
      ...rest,
      subtasks: steps.map((s) => s.title),
      steps,
      params: Array.isArray(row.params) ? row.params : [],
      verification: Array.isArray(row.verification) ? row.verification : [],
      appType: appTypeId
        ? (db.select({ name: appTypes.name }).from(appTypes).where(eq(appTypes.id, appTypeId)).get()?.name ?? null)
        : null,
      labels: liveLabelIds(row, names)
        .map((id) => names.get(id)!)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0)),
    };
  };

  const getRow = (id: string): TemplateRow | null =>
    db.select().from(taskTemplates).where(eq(taskTemplates.id, id)).get() ?? null;

  const mustGetRow = (id: string): TemplateRow => {
    const t = getRow(id);
    if (!t) throw new NotFoundError('Template', id);
    return t;
  };

  /** Case-insensitive lookup (the column is COLLATE NOCASE). */
  const getRowByName = (projectId: string, name: string): TemplateRow | null =>
    db
      .select()
      .from(taskTemplates)
      .where(and(eq(taskTemplates.projectId, projectId), eq(taskTemplates.name, name.trim())))
      .get() ?? null;

  const list = (projectId: string): TaskTemplate[] => {
    deps.projects.mustGet(projectId);
    const names = labelNamesById(projectId);
    return db
      .select()
      .from(taskTemplates)
      .where(eq(taskTemplates.projectId, projectId))
      .orderBy(asc(taskTemplates.name))
      .all()
      .map((row) => toTemplate(row, names));
  };

  /** The template row by name; NotFoundError whose message lists the available names, so an agent can self-correct. */
  const mustGetRowByName = (projectId: string, name: string): TemplateRow => {
    const t = getRowByName(projectId, name);
    if (t) return t;
    const names = list(projectId).map((x) => x.name);
    const err = new NotFoundError('Template', name);
    err.message = `Template not found: ${name} (${names.length ? `available: ${names.join(', ')}` : 'none defined'})`;
    throw err;
  };

  /** Label ids for template label names (unknown name -> NotFoundError listing the available ones). */
  const labelIdsFor = (projectId: string, names: string[]): string[] =>
    deps.labels.resolveNames(projectId, names).map((l) => l.id);

  const emit = (projectId: string) => ctx.emit({ type: 'template.changed', projectId });

  function createIn(projectId: string, input: CreateTemplateInput, actor?: Actor): TaskTemplate {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (getRowByName(projectId, input.name)) throw new ConflictError(`Template name already exists: ${input.name}`);
      const labelIds = labelIdsFor(projectId, input.labels ?? []);
      const ts = now();
      const row = mapUnique(input.name, () =>
        db
          .insert(taskTemplates)
          .values({
            id: newId(),
            projectId,
            name: input.name,
            description: input.description ?? null,
            ...stepColumns(input.subtasks),
            labelIds,
            taskDescription: input.taskDescription ?? null,
            criteria: input.criteria ?? [],
            params: input.params ?? [],
            verification: input.verification ?? [],
            priority: input.priority ?? null,
            estimate: input.estimate ?? null,
            appTypeId: input.appType ? deps.appTypes.mustGetByName(projectId, input.appType).id : null,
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
        payload: { name: row.name, stepCount: rowSteps(row).length },
      });
      emit(projectId);
      return toTemplate(row);
    });
  }

  function updateIn(id: string, input: UpdateTemplateInput, actor?: Actor): TaskTemplate {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      const patch: Partial<
        Pick<
          TemplateRow,
          | 'name'
          | 'description'
          | 'steps'
          | 'labelIds'
          | 'taskDescription'
          | 'criteria'
          | 'params'
          | 'verification'
          | 'priority'
          | 'estimate'
          | 'appTypeId'
        >
      > = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getRowByName(cur.projectId, input.name);
        if (other && other.id !== cur.id) throw new ConflictError(`Template name already exists: ${input.name}`);
        patch.name = input.name;
      }
      if (input.description !== undefined && input.description !== cur.description)
        patch.description = input.description;
      if (input.subtasks !== undefined) {
        // Compares title + estimate + model, so a model-only change counts ('subtasks' in `changed`).
        const next = stepColumns(input.subtasks);
        if (!sameRichSteps(next.steps, rowSteps(cur))) Object.assign(patch, next);
      }
      if (input.labels !== undefined) {
        const next = labelIdsFor(cur.projectId, input.labels);
        if (!sameSet(next, liveLabelIds(cur))) patch.labelIds = next;
      }
      if (input.taskDescription !== undefined && input.taskDescription !== cur.taskDescription) {
        patch.taskDescription = input.taskDescription;
      }
      if (input.criteria !== undefined && !sameSteps(input.criteria, cur.criteria)) patch.criteria = input.criteria;
      if (input.params !== undefined && JSON.stringify(input.params) !== JSON.stringify(cur.params))
        patch.params = input.params;
      if (input.verification !== undefined && !sameSteps(input.verification, cur.verification))
        patch.verification = input.verification;
      if (input.priority !== undefined && input.priority !== cur.priority) patch.priority = input.priority;
      if (input.estimate !== undefined && input.estimate !== cur.estimate) patch.estimate = input.estimate;
      if (input.appType !== undefined) {
        const next = input.appType === null ? null : deps.appTypes.mustGetByName(cur.projectId, input.appType).id;
        if (next !== cur.appTypeId) patch.appTypeId = next;
      }
      const changed = UPDATABLE.filter((k) =>
        k === 'labels'
          ? 'labelIds' in patch
          : k === 'subtasks'
            ? 'steps' in patch
            : k === 'appType'
              ? 'appTypeId' in patch
              : k in patch,
      );
      if (changed.length === 0) return toTemplate(cur);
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
      return toTemplate(row);
    });
  }

  function deleteIn(id: string, actor?: Actor): TaskTemplate {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      const out = toTemplate(cur);
      db.delete(taskTemplates).where(eq(taskTemplates.id, id)).run();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'template.deleted',
        payload: { name: cur.name },
      });
      emit(cur.projectId);
      return out;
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
    get: (id: string): TaskTemplate | null => {
      const row = getRow(id);
      return row ? toTemplate(row) : null;
    },
    mustGet: (id: string): TaskTemplate => toTemplate(mustGetRow(id)),
    getByName: (projectId: string, name: string): TaskTemplate | null => {
      const row = getRowByName(projectId, name);
      return row ? toTemplate(row) : null;
    },
    mustGetByName: (projectId: string, name: string): TaskTemplate => toTemplate(mustGetRowByName(projectId, name)),

    /**
     * For create-from-template: the template (NotFoundError listing the names), its label ids that still exist
     * (labels deleted since are skipped) and its app type id (null = none).
     */
    forTask(projectId: string, name: string): { template: TaskTemplate; labelIds: string[]; appTypeId: string | null } {
      const row = mustGetRowByName(projectId, name);
      const names = labelNamesById(projectId);
      return { template: toTemplate(row, names), labelIds: liveLabelIds(row, names), appTypeId: row.appTypeId };
    },

    /** ConflictError when the name is taken (case-insensitively) in the project; unknown label name -> NotFoundError. */
    create: (projectId: string, input: CreateTemplateInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /**
     * Diffs the fields (`labels` as a set; replaces, `[]` clears); a no-op writes no activity and emits nothing.
     * Rename conflict: ConflictError; unknown label name: NotFoundError.
     */
    update: (id: string, input: UpdateTemplateInput, actor?: Actor) =>
      withTouch(actor, () => updateIn(id, input, actor)),

    /**
     * MCP `set_template`: replaces the steps (and the description / labels unless omitted) of the template with
     * this name, or creates it. The stored name keeps its original case. Last writer wins.
     */
    upsertByName(input: SetTemplateInput, actor?: Actor): { template: TaskTemplate; created: boolean } {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          deps.projects.mustGet(input.projectId);
          const cur = getRowByName(input.projectId, input.name);
          const labelsPart = input.labels !== undefined ? { labels: input.labels } : {};
          const fieldsPart = {
            ...(input.taskDescription !== undefined ? { taskDescription: input.taskDescription } : {}),
            ...(input.criteria !== undefined ? { criteria: input.criteria } : {}),
            ...(input.params !== undefined ? { params: input.params } : {}),
            ...(input.verification !== undefined ? { verification: input.verification } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.estimate !== undefined ? { estimate: input.estimate } : {}),
            ...(input.appType !== undefined ? { appType: input.appType } : {}),
          };
          if (cur) {
            const template = updateIn(
              cur.id,
              {
                subtasks: input.subtasks,
                ...(input.description !== undefined ? { description: input.description } : {}),
                ...labelsPart,
                ...fieldsPart,
              },
              actor,
            );
            return { template, created: false };
          }
          const template = createIn(
            input.projectId,
            {
              name: input.name,
              subtasks: input.subtasks,
              ...(input.description != null ? { description: input.description } : {}),
              ...labelsPart,
              ...Object.fromEntries(Object.entries(fieldsPart).filter(([, v]) => v !== null)),
            },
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
          return deleteIn(mustGetRowByName(projectId, name).id, actor);
        }),
      );
    },
  };
}
