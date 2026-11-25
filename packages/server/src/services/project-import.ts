/**
 * Task import (CONTRACT "Export and import", plan 3.2 / 3.3): AWM JSON, CSV and Trello files into an existing project.
 *
 * Phase 1 (pure): the source parser turns the file into an `ImportDraft` (`project-import/draft.ts`), then `prepare`
 * applies the rules every source shares (caps, truncation, duplicate titles, refs, labels / milestones to create) and
 * collects row errors. Phase 2 (only without errors): ONE `ctx.mutate` creates the missing labels and milestones,
 * inserts the tasks through `tasks.createMany` (internal `extras`, review gate skipped) and records
 * `project.imported`. A dry run runs the same phase 2 and rolls it back (a sentinel thrown out of `ctx.mutate`, which
 * also drops the queued events), so the preview equals the result, service rules included.
 */

import dns from 'node:dns';
import { isIP } from 'node:net';
import {
  AppTypeName,
  COMMENT_BODY_MAX,
  CommitShaSchema,
  CRITERION_TEXT_MAX,
  type CreateFieldInput,
  type CreateTasksItem,
  DOCUMENT_MAX_BYTES,
  DocumentName,
  FIELD_TYPES,
  type FieldDef,
  FieldName,
  FieldOptionName,
  type FieldType,
  type FieldValue,
  formatFieldValue,
  IMPORT_MAX_TASKS,
  type ImportIssue,
  type ImportRequest,
  type ImportResult,
  isChoiceFieldType,
  type LabelColor,
  LINK_LIMITS,
  MAX_APP_TYPES_PER_PROJECT,
  MAX_CRITERIA_PER_TASK,
  MAX_DEPENDENCIES,
  MAX_FIELD_OPTIONS,
  MAX_FIELDS_PER_PROJECT,
  MAX_LABELS_PER_TASK,
  MAX_SPRINTS_PER_PROJECT,
  MilestoneDueDate,
  PrUrlSchema,
  parseFieldValue,
  type RemoteImportRequest,
  type RemoteImportResult,
  SprintDate,
  SprintName,
  type TaskRelationKind,
  utf8Bytes,
} from '@awm/shared';
import { and, eq, isNull } from 'drizzle-orm';
import {
  appTypes as appTypesTable,
  labels as labelsTable,
  milestones as milestonesTable,
  sprints as sprintsTable,
  tasks as tasksTable,
} from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError, UpstreamError } from '../errors.js';
import { blockedReason, type LookupAll, staticUrlProblem, targetOf, type WebhookPolicy } from '../webhooks/ssrf.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { AppTypesService } from './app-types.js';
import type { CommentsService } from './comments.js';
import type { Actor, ServiceContext } from './context.js';
import { splitList } from './csv.js';
import type { FieldsService } from './fields.js';
import { firstUnusedColor, type LabelsService } from './labels.js';
import type { MilestonesService } from './milestones.js';
import { parseAwmJson } from './project-import/awm-json.js';
import { parseCsvImport } from './project-import/csv-import.js';
import type { DraftFieldDef, DraftTask, ImportDraft } from './project-import/draft.js';
import { parseTrello } from './project-import/trello.js';
import { parseBool } from './project-import/value-maps.js';
import type { ProjectsService } from './projects.js';
import type { RelationsService } from './relations.js';
import type { SprintsService } from './sprints.js';
import type { ImportExtras, TasksService } from './tasks.js';

export type ProjectImportService = ReturnType<typeof createProjectImportService>;

/** Remote import (`runRemote`): transport and caps; every field injectable for tests. */
export interface RemoteImportConfig {
  fetch?: typeof fetch;
  /** Name resolution of the remote host (default `dns.lookup`). */
  resolve?: LookupAll;
  /** Hard deadline of each remote request (connect + body); default 30 s. */
  timeoutMs?: number;
  /** Max bytes of the pulled export (the import body cap, `AWM_IMPORT_MAX_BYTES`); 0 / absent = unlimited. */
  maxBytes?: number;
}
export const REMOTE_IMPORT_TIMEOUT_MS = 30_000;
/**
 * Outbound policy of a remote import: the other AWM is on the LAN by nature, so private / loopback targets are
 * allowed (also this server itself: a copy between two projects of one board); link-local / metadata addresses
 * stay blocked (`webhooks/ssrf.ts`).
 */
const REMOTE_POLICY: WebhookPolicy = { allowPrivate: true, selfPort: null };
/** Listed remote project names in the "not found" error. */
const REMOTE_NAMES_LISTED = 20;

/** Limits of one imported task (plan 3.2); over them the value is cut with a warning. */
export const IMPORT_LIMITS = {
  title: 300,
  description: 10_000,
  notes: 20_000,
  subtasks: 100,
  subtaskTitle: 300,
  noteEntry: 20_000,
  summaryText: 2_000,
  labelName: 40,
  milestoneName: 80,
  milestoneDescription: 2_000,
} as const;
/** Max warnings / errors listed in a result (`warningCount` / `errorCount` are the totals). */
export const IMPORT_ISSUES_LISTED = 100;
/** Tasks listed in `sample`. */
export const IMPORT_SAMPLE_SIZE = 20;
/** Task ids listed in `created.taskIds`. */
export const IMPORT_CREATED_IDS = 200;

/** Thrown out of `ctx.mutate` to roll a dry run back; carries the result. */
class DryRunRollback extends Error {
  constructor(readonly result: ImportResult) {
    super('dry run');
  }
}

/** A draft task after `prepare`: values within the limits, `blockedBy` as batch keys. */
interface PlannedTask {
  key: string;
  task: DraftTask;
  blockedByKeys: string[];
  /** Batch key of the parent task; null = none. */
  parentKey: string | null;
  /** Custom field values by field name, option NAMES (checked against the field's type / options). */
  fields: Record<string, FieldValue>;
  /** Canonical name of the sprint to plan it into (existing, or created by the import); null = backlog. */
  sprint: string | null;
  /** `mapAssignees`: the project agent (by name) to assign; null = unassigned. */
  agentId: string | null;
}

/** A sprint to create from the file (always `planned`). */
interface PlannedSprint {
  name: string;
  goal?: string;
  startDate?: string;
  endDate?: string;
}

/** A custom field definition to create from the file. */
interface PlannedField {
  input: CreateFieldInput;
  /** Archive it after the tasks are written (an archived field accepts no values). */
  archive: boolean;
}

/** A relation edge between two planned tasks, by batch key. */
interface PlannedRelation {
  from: string;
  to: string;
  kind: TaskRelationKind;
}

interface Plan {
  tasks: PlannedTask[];
  relations: PlannedRelation[];
  /** Label names to create (first-use order) with the colour to use. */
  labelsNew: { name: string; color?: LabelColor }[];
  labelsExisting: number;
  milestonesNew: { name: string; description?: string; dueDate?: string; appType?: string }[];
  /** App types to create (file order, then first use), before the milestones and tasks (CONTRACT "App types"). */
  appTypesNew: { name: string; color: LabelColor }[];
  milestonesExisting: number;
  /** Fields to create (file order), before the tasks. */
  fieldsNew: PlannedField[];
  /** Sprints to create (planned), before the tasks. */
  sprintsNew: PlannedSprint[];
  duplicateTitles: number;
  skipped: number;
  /** Tasks assigned to a project agent by name (`mapAssignees`). */
  assigneesMapped: number;
  warnings: ImportIssue[];
  errors: ImportIssue[];
}

/** `preserveTimestamps`: a file time as a stored ISO string, or null when it is not a date. */
const isoTime = (raw: string): string | null => {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

const quotedNames = (names: string[]): string => names.map((n) => `"${n}"`).join(', ');

const cut = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);

/**
 * Stored body of an imported comment: `**<author>, <YYYY-MM-DD>:**\n\n<body>` (UTC date). No author: `**<date>:**`;
 * no / invalid date: `**<author>:**`; neither: the body as is. Cut to COMMENT_BODY_MAX.
 */
export function importedCommentBody(c: { body: string; author: string | null; createdAt: string | null }): {
  body: string;
  cut: boolean;
} {
  const time = c.createdAt ? Date.parse(c.createdAt) : NaN;
  const date = Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
  const author = c.author?.trim() || null;
  const label = [author, date].filter((x): x is string => x !== null).join(', ');
  const full = label === '' ? c.body : `**${label}:**\n\n${c.body}`;
  return { body: cut(full, COMMENT_BODY_MAX), cut: full.length > COMMENT_BODY_MAX };
}
const lower = (s: string) => s.trim().toLowerCase();
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function createProjectImportService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    comments: CommentsService;
    fields: FieldsService;
    labels: LabelsService;
    appTypes: AppTypesService;
    milestones: MilestonesService;
    projects: ProjectsService;
    sprints: SprintsService;
    relations: RelationsService;
    tasks: TasksService;
  },
  remote: RemoteImportConfig = {},
) {
  const { db } = ctx;

  /** Phase 1a: the source's parser. Preview extras (CSV columns, status values) go into the result as they are. */
  const parse = (
    req: ImportRequest,
  ): { draft: ImportDraft; extras: Pick<ImportResult, 'detected' | 'columns' | 'statusValues'> } => {
    const options = req.options ?? {};
    switch (req.source) {
      case 'awm-json':
        return { draft: parseAwmJson(req.content, options), extras: {} };
      case 'csv': {
        const { columns, detected, statusValues, ...draft } = parseCsvImport(req.content, options);
        return { draft, extras: { columns, detected, statusValues } };
      }
      case 'trello': {
        const { statusValues, ...draft } = parseTrello(req.content, options);
        return { draft, extras: { statusValues } };
      }
    }
  };

  /** Phase 1b: the rules every source shares (pure apart from reading the project's titles, labels, milestones). */
  const prepare = (project: { id: string; reviewRequired: boolean }, draft: ImportDraft, req: ImportRequest): Plan => {
    const options = req.options ?? {};
    if (draft.tasks.length > IMPORT_MAX_TASKS) throw new InvalidInputError(`Too many rows (max ${IMPORT_MAX_TASKS})`);
    const warnings = [...draft.warnings];
    const errors = [...draft.errors];
    const warnAt = (row: number, message: string) => warnings.push({ row, message });

    const ignored = Object.entries(draft.ignoredFields);
    if (ignored.length > 0) {
      warnings.unshift({
        message: `Ignored fields: ${ignored.map(([name, n]) => `${name} (${plural(n, 'task')})`).join(', ')}`,
      });
    }

    const existingTitles = new Set(
      db
        .select({ title: tasksTable.title })
        .from(tasksTable)
        .where(and(eq(tasksTable.projectId, project.id), isNull(tasksTable.deletedAt)))
        .all()
        .map((r) => lower(r.title)),
    );
    let duplicateTitles = 0;
    let skipped = draft.skipped;
    let reviewMapped = 0;
    let archivedIgnored = 0;
    const skippedRefs = new Set<string>();
    const kept: DraftTask[] = [];

    for (const src of draft.tasks) {
      const t: DraftTask = { ...src, original: { ...src.original } };
      t.title = t.title.trim();
      if (t.title === '') {
        skipped++;
        warnAt(t.row, 'Empty title, row skipped');
        if (t.ref !== null) skippedRefs.add(t.ref);
        continue;
      }
      if (t.title.length > IMPORT_LIMITS.title) {
        t.title = cut(t.title, IMPORT_LIMITS.title);
        warnAt(t.row, `Title cut to ${IMPORT_LIMITS.title} characters`);
      }
      if (existingTitles.has(lower(t.title))) {
        duplicateTitles++;
        if (options.skipDuplicateTitles) {
          skipped++;
          if (t.ref !== null) skippedRefs.add(t.ref);
          continue;
        }
      }
      if (t.description !== null && t.description.length > IMPORT_LIMITS.description) {
        t.description = cut(t.description, IMPORT_LIMITS.description);
        warnAt(t.row, `Description cut to ${IMPORT_LIMITS.description} characters`);
      }
      if (t.notes !== null && t.notes.length > IMPORT_LIMITS.notes) {
        t.notes = cut(t.notes, IMPORT_LIMITS.notes);
        warnAt(t.row, `Notes cut to ${IMPORT_LIMITS.notes} characters`);
      }
      if (t.status === 'in_review' && !project.reviewRequired) {
        t.status = 'done';
        reviewMapped++;
      }
      if (t.archived && t.status !== 'done') {
        t.archived = false;
        archivedIgnored++;
      }
      t.labels = cleanLabels(t, warnAt);
      if (t.milestone !== null) {
        t.milestone = t.milestone.trim() === '' ? null : cut(t.milestone.trim(), IMPORT_LIMITS.milestoneName);
      }
      cleanSubtasks(t, warnAt);
      cleanCriteria(t, warnAt);
      cleanLinks(t, warnAt);
      cleanDocuments(t, warnAt);
      if (t.summary !== null) {
        const changed = cut(t.summary.changed.trim(), IMPORT_LIMITS.summaryText);
        t.summary =
          changed === '' ? null : { changed, remaining: cut(t.summary.remaining.trim(), IMPORT_LIMITS.summaryText) };
      }
      if (options.preserveTimestamps) cleanTimestamps(t, warnAt);
      kept.push(t);
    }
    if (reviewMapped > 0) {
      warnings.push({
        message: `${plural(reviewMapped, 'task')} in_review imported as done (the project has no review gate)`,
      });
    }
    if (archivedIgnored > 0) {
      warnings.push({
        message: `${plural(archivedIgnored, 'task')} marked archived but not done: imported unarchived`,
      });
    }

    // Refs -> batch keys; blockedBy checked against the refs of the file.
    const keyOfRef = new Map<string, string>();
    const planned: PlannedTask[] = kept.map((task, i) => {
      const key = `t${i + 1}`;
      if (task.ref !== null) {
        if (keyOfRef.has(task.ref) || skippedRefs.has(task.ref))
          errors.push({ row: task.row, message: `Duplicate ref "${task.ref}"` });
        else keyOfRef.set(task.ref, key);
      }
      return { key, task, blockedByKeys: [], parentKey: null, fields: {}, sprint: null, agentId: null };
    });
    const assigneesMapped = options.mapAssignees ? mapAssignees(project.id, planned, warnings) : 0;
    for (const p of planned) {
      const keys: string[] = [];
      for (const ref of new Set(p.task.blockedBy.map((r) => r.trim()).filter(Boolean))) {
        if (ref === p.task.ref) {
          warnAt(p.task.row, 'A task cannot depend on itself: dropped');
          continue;
        }
        if (skippedRefs.has(ref)) {
          warnAt(p.task.row, `Blocked by "${ref}", which is skipped: dropped`);
          continue;
        }
        const key = keyOfRef.get(ref);
        if (key === undefined) {
          errors.push({ row: p.task.row, message: `Unknown blocked_by ref "${ref}"` });
          continue;
        }
        keys.push(key);
      }
      if (keys.length > MAX_DEPENDENCIES)
        warnAt(p.task.row, `Blocked by more than ${MAX_DEPENDENCIES} tasks: only the first ${MAX_DEPENDENCIES} kept`);
      p.blockedByKeys = keys.slice(0, MAX_DEPENDENCIES);
    }

    // Parents: `parentRef` -> batch key; a ref the file does not hold (or that was skipped) is dropped with a warning.
    // Cycles and the depth limit are the service's rules (409 / error of the dry run).
    for (const p of planned) {
      const ref = p.task.parentRef?.trim();
      if (!ref) continue;
      if (ref === p.task.ref) {
        warnAt(p.task.row, 'A task cannot be its own parent: dropped');
      } else if (skippedRefs.has(ref)) {
        warnAt(p.task.row, `Parent "${ref}" is skipped: dropped`);
      } else {
        const key = keyOfRef.get(ref);
        if (key === undefined) warnAt(p.task.row, `Unknown parent ref "${ref}": dropped`);
        else p.parentKey = key;
      }
    }

    // Relations (awm-json): edges to unknown / skipped refs, self edges, repeated pairs and a second original are dropped.
    const relations: PlannedRelation[] = [];
    const pairs = new Set<string>();
    const hasOriginal = new Set<string>();
    let relationsDropped = 0;
    for (const r of draft.relations) {
      const from = keyOfRef.get(r.from.trim());
      const to = keyOfRef.get(r.to.trim());
      if (from === undefined || to === undefined || from === to) {
        relationsDropped++;
        continue;
      }
      const pair = from < to ? `${from}|${to}` : `${to}|${from}`;
      if (pairs.has(pair) || (r.kind === 'duplicates' && hasOriginal.has(from))) {
        relationsDropped++;
        continue;
      }
      pairs.add(pair);
      if (r.kind === 'duplicates') hasOriginal.add(from);
      relations.push({ from, to, kind: r.kind });
    }
    if (relationsDropped > 0) {
      warnings.push({
        message: `${plural(relationsDropped, 'relation')} dropped (unknown or skipped task, self or repeated pair, second original)`,
      });
    }

    // Labels: existing (case-insensitive) or new (draft colour, else the next unused palette colour).
    const existingLabels = db
      .select({ name: labelsTable.name, color: labelsTable.color })
      .from(labelsTable)
      .where(eq(labelsTable.projectId, project.id))
      .all();
    const existingLabelNames = new Set(existingLabels.map((l) => lower(l.name)));
    const draftColors = new Map(draft.labels.map((l) => [lower(l.name), l.color]));
    const usedLabels = new Map<string, string>();
    for (const p of planned)
      for (const name of p.task.labels) if (!usedLabels.has(lower(name))) usedLabels.set(lower(name), name);
    const labelsNew: Plan['labelsNew'] = [];
    let labelsExisting = 0;
    const dropLabels = new Set<string>();
    const palette = existingLabels.map((l) => l.color);
    for (const [key, name] of usedLabels) {
      if (existingLabelNames.has(key)) {
        labelsExisting++;
      } else if (options.createLabels === false) {
        dropLabels.add(key);
        warnings.push({ message: `Label "${name}" does not exist in the project: dropped (creating labels is off)` });
      } else {
        const color = draftColors.get(key) ?? firstUnusedColor(palette);
        palette.push(color);
        labelsNew.push({ name, color });
      }
    }
    if (dropLabels.size > 0)
      for (const p of planned) p.task.labels = p.task.labels.filter((n) => !dropLabels.has(lower(n)));

    // Milestones: same, with the file's description / due date for new ones.
    const existingMilestoneNames = new Set(
      db
        .select({ name: milestonesTable.name })
        .from(milestonesTable)
        .where(eq(milestonesTable.projectId, project.id))
        .all()
        .map((m) => lower(m.name)),
    );
    const draftMilestones = new Map(draft.milestones.map((m) => [lower(m.name), m]));
    const usedMilestones = new Map<string, string>();
    for (const p of planned)
      if (p.task.milestone !== null && !usedMilestones.has(lower(p.task.milestone)))
        usedMilestones.set(lower(p.task.milestone), p.task.milestone);
    const milestonesNew: Plan['milestonesNew'] = [];
    let milestonesExisting = 0;
    const dropMilestones = new Set<string>();
    for (const [key, name] of usedMilestones) {
      if (existingMilestoneNames.has(key)) {
        milestonesExisting++;
      } else if (options.createMilestones === false) {
        dropMilestones.add(key);
        warnings.push({
          message: `Milestone "${name}" does not exist in the project: dropped (creating milestones is off)`,
        });
      } else {
        const m = draftMilestones.get(key);
        let dueDate = m?.dueDate ?? undefined;
        if (dueDate && !MilestoneDueDate.safeParse(dueDate).success) {
          warnings.push({ message: `Milestone "${name}": due date "${dueDate}" is not YYYY-MM-DD: dropped` });
          dueDate = undefined;
        }
        const description = m?.description ? cut(m.description, IMPORT_LIMITS.milestoneDescription) : undefined;
        milestonesNew.push({
          name,
          ...(description ? { description } : {}),
          ...(dueDate ? { dueDate } : {}),
          ...(m?.appType ? { appType: m.appType } : {}),
        });
      }
    }
    if (dropMilestones.size > 0) {
      for (const p of planned)
        if (p.task.milestone !== null && dropMilestones.has(lower(p.task.milestone))) p.task.milestone = null;
    }

    const fieldsNew = planFields(project.id, draft, planned, warnings);
    const sprintsNew = planSprints(project.id, draft, planned, warnings);
    const appTypesNew = planAppTypes(project.id, draft, planned, milestonesNew, warnings);

    return {
      tasks: planned,
      relations,
      labelsNew,
      labelsExisting,
      milestonesNew,
      milestonesExisting,
      fieldsNew,
      sprintsNew,
      appTypesNew,
      duplicateTitles,
      skipped,
      assigneesMapped,
      warnings,
      errors,
    };
  };

  /**
   * App types (CONTRACT "App types"): the file's `appTypes` and every name a task or a new milestone uses, matched
   * case-insensitively against the project's; missing ones are planned (file colour, else the next unused one). A name
   * that is not valid or over MAX_APP_TYPES_PER_PROJECT is dropped from its tasks / milestones with a warning.
   */
  const planAppTypes = (
    projectId: string,
    draft: ImportDraft,
    planned: PlannedTask[],
    milestonesNew: Plan['milestonesNew'],
    warnings: ImportIssue[],
  ): Plan['appTypesNew'] => {
    const wanted = new Map<string, string>();
    const want = (name: string | null | undefined) => {
      if (name && !wanted.has(lower(name))) wanted.set(lower(name), name.trim());
    };
    for (const t of draft.appTypes ?? []) want(t.name);
    for (const p of planned) want(p.task.appType);
    for (const m of milestonesNew) want(m.appType);
    if (wanted.size === 0) return [];
    const existing = db
      .select({ name: appTypesTable.name, color: appTypesTable.color })
      .from(appTypesTable)
      .where(eq(appTypesTable.projectId, projectId))
      .all();
    const known = new Set(existing.map((t) => lower(t.name)));
    const fileColors = new Map((draft.appTypes ?? []).map((t) => [lower(t.name), t.color]));
    const palette = existing.map((t) => t.color);
    const out: Plan['appTypesNew'] = [];
    const drop = new Set<string>();
    for (const [key, name] of wanted) {
      if (known.has(key)) continue;
      const ok = AppTypeName.safeParse(name).success && key !== 'none';
      if (!ok || existing.length + out.length >= MAX_APP_TYPES_PER_PROJECT) {
        drop.add(key);
        warnings.push({ message: `App type "${name}" cannot be created: dropped` });
        continue;
      }
      const color = fileColors.get(key) ?? firstUnusedColor(palette);
      palette.push(color);
      out.push({ name, color });
    }
    if (drop.size > 0) {
      for (const p of planned) if (p.task.appType && drop.has(lower(p.task.appType))) p.task.appType = null;
      for (const m of milestonesNew) if (m.appType && drop.has(lower(m.appType))) delete m.appType;
    }
    return out;
  };

  /**
   * Custom fields (CONTRACT "Export and import"): resolves the file's definitions against the project's (case-insensitive
   * name), plans the missing ones (30-field cap, archived fields count) and checks every task's raw values with
   * `parseFieldValue(field, raw, 'name')` into `PlannedTask.fields` (option names). A value that does not fit, a field
   * without a definition, a type mismatch, an archived field or a field over the cap is a warning and the value is
   * dropped (once per field for the field-level cases).
   */
  const planFields = (
    projectId: string,
    draft: ImportDraft,
    planned: PlannedTask[],
    warnings: ImportIssue[],
  ): PlannedField[] => {
    const usedNames = new Map<string, string>();
    for (const p of planned)
      for (const name of Object.keys(p.task.fields)) if (!usedNames.has(lower(name))) usedNames.set(lower(name), name);
    if (draft.fieldDefs.length === 0 && usedNames.size === 0) return [];

    const existing = new Map(deps.fields.allOf(projectId).map((f) => [lower(f.name), f]));
    let total = existing.size;
    /** Usable fields by lower-case name: the definition values are parsed against (options keyed by name). */
    const usable = new Map<string, FieldDef & { name: string }>();
    /** Lower-case names whose values are dropped (warned once). */
    const notUsable = new Set<string>();
    const fieldsNew: PlannedField[] = [];

    for (const def of draft.fieldDefs) {
      const key = lower(def.name);
      const name = def.name.trim();
      if (usable.has(key) || notUsable.has(key)) continue;
      const cur = existing.get(key);
      if (cur) {
        if (cur.type !== def.type)
          warnings.push({
            message: `Custom field "${cur.name}" is ${cur.type} in the project but ${def.type} in the file: values dropped`,
          });
        else if (cur.archivedAt !== null)
          warnings.push({ message: `Custom field "${cur.name}" is archived in the project: values dropped` });
        else usable.set(key, { type: cur.type, options: cur.options, name: cur.name });
        if (!usable.has(key)) notUsable.add(key);
        continue;
      }
      const newOne = newField(def, name, total, warnings);
      if (!newOne) {
        notUsable.add(key);
        continue;
      }
      total++;
      fieldsNew.push(newOne);
      usable.set(key, {
        type: def.type as FieldType,
        name: newOne.input.name,
        options: (newOne.input.options ?? []).map((o) => ({ id: o.name, name: o.name, color: o.color ?? 'gray' })),
      });
    }
    // Fields the tasks use without a definition in the file: an existing live field, else a warning.
    for (const [key, name] of usedNames) {
      if (usable.has(key) || notUsable.has(key)) continue;
      const cur = existing.get(key);
      if (!cur) warnings.push({ message: `Custom field "${name}" is not defined in the project: values dropped` });
      else if (cur.archivedAt !== null)
        warnings.push({ message: `Custom field "${cur.name}" is archived in the project: values dropped` });
      else {
        usable.set(key, { type: cur.type, options: cur.options, name: cur.name });
        continue;
      }
      notUsable.add(key);
    }

    for (const p of planned) {
      for (const [rawName, raw0] of Object.entries(p.task.fields)) {
        const field = usable.get(lower(rawName));
        if (!field) continue;
        const raw = typeValue(field.type, raw0, draft.fieldCells);
        const parsed =
          raw === INVALID
            ? ({ ok: false, error: `Field ${field.name} (${field.type}): expected true or false` } as const)
            : parseFieldValue(field, raw, 'name');
        if (!parsed.ok) {
          warnings.push({ row: p.task.row, message: `${parsed.error}: dropped` });
          continue;
        }
        if (parsed.value === null) continue;
        const shown = formatFieldValue(field, parsed.value);
        if (shown !== null) p.fields[field.name] = shown;
      }
    }
    return fieldsNew;
  };
  /**
   * Sprints (CONTRACT "Export and import"): a task's `sprint` is matched by name (case-insensitive) against the
   * project's sprints, then the file's `sprints`. Missing ones are planned for creation as `planned` (the file's goal /
   * dates kept; a sprint the file had `active` / `completed` is still created planned, one warning). A sprint that is
   * completed in the project is read-only: its tasks go to the backlog (one counted warning). A name without a sprint
   * anywhere (CSV) is created planned with default dates (one warning). An invalid name, the 200-sprint cap or bad
   * dates drop the sprint (row warning per task) and the task goes to the backlog.
   */
  const planSprints = (
    projectId: string,
    draft: ImportDraft,
    planned: PlannedTask[],
    warnings: ImportIssue[],
  ): PlannedSprint[] => {
    const used = new Map<string, string>();
    for (const p of planned) {
      const name = p.task.sprint?.trim() ?? '';
      if (name !== '' && !used.has(lower(name))) used.set(lower(name), name);
    }
    if (used.size === 0 && draft.sprints.length === 0) return [];

    const existing = new Map(
      db
        .select()
        .from(sprintsTable)
        .where(eq(sprintsTable.projectId, projectId))
        .all()
        .map((x) => [lower(x.name), x]),
    );
    let total = existing.size;
    const inFile = new Map<string, ImportDraft['sprints'][number]>();
    for (const x of draft.sprints) if (!inFile.has(lower(x.name))) inFile.set(lower(x.name), x);

    /** Lower-case name -> canonical name to plan tasks into. */
    const usable = new Map<string, string>();
    /** Lower-case name -> why its tasks go to the backlog (row warning per task). */
    const unusable = new Map<string, string>();
    const completedNames = new Set<string>();
    const sprintsNew: PlannedSprint[] = [];
    const reopened: string[] = [];
    const defaulted: string[] = [];

    const plan = (key: string, name: string, def: ImportDraft['sprints'][number] | undefined): void => {
      const label = `Sprint "${name}"`;
      const nameOk = SprintName.safeParse(name);
      if (!nameOk.success) {
        unusable.set(key, `${label}: invalid name (1-80 characters, not none / active / backlog)`);
        return;
      }
      if (total >= MAX_SPRINTS_PER_PROJECT) {
        unusable.set(key, `Too many sprints in the project (max ${MAX_SPRINTS_PER_PROJECT}): "${name}" not created`);
        return;
      }
      const item: PlannedSprint = { name: nameOk.data };
      if (def) {
        const goal = def.goal?.trim() ?? '';
        if (goal !== '') item.goal = cut(goal, 2000);
        if (
          !SprintDate.safeParse(def.startDate).success ||
          !SprintDate.safeParse(def.endDate).success ||
          def.endDate < def.startDate
        ) {
          unusable.set(
            key,
            `${label}: dates "${def.startDate}" - "${def.endDate}" are not valid YYYY-MM-DD dates in order`,
          );
          return;
        }
        item.startDate = def.startDate;
        item.endDate = def.endDate;
        if (def.state !== 'planned') reopened.push(name);
      } else {
        defaulted.push(name);
      }
      total++;
      sprintsNew.push(item);
      usable.set(key, item.name);
    };

    // The file's own sprints first (file order), used by a task or not, then names only tasks mention.
    for (const x of draft.sprints) {
      const key = lower(x.name);
      const cur = existing.get(key);
      if (cur) {
        if (cur.state === 'completed') completedNames.add(key);
        else usable.set(key, cur.name);
        continue;
      }
      if (usable.has(key) || unusable.has(key)) continue;
      plan(key, x.name.trim(), x);
      // A file sprint nobody uses that cannot be created is one general warning.
      if (!used.has(key) && unusable.has(key)) warnings.push({ message: `${unusable.get(key)}: dropped` });
    }
    for (const [key, name] of used) {
      if (usable.has(key) || unusable.has(key) || completedNames.has(key)) continue;
      const cur = existing.get(key);
      if (cur) {
        if (cur.state === 'completed') completedNames.add(key);
        else usable.set(key, cur.name);
        continue;
      }
      plan(key, name, inFile.get(key));
    }

    const shownNames = (names: string[]): string => names.map((n) => `"${n}"`).join(', ');
    if (reopened.length > 0)
      warnings.push({
        message: `Sprint${reopened.length === 1 ? '' : 's'} ${shownNames(reopened)} ${reopened.length === 1 ? 'was' : 'were'} active or completed in the file: created as planned`,
      });
    if (defaulted.length > 0)
      warnings.push({
        message: `Sprint${defaulted.length === 1 ? '' : 's'} ${shownNames(defaulted)} not found in the project or the file: created as planned with default dates`,
      });

    let inCompleted = 0;
    for (const p of planned) {
      const raw = p.task.sprint?.trim() ?? '';
      if (raw === '') continue;
      const key = lower(raw);
      if (completedNames.has(key)) {
        inCompleted++;
        continue;
      }
      const name = usable.get(key);
      if (name !== undefined) p.sprint = name;
      else
        warnings.push({
          row: p.task.row,
          message: `${unusable.get(key) ?? `Sprint "${raw}" is not usable`}: imported into the backlog`,
        });
    }
    if (inCompleted > 0) {
      const names = [...completedNames].map((k) => existing.get(k)!.name);
      warnings.push({
        message: `${plural(inCompleted, 'task')} in the completed sprint${names.length === 1 ? '' : 's'} ${shownNames(names)} (read-only) imported into the backlog`,
      });
    }
    return sprintsNew;
  };

  /**
   * `mapAssignees`: an open task whose file `assignee` is the name of a live agent of the project (case-insensitive;
   * the most recently seen one wins) is assigned to it. Done tasks stay unassigned (the name stays in `imported`).
   * Returns the number of tasks assigned; unmatched names give one warning.
   */
  const mapAssignees = (projectId: string, planned: PlannedTask[], warnings: ImportIssue[]): number => {
    const byName = new Map<string, string>();
    for (const a of deps.agents.list(projectId)) if (!byName.has(lower(a.name))) byName.set(lower(a.name), a.id);
    const unmatched = new Map<string, string>();
    let mapped = 0;
    for (const p of planned) {
      const name = p.task.original.assignee?.trim();
      if (!name || p.task.status === 'done') continue;
      const id = byName.get(lower(name));
      if (id === undefined) {
        if (!unmatched.has(lower(name))) unmatched.set(lower(name), name);
        continue;
      }
      p.agentId = id;
      mapped++;
    }
    if (unmatched.size > 0) {
      warnings.push({
        message: `${plural(unmatched.size, 'assignee')} not found in the project: ${quotedNames([...unmatched.values()])} (tasks imported unassigned)`,
      });
    }
    return mapped;
  };

  /** Phase 2 body (inside `ctx.mutate`): labels, milestones, tasks, `project.imported`. */
  const write = (projectId: string, req: ImportRequest, plan: Plan, actor: Actor) => {
    for (const t of plan.appTypesNew) deps.appTypes.create(projectId, t, actor);
    const createdLabels = plan.labelsNew.map((l) =>
      deps.labels.create(projectId, { name: l.name, ...(l.color ? { color: l.color } : {}) }, actor),
    );
    const createdMilestones = plan.milestonesNew.map((m) => deps.milestones.create(projectId, m, actor));
    const createdSprints = plan.sprintsNew.map((x) => deps.sprints.create(projectId, x, actor));
    const createdFields = plan.fieldsNew.map((f) => ({
      field: deps.fields.create(projectId, f.input, actor),
      archive: f.archive,
    }));
    const items: CreateTasksItem[] = plan.tasks.map(({ key, task, blockedByKeys, parentKey, fields, sprint }) => ({
      key,
      title: task.title,
      ...(task.description !== null ? { description: task.description } : {}),
      status: task.status,
      priority: task.priority,
      ...(task.estimate !== null ? { estimate: task.estimate } : {}),
      ...(task.labels.length > 0 ? { labels: task.labels } : {}),
      ...(task.milestone !== null ? { milestone: task.milestone } : {}),
      ...(task.appType ? { appType: task.appType } : {}),
      ...(blockedByKeys.length > 0 ? { blockedBy: blockedByKeys } : {}),
      ...(parentKey !== null ? { parentId: parentKey } : {}),
      ...(task.dueDate !== null ? { dueDate: task.dueDate } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      ...(sprint !== null ? { sprint } : {}),
      ...(task.subtasks.length > 0
        ? {
            subtasks: task.subtasks.map((s) => ({
              title: s.title,
              ...(s.estimate !== null ? { estimate: s.estimate } : {}),
              ...(s.model !== null ? { model: s.model } : {}),
            })),
          }
        : {}),
    }));
    const preserve = req.options?.preserveTimestamps === true;
    const extras: ImportExtras[] = plan.tasks.map(({ task, agentId }) => ({
      archived: task.archived,
      ...(agentId !== null ? { agentId } : {}),
      ...(preserve && task.original.createdAt ? { createdAt: task.original.createdAt } : {}),
      ...(preserve && task.original.createdAt && task.original.completedAt && task.status === 'done'
        ? { completedAt: task.original.completedAt }
        : {}),
      notes: task.notes,
      summary: task.summary,
      subtasks: task.subtasks.map((s) => ({ status: s.status, notes: s.notes, files: s.files, commits: s.commits })),
      criteria: task.criteria,
      noteEntries: task.noteEntries,
      links: task.links,
      documents: task.documents,
      imported: {
        source: req.source,
        ...(task.original.createdAt ? { originalCreatedAt: task.original.createdAt } : {}),
        ...(task.original.completedAt ? { originalCompletedAt: task.original.completedAt } : {}),
        ...(task.original.externalRef ? { externalRef: task.original.externalRef } : {}),
        ...(task.original.assignee ? { assignee: task.original.assignee } : {}),
      },
    }));
    const created =
      items.length > 0
        ? deps.tasks.createMany({ projectId, tasks: items }, actor, { skipReviewGate: true, extras }).tasks
        : [];
    // Relations after the insert, inside the same mutate; never `close` (the file's statuses are kept as they are).
    const idOfKey = new Map(created.flatMap((t) => (t.key !== undefined ? [[t.key, t.id] as const] : [])));
    let commentCount = 0;
    plan.tasks.forEach(({ key, task }) => {
      if (task.comments.length > 0)
        commentCount += deps.comments.importMany(
          idOfKey.get(key)!,
          task.comments.map((c) => c.body),
          actor,
        );
    });
    for (const r of plan.relations)
      deps.relations.link(idOfKey.get(r.from)!, { kind: r.kind, targets: [idOfKey.get(r.to)!] }, actor);
    // Fields the file marks archived are archived only now: an archived field accepts no values.
    for (const f of createdFields) if (f.archive) deps.fields.update(f.field.id, { archived: true }, actor);
    const subtasks = plan.tasks.reduce((n, p) => n + p.task.subtasks.length, 0);
    const criteria = plan.tasks.reduce((n, p) => n + p.task.criteria.length, 0);
    const fileName = req.options?.fileName;
    deps.activity.record({
      projectId,
      agentId: actor?.agentId,
      type: 'project.imported',
      payload: {
        source: req.source,
        ...(fileName ? { fileName } : {}),
        tasks: created.length,
        subtasks,
        ...(criteria > 0 ? { criteria } : {}),
        labelsCreated: createdLabels.length,
        milestonesCreated: createdMilestones.length,
        ...(createdFields.length > 0 ? { fieldsCreated: createdFields.length } : {}),
        ...(createdSprints.length > 0 ? { sprintsCreated: createdSprints.length } : {}),
        ...(commentCount > 0 ? { comments: commentCount } : {}),
        skipped: plan.skipped,
        warnings: plan.warnings.length,
      },
    });
    return {
      labelsNew: createdLabels.map((l) => ({ name: l.name, color: l.color })),
      created: {
        tasks: created.length,
        subtasks,
        labels: createdLabels.length,
        milestones: createdMilestones.length,
        taskIds: created.slice(0, IMPORT_CREATED_IDS).map((t) => t.id),
      },
    };
  };

  const resultOf = (
    req: ImportRequest,
    draft: ImportDraft,
    plan: Plan,
    extras: Pick<ImportResult, 'detected' | 'columns' | 'statusValues'>,
    errors: ImportIssue[],
    labelsNew: ImportResult['counts']['labelsNew'],
  ): ImportResult => {
    const byStatus: Record<string, number> = {};
    for (const { task } of plan.tasks) byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
    return {
      source: req.source,
      dryRun: req.dryRun,
      ok: errors.length === 0,
      ...(extras.detected ? { detected: extras.detected } : {}),
      ...(extras.columns ? { columns: extras.columns } : {}),
      ...(extras.statusValues ? { statusValues: extras.statusValues } : {}),
      counts: {
        rows: draft.rows,
        tasks: plan.tasks.length,
        subtasks: plan.tasks.reduce((n, p) => n + p.task.subtasks.length, 0),
        byStatus,
        labelsNew,
        labelsExisting: plan.labelsExisting,
        milestonesNew: plan.milestonesNew.map((m) => m.name),
        milestonesExisting: plan.milestonesExisting,
        ...(plan.fieldsNew.length > 0 ? { fieldsNew: plan.fieldsNew.map((f) => f.input.name) } : {}),
        ...(plan.sprintsNew.length > 0 ? { sprintsNew: plan.sprintsNew.map((x) => x.name) } : {}),
        blockedByEdges: plan.tasks.reduce((n, p) => n + p.blockedByKeys.length, 0),
        parentLinks: plan.tasks.filter((p) => p.parentKey !== null).length,
        relationEdges: plan.relations.length,
        duplicateTitles: plan.duplicateTitles,
        skipped: plan.skipped,
        ...(plan.assigneesMapped > 0 ? { assigneesMapped: plan.assigneesMapped } : {}),
      },
      sample: plan.tasks.slice(0, IMPORT_SAMPLE_SIZE).map(({ task }) => ({
        title: task.title,
        status: task.status,
        priority: task.priority,
        labels: task.labels,
        milestone: task.milestone,
        subtasks: task.subtasks.length,
      })),
      warnings: plan.warnings.slice(0, IMPORT_ISSUES_LISTED),
      warningCount: plan.warnings.length,
      errors: errors.slice(0, IMPORT_ISSUES_LISTED),
      errorCount: errors.length,
    };
  };

  /**
   * Imports `req.content` into the project (CONTRACT "Export and import"). NotFoundError for an unknown project;
   * InvalidInputError for an unreadable file, more than IMPORT_MAX_TASKS tasks, or (`dryRun: false`) row errors
   * (`Import has N errors (first: ...)`, nothing written). A service rule broken while writing (label cap, cycle,
   * readiness) is a ConflictError on a real run and an error of the result (`ok: false`) on a dry run. A dry run
   * writes nothing and emits nothing; its result equals the real run's except `dryRun` and `created`.
   */
  const run = (projectId: string, req: ImportRequest, actor?: Actor): ImportResult => {
    const project = deps.projects.mustGet(projectId);
    const { draft, extras } = parse(req);
    const plan = prepare(project, draft, req);
    const predicted = plan.labelsNew.map((l) => ({ name: l.name, color: l.color ?? 'gray' }));
    if (plan.errors.length > 0) {
      if (!req.dryRun) {
        const first = plan.errors[0]!;
        throw new InvalidInputError(
          `Import has ${plural(plan.errors.length, 'error')} (first: ${first.row !== undefined ? `row ${first.row}: ` : ''}${first.message})`,
        );
      }
      return resultOf(req, draft, plan, extras, plan.errors, predicted);
    }
    try {
      return ctx.mutate(() => {
        const written = write(project.id, req, plan, actor);
        const result = resultOf(req, draft, plan, extras, [], written.labelsNew);
        if (req.dryRun) throw new DryRunRollback(result);
        return { ...result, created: written.created };
      });
    } catch (err) {
      if (err instanceof DryRunRollback) return err.result;
      if (
        req.dryRun &&
        (err instanceof ConflictError || err instanceof NotFoundError || err instanceof InvalidInputError)
      ) {
        return resultOf(req, draft, plan, extras, [{ message: err.message }], predicted);
      }
      throw err;
    }
  };

  return {
    run,

    /**
     * Remote import (CONTRACT "Export and import" -> "Remote import"): resolves the remote project by id or name
     * (`GET <url>/api/projects`), pulls its export (`GET .../export/tasks?format=json`) and runs `run` with it as
     * `awm-json`. Errors: 404 unknown local project; 400 a bad / blocked URL, an unknown or ambiguous remote
     * project, an export over the cap; 502 the remote is unreachable, rejects the token, redirects or does not
     * answer like an AWM. The token is only ever sent to the remote (never stored, logged or returned).
     */
    async runRemote(projectId: string, req: RemoteImportRequest, actor?: Actor): Promise<RemoteImportResult> {
      deps.projects.mustGet(projectId);
      const base = await remoteBase(req.url, remote.resolve);
      const get = remoteGetter(base, req.token, remote);
      const project = pickRemoteProject(parseRemoteProjects(await get('/api/projects'), base), req.project);
      const query = new URLSearchParams({
        format: 'json',
        scope: req.scope ?? 'all',
        includeArchived: String(req.includeArchived ?? true),
        documents: String(req.documents ?? true),
      });
      const content = await get(`/api/projects/${encodeURIComponent(project.id)}/export/tasks?${query}`);
      const fileName = cut(`${project.name} @ ${new URL(base).host}`, 300);
      const result = run(
        projectId,
        { source: 'awm-json', content, dryRun: req.dryRun, options: { ...req.options, fileName } },
        actor,
      );
      return { ...result, remote: { url: base, project, exportedAt: exportedAtOf(content) } };
    },
  };
}

/**
 * The base URL of a remote AWM: http(s) only, no credentials, query / hash / trailing slashes / a `/mcp` suffix
 * dropped; the host checked against `REMOTE_POLICY` (an IP literal statically, a name through `resolve`: every
 * address must pass; the request itself resolves again, which an admin-chosen LAN target makes acceptable).
 */
async function remoteBase(raw: string, resolve: LookupAll = dns.lookup as LookupAll): Promise<string> {
  const problem = staticUrlProblem(raw.trim(), REMOTE_POLICY);
  if (problem) throw new InvalidInputError(`Remote URL: ${problem}`);
  const u = new URL(raw.trim());
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '');
  const { host, port } = targetOf(u);
  const lowerHost = host.toLowerCase();
  if (!isIP(host) && lowerHost !== 'localhost' && !lowerHost.endsWith('.localhost')) {
    const addresses = await new Promise<dns.LookupAddress[]>((ok, fail) => {
      resolve(host, { all: true }, (err, list) => (err ? fail(err) : ok(list)));
    }).catch((err: NodeJS.ErrnoException) => {
      throw new UpstreamError(`Remote AWM unreachable: cannot resolve ${host} (${err.code ?? err.message})`);
    });
    if (addresses.length === 0) throw new UpstreamError(`Remote AWM unreachable: no address for ${host}`);
    for (const a of addresses) {
      const reason = blockedReason(a.address, port, REMOTE_POLICY);
      if (reason) throw new InvalidInputError(`Remote URL: ${reason} (resolved from ${host})`);
    }
  }
  return u.toString().replace(/\/+$/, '');
}

/** `GET <base><path>` as text with the bearer token, no redirects, a deadline and the size cap. */
function remoteGetter(
  base: string,
  token: string | undefined,
  cfg: RemoteImportConfig,
): (path: string) => Promise<string> {
  const doFetch = cfg.fetch ?? globalThis.fetch;
  const timeoutMs = cfg.timeoutMs ?? REMOTE_IMPORT_TIMEOUT_MS;
  const maxBytes = cfg.maxBytes ?? 0;
  return async (path) => {
    const shown = `${base}${path.replace(/\?.*$/, '')}`;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      const why =
        e.name === 'TimeoutError' ? `timeout after ${timeoutMs} ms` : (e.cause?.code ?? e.cause?.message ?? e.message);
      throw new UpstreamError(`Remote AWM unreachable: ${shown} (${why})`);
    }
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get('location');
      throw new UpstreamError(`Remote AWM redirected ${shown}${to ? ` to ${to}` : ''}: use the final URL`);
    }
    if (res.status === 401)
      throw new UpstreamError('Remote AWM rejected the token (401): pass its AWM_TOKEN as "token"');
    if (res.status === 404) throw new UpstreamError(`Remote AWM answered 404 for ${shown}: is ${base} an AWM board?`);
    if (!res.ok) throw new UpstreamError(`Remote AWM answered ${res.status} for ${shown}`);
    return readCapped(res, maxBytes, shown);
  };
}

/** The body as text; over `maxBytes` (> 0) the read stops with a 400 (the import cap also bounds a pulled file). */
async function readCapped(res: Response, maxBytes: number, shown: string): Promise<string> {
  const tooLarge = () =>
    new InvalidInputError(
      `Remote export ${shown} is larger than the import cap (${maxBytes} bytes; raise AWM_IMPORT_MAX_BYTES)`,
    );
  if (maxBytes <= 0 || !res.body) {
    const text = await res.text();
    if (maxBytes > 0 && utf8Bytes(text) > maxBytes) throw tooLarge();
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The remote's `GET /api/projects` answer as `{id, name}` rows; anything else = not an AWM. */
function parseRemoteProjects(text: string, base: string): { id: string; name: string }[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const isRow = (p: unknown): p is { id: string; name: string } =>
    typeof p === 'object' &&
    p !== null &&
    typeof (p as { id?: unknown }).id === 'string' &&
    typeof (p as { name?: unknown }).name === 'string';
  if (!Array.isArray(raw) || !raw.every(isRow))
    throw new UpstreamError(`Remote AWM did not answer with a project list: is ${base} an AWM board?`);
  return raw.map(({ id, name }) => ({ id, name }));
}

/** The remote project by id, else by name (case-insensitive); unknown or ambiguous = 400 listing the names. */
function pickRemoteProject(projects: { id: string; name: string }[], ref: string): { id: string; name: string } {
  const byId = projects.find((p) => p.id === ref);
  if (byId) return byId;
  const byName = projects.filter((p) => lower(p.name) === lower(ref));
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1)
    throw new InvalidInputError(
      `Remote project "${ref}" is ambiguous (${byName.length} projects with that name): pass its id`,
    );
  const names = projects.map((p) => p.name);
  const listed =
    names.slice(0, REMOTE_NAMES_LISTED).join(', ') +
    (names.length > REMOTE_NAMES_LISTED ? `, ... (${names.length} projects)` : '');
  throw new InvalidInputError(
    `Remote project not found: "${ref}"${names.length > 0 ? ` (available: ${listed})` : ' (the remote has no projects)'}`,
  );
}

/** `exportedAt` of a pulled envelope (null when absent or unreadable; `run` reports a bad file itself). */
function exportedAtOf(content: string): string | null {
  try {
    const raw = JSON.parse(content) as { exportedAt?: unknown } | null;
    return typeof raw?.exportedAt === 'string' ? raw.exportedAt : null;
  } catch {
    return null;
  }
}

/**
 * `preserveTimestamps`: normalises the file's `createdAt` / `completedAt` to ISO. A value that is not a date is dropped
 * with a warning (the import time is used); a completion before the creation, or without a creation, is dropped too.
 */
function cleanTimestamps(t: DraftTask, warnAt: (row: number, message: string) => void): void {
  const o = t.original;
  if (o.createdAt !== undefined) {
    const iso = isoTime(o.createdAt);
    if (iso === null) {
      warnAt(t.row, `created_at "${o.createdAt}" is not a date: import time used`);
      delete o.createdAt;
    } else {
      o.createdAt = iso;
    }
  }
  if (o.completedAt !== undefined) {
    const iso = isoTime(o.completedAt);
    if (iso === null) {
      warnAt(t.row, `completed_at "${o.completedAt}" is not a date: import time used`);
      delete o.completedAt;
    } else if (o.createdAt === undefined) {
      warnAt(t.row, 'completed_at without a created_at: import time used');
      delete o.completedAt;
    } else if (iso < o.createdAt) {
      warnAt(t.row, `completed_at "${o.completedAt}" is before created_at: import time used`);
      delete o.completedAt;
    } else {
      o.completedAt = iso;
    }
  }
}

/** Labels of a draft task: trimmed, deduplicated (case-insensitive), within the name and per-task limits. */
function cleanLabels(t: DraftTask, warnAt: (row: number, message: string) => void): string[] {
  const out = new Map<string, string>();
  for (const raw of t.labels) {
    let name = raw.trim();
    if (name === '') continue;
    if (name.toLowerCase() === 'none') {
      warnAt(t.row, 'The label name "none" is reserved: dropped');
      continue;
    }
    if (name.length > IMPORT_LIMITS.labelName) {
      name = cut(name, IMPORT_LIMITS.labelName).trim();
      warnAt(t.row, `Label name cut to ${IMPORT_LIMITS.labelName} characters: ${name}`);
    }
    if (!out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
  }
  const names = [...out.values()];
  if (names.length > MAX_LABELS_PER_TASK) {
    warnAt(t.row, `More than ${MAX_LABELS_PER_TASK} labels: only the first ${MAX_LABELS_PER_TASK} kept`);
    return names.slice(0, MAX_LABELS_PER_TASK);
  }
  return names;
}

/** Subtasks within the limits; note entries of dropped subtasks move to the task. */
function cleanSubtasks(t: DraftTask, warnAt: (row: number, message: string) => void): void {
  const indexMap = new Map<number, number>();
  const subs: DraftTask['subtasks'] = [];
  t.subtasks.forEach((s, i) => {
    const title = s.title.trim();
    if (title === '' || subs.length >= IMPORT_LIMITS.subtasks) return;
    indexMap.set(i, subs.length);
    subs.push({
      ...s,
      title: cut(title, IMPORT_LIMITS.subtaskTitle),
      notes: s.notes === null ? null : cut(s.notes, IMPORT_LIMITS.notes),
      files: s.files.filter((f) => f.trim() !== '').slice(0, LINK_LIMITS.filesPerEntity),
      commits: s.commits.filter((c) => CommitShaSchema.safeParse(c).success).slice(0, LINK_LIMITS.commitsPerEntity),
    });
  });
  if (t.subtasks.filter((s) => s.title.trim() !== '').length > IMPORT_LIMITS.subtasks) {
    warnAt(t.row, `More than ${IMPORT_LIMITS.subtasks} subtasks: only the first ${IMPORT_LIMITS.subtasks} kept`);
  }
  t.subtasks = subs;
  const nonEmpty = t.comments.filter((c) => c.body.trim() !== '');
  if (nonEmpty.length < t.comments.length)
    warnAt(t.row, `${plural(t.comments.length - nonEmpty.length, 'empty comment')} dropped`);
  t.comments = nonEmpty.map((c) => {
    const { body, cut: wasCut } = importedCommentBody(c);
    if (wasCut) warnAt(t.row, `Comment cut to ${COMMENT_BODY_MAX} characters`);
    return { ...c, body };
  });
  t.noteEntries = t.noteEntries
    .filter((e) => e.body.trim() !== '')
    .map((e) => {
      const subtaskIndex = e.subtaskIndex === undefined ? undefined : indexMap.get(e.subtaskIndex);
      return {
        body: cut(e.body, IMPORT_LIMITS.noteEntry),
        author: e.author,
        ...(subtaskIndex !== undefined ? { subtaskIndex } : {}),
      };
    });
}

/** Acceptance criteria within the limits: empty ones dropped, long ones cut, over the cap the rest is dropped (warnings). */
function cleanCriteria(t: DraftTask, warnAt: (row: number, message: string) => void): void {
  const out: DraftTask['criteria'] = [];
  let empty = 0;
  let cutN = 0;
  let over = 0;
  for (const c of t.criteria) {
    let text = c.text.trim();
    if (text === '') {
      empty++;
      continue;
    }
    if (out.length >= MAX_CRITERIA_PER_TASK) {
      over++;
      continue;
    }
    if (text.length > CRITERION_TEXT_MAX) {
      text = cut(text, CRITERION_TEXT_MAX).trim();
      cutN++;
    }
    out.push({ text, done: c.done });
  }
  if (empty > 0) warnAt(t.row, `${empty} empty ${empty === 1 ? 'criterion' : 'criteria'} dropped`);
  if (cutN > 0) warnAt(t.row, `${plural(cutN, 'criterion text')} cut to ${CRITERION_TEXT_MAX} characters`);
  if (over > 0)
    warnAt(t.row, `More than ${MAX_CRITERIA_PER_TASK} criteria: only the first ${MAX_CRITERIA_PER_TASK} kept`);
  t.criteria = out;
}

/** Task links: invalid commit SHAs / PR URLs dropped with a warning, lists capped. */
function cleanLinks(t: DraftTask, warnAt: (row: number, message: string) => void): void {
  const commits = t.links.commits.filter((c) => CommitShaSchema.safeParse(c).success);
  const prs = t.links.prs.filter((u) => PrUrlSchema.safeParse(u).success);
  const dropped = t.links.commits.length - commits.length + (t.links.prs.length - prs.length);
  if (dropped > 0) warnAt(t.row, `${plural(dropped, 'invalid commit / PR link')} dropped`);
  t.links = {
    files: t.links.files
      .filter((f) => f.trim() !== '' && f.length <= LINK_LIMITS.pathMax)
      .slice(0, LINK_LIMITS.filesPerEntity),
    commits: commits.slice(0, LINK_LIMITS.commitsPerEntity),
    prs: prs.slice(0, LINK_LIMITS.prsPerEntity),
  };
}

/** Documents with a valid `.md` name and content within DOCUMENT_MAX_BYTES; the first of a name wins. */
function cleanDocuments(t: DraftTask, warnAt: (row: number, message: string) => void): void {
  const seen = new Set<string>();
  t.documents = t.documents.flatMap((d) => {
    const name = DocumentName.safeParse(d.name);
    if (!name.success || d.content === '' || utf8Bytes(d.content) > DOCUMENT_MAX_BYTES || seen.has(name.data)) {
      warnAt(
        t.row,
        `Document "${d.name}" dropped (invalid name, empty, duplicate or over ${DOCUMENT_MAX_BYTES} bytes)`,
      );
      return [];
    }
    seen.add(name.data);
    return [{ name: name.data, content: d.content }];
  });
}

/** Marker for a CSV boolean cell that is neither true nor false. */
const INVALID = Symbol('invalid');

/**
 * The raw value of a CSV cell in the shape `parseFieldValue` expects for `type` (multi-choice cells are lists, boolean
 * cells true / false). Typed values (awm-json) and cells of other types pass through unchanged.
 */
function typeValue(type: FieldType, raw: unknown, cells: ImportDraft['fieldCells']): unknown {
  if (cells === undefined || typeof raw !== 'string') return raw;
  if (type === 'multi_choice')
    return cells === 'awm'
      ? splitList(raw)
      : raw
          .split(/[,;]/)
          .map((x) => x.trim())
          .filter((x) => x !== '');
  if (type === 'boolean') {
    if (raw.trim() === '') return null;
    const b = parseBool(raw);
    return b === null ? INVALID : b;
  }
  return raw;
}

/** The creation input for a custom field of the file, or null (with a warning) when it cannot be created. */
function newField(def: DraftFieldDef, name: string, total: number, warnings: ImportIssue[]): PlannedField | null {
  const label = `Custom field "${name}"`;
  if (!FieldName.safeParse(name).success) {
    warnings.push({ message: `${label}: invalid name (1-40 characters): values dropped` });
    return null;
  }
  if (!(FIELD_TYPES as readonly string[]).includes(def.type)) return null;
  if (total >= MAX_FIELDS_PER_PROJECT) {
    warnings.push({
      message: `Too many custom fields in the project (max ${MAX_FIELDS_PER_PROJECT}): "${name}" not created, values dropped`,
    });
    return null;
  }
  const type = def.type as FieldType;
  const flags = { onCard: def.onCard, inList: def.inList, filterable: def.filterable, required: def.required };
  if (!isChoiceFieldType(type)) return { input: { name, type, ...flags } as CreateFieldInput, archive: def.archived };
  const seen = new Set<string>();
  const options = def.options.flatMap((o) => {
    const optionName = o.name.trim();
    if (!FieldOptionName.safeParse(optionName).success || seen.has(optionName.toLowerCase())) return [];
    seen.add(optionName.toLowerCase());
    return [{ name: optionName, ...(o.color ? { color: o.color } : {}) }];
  });
  if (options.length === 0) {
    warnings.push({ message: `${label} (${type}) has no usable options: not created, values dropped` });
    return null;
  }
  if (options.length > MAX_FIELD_OPTIONS)
    warnings.push({ message: `${label}: only the first ${MAX_FIELD_OPTIONS} options kept` });
  return {
    input: { name, type, options: options.slice(0, MAX_FIELD_OPTIONS), ...flags } as CreateFieldInput,
    archive: def.archived,
  };
}
