/**
 * AWM JSON import (plan 2.2 / 3.2): reads an `awm-export` envelope (`GET /api/projects/:id/export/tasks`) into an
 * `ImportDraft`. Forward compatible: unknown keys are ignored and reported once; a higher `version` is refused.
 */

import {
  DueDate,
  EXPORT_FORMAT,
  EXPORT_VERSION,
  ExportEnvelopeSchema,
  type ExportTask,
  ExportTaskSchema,
  FIELD_TYPES,
  type ImportOptions,
  LABEL_COLORS,
  type LabelColor,
  TASK_RELATION_KINDS,
  type TaskRelationKind,
} from '@awm/shared';
import type { z } from 'zod';
import { InvalidInputError } from '../../errors.js';
import {
  type DraftTask,
  draftSubtask,
  draftTask,
  emptyDraft,
  fail,
  type ImportDraft,
  ignoreField,
  warn,
} from './draft.js';

const ENVELOPE_KEYS = new Set(Object.keys(ExportEnvelopeSchema.shape));
const TASK_KEYS = new Set(Object.keys(ExportTaskSchema.shape));
const SUBTASK_KEYS = new Set(Object.keys(ExportTaskSchema.shape.subtasks.unwrap().element.shape));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One line of a zod error (the first issue with its path). */
const firstIssue = (err: z.ZodError): string => {
  const issue = err.issues[0];
  if (!issue) return 'invalid value';
  return issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message;
};

const emptyAsNull = (s: string | null | undefined): string | null =>
  s === undefined || s === null || s === '' ? null : s;

/**
 * Parses `content` as an AWM export. InvalidInputError (400): not JSON, not an `awm-export` envelope, a `version`
 * newer than EXPORT_VERSION, or no `tasks` array. A task that does not match the schema is a row error (`row` =
 * index + 1); a task with a blank title is skipped with a warning.
 */
export function parseAwmJson(content: string, _options: ImportOptions = {}): ImportDraft {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    throw new InvalidInputError(`Not valid JSON: ${(err as Error).message}`);
  }
  if (!isRecord(raw) || raw.format !== EXPORT_FORMAT) {
    throw new InvalidInputError(`Not an AWM export (expected "format": "${EXPORT_FORMAT}")`);
  }
  if (typeof raw.version === 'number' && raw.version > EXPORT_VERSION) {
    throw new InvalidInputError(`Export file is from a newer AWM (version ${raw.version})`);
  }
  if (!Array.isArray(raw.tasks)) throw new InvalidInputError('Not an AWM export: "tasks" must be an array');
  // The envelope without its tasks: each task is checked on its own so one bad task is a row error, not a 400.
  const head = ExportEnvelopeSchema.safeParse({ ...raw, tasks: [] });
  if (!head.success) throw new InvalidInputError(`Not a valid AWM export: ${firstIssue(head.error)}`);

  const draft = emptyDraft();
  for (const key of Object.keys(raw)) if (!ENVELOPE_KEYS.has(key)) ignoreField(draft, key);
  draft.labels = (head.data.labels ?? []).map((l) => ({
    name: l.name,
    ...(LABEL_COLORS.includes(l.color as LabelColor) ? { color: l.color as LabelColor } : {}),
  }));
  draft.milestones = (head.data.milestones ?? []).map((m) => ({
    name: m.name,
    description: m.description ?? null,
    dueDate: m.dueDate ?? null,
    ...(m.appType ? { appType: m.appType } : {}),
  }));
  if (head.data.appTypes?.length) {
    draft.appTypes = head.data.appTypes.map((t) => ({
      name: t.name,
      ...(LABEL_COLORS.includes(t.color as LabelColor) ? { color: t.color as LabelColor } : {}),
    }));
  }

  draft.sprints = (head.data.sprints ?? []).map((x) => ({
    name: x.name,
    goal: emptyAsNull(x.goal),
    startDate: x.startDate,
    endDate: x.endDate,
    state: x.state,
  }));

  draft.fieldDefs = (head.data.customFields ?? []).flatMap((f, i) => {
    if (!(FIELD_TYPES as readonly string[]).includes(f.type)) {
      warn(draft, `Custom field ${i + 1} "${f.name}": unknown type "${f.type}": dropped`);
      return [];
    }
    return [
      {
        name: f.name,
        type: f.type,
        options: (f.options ?? []).map((o) => ({
          name: o.name,
          ...(LABEL_COLORS.includes(o.color as LabelColor) ? { color: o.color as LabelColor } : {}),
        })),
        required: f.required ?? false,
        onCard: f.onCard ?? false,
        inList: f.inList ?? false,
        filterable: f.filterable ?? false,
        archived: f.archived ?? false,
      },
    ];
  });

  raw.tasks.forEach((item, i) => {
    const row = i + 1;
    draft.rows++;
    const parsed = ExportTaskSchema.safeParse(item);
    if (!parsed.success) {
      fail(draft, `Task ${row}: ${firstIssue(parsed.error)}`, row);
      return;
    }
    const t = parsed.data;
    for (const key of Object.keys(t)) if (!TASK_KEYS.has(key)) ignoreField(draft, key);
    const unknownSub = new Set((t.subtasks ?? []).flatMap((s) => Object.keys(s).filter((k) => !SUBTASK_KEYS.has(k))));
    for (const key of unknownSub) ignoreField(draft, `subtasks.${key}`);
    if (t.title.trim() === '') {
      draft.skipped++;
      warn(draft, 'Empty title, task skipped', row);
      return;
    }
    const task = mapTask(t, row);
    if (task.dueDate !== null && !DueDate.safeParse(task.dueDate).success) {
      warn(draft, `Due date "${task.dueDate}" is not YYYY-MM-DD: dropped`, row);
      task.dueDate = null;
    }
    draft.tasks.push(task);
  });
  (head.data.relations ?? []).forEach((r, i) => {
    if (!TASK_RELATION_KINDS.includes(r.kind as TaskRelationKind)) {
      warn(draft, `Relation ${i + 1}: unknown kind "${r.kind}": dropped`);
      return;
    }
    draft.relations.push({ from: r.from, to: r.to, kind: r.kind as TaskRelationKind });
  });
  return draft;
}

/**
 * One exported task as a draft task. Later tickets add their field here (plan 2.2 rule 5) once the services can
 * store it; until then it is reported by `ignoredFields`.
 */
function mapTask(t: ExportTask, row: number): DraftTask {
  return draftTask(row, t.title, {
    ref: t.ref,
    description: emptyAsNull(t.description),
    status: t.status,
    priority: t.priority ?? 'p2',
    estimate: t.estimate ?? null,
    archived: t.archived ?? false,
    labels: t.labels ?? [],
    milestone: emptyAsNull(t.milestone),
    sprint: emptyAsNull(t.sprint),
    ...(t.appType ? { appType: t.appType } : {}),
    blockedBy: t.blockedBy ?? [],
    parentRef: emptyAsNull(t.parentRef),
    dueDate: emptyAsNull(t.dueDate),
    notes: emptyAsNull(t.notes),
    noteEntries: (t.noteEntries ?? []).map((e) => ({
      body: e.body,
      author: e.author ?? null,
      ...(e.subtaskIndex !== undefined ? { subtaskIndex: e.subtaskIndex } : {}),
    })),
    comments: (t.comments ?? []).map((c) => ({ body: c.body, author: c.author, createdAt: c.createdAt })),
    summary: t.summary ? { changed: t.summary.changed, remaining: t.summary.remaining } : null,
    links: { files: t.links?.files ?? [], commits: t.links?.commits ?? [], prs: t.links?.prs ?? [] },
    subtasks: (t.subtasks ?? []).map((s) =>
      draftSubtask(s.title, {
        status: s.status ?? 'todo',
        estimate: s.estimate ?? null,
        model: s.model ?? null,
        notes: emptyAsNull(s.notes),
        files: s.files ?? [],
        commits: s.commits ?? [],
      }),
    ),
    criteria: (t.criteria ?? []).map((c) => ({ text: c.text, done: c.done ?? false })),
    documents: (t.documents ?? []).map((d) => ({ name: d.name, content: d.content })),
    fields: t.fields ?? {},
    original: {
      ...(t.createdAt ? { createdAt: t.createdAt } : {}),
      ...(t.completedAt ? { completedAt: t.completedAt } : {}),
      ...(t.externalRef ? { externalRef: t.externalRef } : {}),
      ...(t.assignee ? { assignee: t.assignee } : {}),
    },
  });
}
